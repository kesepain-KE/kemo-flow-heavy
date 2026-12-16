//! 外部执行器进程管理：NDJSON over stdio，握手 → 派发 → 结果/取消。
//!
//! 默认每次执行拉起短生命周期进程；声明 `capabilities.resident` 的执行器进程会在多次执行间复用。
//! 工作目录为模块/脚本包根，stdout 只承载协议消息，stderr 作为诊断日志转发。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::oneshot;

use kemo_contracts::data::{DataValue, Port};
use kemo_contracts::executor::{
    decode_executor_line, encode_line, Cancel, ControlOutput, CoreToExecutor, Execute,
    ExecutionContext, ExecutionMetrics, ExecutionResult, ExecutorCapabilities, ExecutorErrorCode,
    ExecutorLimits, ExecutorToCore, HelloAck, InteractionResponse, LogLevel, MaterializedAsset,
    Shutdown, PROTOCOL,
};
use kemo_contracts::ids::{OpaqueId, QualifiedRef};

const DEFAULT_TIMEOUT_SECONDS: u64 = 300;
const DEFAULT_MAX_LINE_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_RESIDENT_IDLE_SECONDS: u64 = 60;
const TICK_INTERVAL: Duration = Duration::from_millis(120);
/// HTTP 传输单次响应上限：防止远程执行服务返回超大报文拖垮宿主。
const MAX_HTTP_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// 远程执行服务约定端点（`transport = "http"` 执行器的 `entry` 即完整 URL）。
const HTTP_PROTOCOL_HEADER: &str = "X-Kemo-Executor-Protocol";

/// 取消标志（跨线程共享）。
#[derive(Debug, Clone, Default)]
pub struct CancelFlag(Arc<AtomicBool>);

impl CancelFlag {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    pub fn reset(&self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// 待应答交互表：执行器发出 interaction_request 后，宿主通过它把用户决策送回。
///
/// 以 interaction_id 为键，跨线程共享；服务层持有同一实例，HTTP 路由据此应答。
#[derive(Debug, Clone, Default)]
pub struct PendingInteractions {
    inner: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
}

impl PendingInteractions {
    pub fn new() -> Self {
        Self::default()
    }

    /// 注册一个待应答交互；同一 interaction_id 已存在时返回 None。
    pub fn register(&self, interaction_id: &str) -> Option<oneshot::Receiver<Value>> {
        let (sender, receiver) = oneshot::channel();
        let Ok(mut map) = self.inner.lock() else {
            return None;
        };
        if map.contains_key(interaction_id) {
            return None;
        }
        map.insert(interaction_id.to_string(), sender);
        Some(receiver)
    }

    /// 应答一个待处理交互；不存在或已超时返回 false。
    pub fn respond(&self, interaction_id: &str, decision: Value) -> bool {
        let Ok(mut map) = self.inner.lock() else {
            return false;
        };
        let Some(sender) = map.remove(interaction_id) else {
            return false;
        };
        sender.send(decision).is_ok()
    }

    /// 当前待应答交互数量（诊断用）。
    pub fn pending_count(&self) -> usize {
        self.inner.lock().map(|map| map.len()).unwrap_or(0)
    }
}

/// 执行器返回的结构化失败。
#[derive(Debug, Clone)]
pub struct ExecutorFailure {
    pub code: ExecutorErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl ExecutorFailure {
    pub fn new(code: ExecutorErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retryable: false,
        }
    }

    pub fn retryable(mut self) -> Self {
        self.retryable = true;
        self
    }
}

/// 执行器进程向宿主上报的中间事件。
#[derive(Debug, Clone)]
pub enum ExecutorEvent {
    Log {
        level: LogLevel,
        message: String,
        data: Option<Value>,
    },
    Progress {
        percent: Option<f64>,
        message: Option<String>,
    },
    InteractionRequested {
        interaction_id: String,
        schema: Value,
        timeout_seconds: Option<u64>,
        default_decision: Option<Value>,
    },
    InteractionResolved {
        interaction_id: String,
        decision: Value,
    },
}

/// 单节点执行结果。
#[derive(Debug, Clone)]
pub struct NodeExecutionResult {
    pub outputs: BTreeMap<String, Vec<DataValue>>,
    pub control: Option<ControlOutput>,
    pub metrics: Option<ExecutionMetrics>,
    pub artifacts: Vec<MaterializedAsset>,
    pub logs: Vec<String>,
}

/// 一次节点执行的全部上下文（与执行器协议 `execute` 对齐）。
#[derive(Clone)]
pub struct ExecutionSpec {
    pub run_id: OpaqueId,
    pub node_id: OpaqueId,
    pub execution_id: OpaqueId,
    pub attempt: u32,
    pub executor: QualifiedRef,
    pub expected_languages: Vec<String>,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub binding_entry: String,
    pub working_dir: PathBuf,
    pub inputs: BTreeMap<String, Vec<DataValue>>,
    pub outputs_contract: Vec<Port>,
    pub config: Value,
    pub config_inputs: BTreeMap<String, Value>,
    pub context: ExecutionContext,
    pub timeout: Option<Duration>,
    pub cancel: CancelFlag,
    pub resident: bool,
    /// 传输方式：`process`（本地进程）或 `http`（远程执行服务）。
    pub transport: String,
    /// `http` 传输的执行端点 URL；支持 `env:VAR` 形式，此处在派发前解析。
    pub endpoint: Option<String>,
    pub interactions: PendingInteractions,
}

impl std::fmt::Debug for ExecutionSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExecutionSpec")
            .field("run_id", &self.run_id)
            .field("node_id", &self.node_id)
            .field("executor", &self.executor)
            .finish_non_exhaustive()
    }
}

/// 已握手的执行器会话。
#[derive(Debug)]
struct ExecutorSession {
    child: Child,
    stdin: ChildStdin,
    reader: BufReader<ChildStdout>,
    stderr: Option<BufReader<ChildStderr>>,
}

/// 常驻执行器池中的会话。
#[derive(Debug)]
struct ResidentSlot {
    session: ExecutorSession,
    last_used: Instant,
}

/// 执行器进程管理器。
#[derive(Debug, Clone)]
pub struct ExecutorManager {
    /// 宿主强制的执行器限制；会随 `hello_ack` 下发给执行器。
    pub limits: ExecutorLimits,
    /// 未显式配置超时的节点默认超时。
    pub default_timeout: Duration,
    node_bin: PathBuf,
    python_bin: PathBuf,
    gateway_key_env: String,
    max_line_bytes: u64,
    resident_idle: Duration,
    pool: Arc<tokio::sync::Mutex<HashMap<String, ResidentSlot>>>,
}

impl Default for ExecutorManager {
    fn default() -> Self {
        Self::configured(
            DEFAULT_TIMEOUT_SECONDS,
            DEFAULT_MAX_LINE_BYTES,
            DEFAULT_RESIDENT_IDLE_SECONDS,
            "node".into(),
            "python".into(),
            "KEMO_GATEWAY_API_KEY".into(),
        )
    }
}

impl ExecutorManager {
    pub fn from_config(config: &crate::AppConfig) -> Self {
        let runtime = &config.runtime;
        Self::configured(
            runtime.executor_timeout_seconds,
            runtime.executor_max_line_bytes,
            runtime.resident_idle_seconds,
            runtime.node_bin.clone(),
            runtime.python_bin.clone(),
            config.gateway.api_key_env.clone(),
        )
    }

    pub fn interpreter_for(&self, languages: &[String]) -> Option<PathBuf> {
        languages
            .iter()
            .find_map(|language| match language.to_ascii_lowercase().as_str() {
                "javascript" | "js" | "typescript" | "ts" | "node" => Some(self.node_bin.clone()),
                "python" | "python3" => Some(self.python_bin.clone()),
                _ => None,
            })
    }

    fn configured(
        default_timeout: u64,
        max_line_bytes: u64,
        resident_idle: u64,
        node_bin: PathBuf,
        python_bin: PathBuf,
        gateway_key_env: String,
    ) -> Self {
        Self {
            limits: ExecutorLimits {
                max_concurrency: Some(4),
                max_output_bytes: Some(16 * 1024 * 1024),
                max_log_bytes: Some(1024 * 1024),
                max_line_bytes: Some(max_line_bytes),
            },
            node_bin,
            python_bin,
            gateway_key_env,
            default_timeout: Duration::from_secs(default_timeout),
            max_line_bytes,
            resident_idle: Duration::from_secs(resident_idle),
            pool: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        }
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// 保留启动配置，但不跨注册快照复用已加载旧代码的进程。
    pub fn with_fresh_pool(&self) -> Self {
        Self {
            pool: Default::default(),
            ..self.clone()
        }
    }

    /// 执行一个节点：按需走一次性进程或常驻会话。
    pub async fn execute<F>(
        &self,
        spec: ExecutionSpec,
        on_event: &mut F,
    ) -> std::result::Result<NodeExecutionResult, ExecutorFailure>
    where
        F: FnMut(ExecutorEvent) + Send,
    {
        if spec.transport == "http" {
            return self.execute_http(spec, on_event).await;
        }
        if spec.resident {
            self.execute_resident(spec, on_event).await
        } else {
            self.execute_once(spec, on_event).await
        }
    }

    /// 一次性执行：拉起进程 → 派发 → 优雅关闭。
    async fn execute_once<F>(
        &self,
        spec: ExecutionSpec,
        on_event: &mut F,
    ) -> std::result::Result<NodeExecutionResult, ExecutorFailure>
    where
        F: FnMut(ExecutorEvent) + Send,
    {
        let mut session = self.open_session(&spec, on_event).await?;
        let result = self.run_session(&mut session, spec, on_event).await;
        let _ =
            graceful_shutdown(&mut session.child, &mut session.stdin, &mut session.reader).await;
        result
    }

    /// 常驻执行：复用同一执行器进程（空闲超时后重建）。
    async fn execute_resident<F>(
        &self,
        spec: ExecutionSpec,
        on_event: &mut F,
    ) -> std::result::Result<NodeExecutionResult, ExecutorFailure>
    where
        F: FnMut(ExecutorEvent) + Send,
    {
        let key = format!("{}|{}", spec.executor, spec.program.to_string_lossy());
        let reusable = {
            let mut pool = self.pool.lock().await;
            match pool.remove(&key) {
                Some(slot) if slot.last_used.elapsed() < self.resident_idle => Some(slot.session),
                Some(_) => None,
                None => None,
            }
        };
        let mut session = match reusable {
            Some(session) => session,
            None => self.open_session(&spec, on_event).await?,
        };
        let result = self.run_session(&mut session, spec, on_event).await;
        match result {
            Ok(result) => {
                let mut pool = self.pool.lock().await;
                pool.insert(
                    key,
                    ResidentSlot {
                        session,
                        last_used: Instant::now(),
                    },
                );
                Ok(result)
            }
            Err(failure) => {
                // 失败会话直接丢弃（`kill_on_drop` 确保进程不泄漏）。
                drop(session);
                Err(failure)
            }
        }
    }

    /// 关闭并清空常驻执行器池：终止所有空闲会话进程。
    ///
    /// 必须在 tokio 运行时仍然存活时调用（例如测试/优雅停机），否则进程回收任务
    /// 可能让运行时关闭过程无限等待。
    pub async fn shutdown_resident(&self) {
        let mut pool = self.pool.lock().await;
        let sessions: Vec<ResidentSlot> = pool.drain().map(|(_, slot)| slot).collect();
        for slot in sessions {
            let mut child = slot.session.child;
            let _ = child.start_kill();
        }
    }

    /// 拉起执行器进程并完成握手。
    /// HTTP 传输：把一次执行 POST 到远程执行服务。
    ///
    /// 注册包通过执行器贡献声明 `transport: "http"` 时启用；`entry` 即远程端点 URL
    /// （支持 `env:VAR`）。请求体是执行器协议 `execute` 消息（含 `type: "execute"`）；
    /// 响应体为 `{ "protocol", "request_id", "messages": [...] }`，消息按协议语义处理。
    /// HTTP 传输不携带持续会话：不支持执行中交互、服务端推送取消与常驻复用。
    async fn execute_http<F>(
        &self,
        spec: ExecutionSpec,
        on_event: &mut F,
    ) -> std::result::Result<NodeExecutionResult, ExecutorFailure>
    where
        F: FnMut(ExecutorEvent) + Send,
    {
        let endpoint = resolve_http_endpoint(&spec, &self.gateway_key_env)?;
        if spec.cancel.is_cancelled() {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::Cancelled,
                "运行已取消",
            ));
        }
        let request_id: OpaqueId = format!("req_{}", uuid::Uuid::new_v4().simple())
            .parse()
            .map_err(|_| {
                ExecutorFailure::new(ExecutorErrorCode::InternalError, "请求 ID 生成失败")
            })?;
        let execute = build_execute(&spec, request_id.clone());
        let auth_token = spec
            .context
            .secrets
            .as_ref()
            .and_then(|secrets| secrets.get("KEMO_REMOTE_EXECUTOR_TOKEN"))
            .cloned();
        on_event(ExecutorEvent::Log {
            level: LogLevel::Info,
            message: format!("远程执行：POST {}", endpoint.display()),
            data: Some(serde_json::json!({
                "transport": "http",
                "endpoint": endpoint.display(),
            })),
        });

        let timeout = spec.timeout.unwrap_or(self.default_timeout);
        let exchange = tokio::time::timeout(
            timeout,
            http_exchange(&endpoint, &execute, auth_token.as_deref()),
        );
        tokio::pin!(exchange);
        let mut ticker = tokio::time::interval(TICK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let response = loop {
            tokio::select! {
                biased;
                outcome = &mut exchange => break outcome,
                _ = ticker.tick() => {
                    if spec.cancel.is_cancelled() {
                        return Err(ExecutorFailure::new(
                            ExecutorErrorCode::Cancelled,
                            "运行已取消",
                        ));
                    }
                }
            }
        };
        let response = match response {
            Ok(inner) => inner?,
            Err(_) => {
                return Err(ExecutorFailure::new(
                    ExecutorErrorCode::Timeout,
                    format!("远程节点执行超时（{} 秒）", timeout.as_secs().max(1)),
                )
                .retryable())
            }
        };
        if let Some(returned) = response.request_id.as_ref() {
            if returned != &request_id {
                return Err(ExecutorFailure::new(
                    ExecutorErrorCode::ProtocolError,
                    format!("远程执行响应 request_id 不匹配：{returned} != {request_id}"),
                ));
            }
        }

        let mut failure: Option<ExecutorFailure> = None;
        // 远程日志经事件流送给控制台的同时，也进入节点执行日志（与进程执行器一致）。
        let mut logs: Vec<String> = Vec::new();
        for message in response.messages {
            match message {
                ExecutorToCore::Log(log) => {
                    logs.push(format!("{} · {}", log.level.as_str(), log.message));
                    on_event(ExecutorEvent::Log {
                        level: log.level.clone(),
                        message: log.message.clone(),
                        data: log.data.clone(),
                    })
                }
                ExecutorToCore::Progress(progress) => on_event(ExecutorEvent::Progress {
                    percent: progress.percent,
                    message: progress.message.clone(),
                }),
                ExecutorToCore::Result(result) => {
                    let mut node = finish_result(result, &spec.outputs_contract)?;
                    node.logs = logs;
                    return Ok(node);
                }
                ExecutorToCore::Error(error) => {
                    failure = Some(ExecutorFailure {
                        code: error.error.code.clone(),
                        message: error.error.message.clone(),
                        retryable: error.error.retryable,
                    });
                }
                ExecutorToCore::Cancelled(_) => {
                    failure = Some(ExecutorFailure::new(
                        ExecutorErrorCode::Cancelled,
                        "执行器已取消",
                    ));
                }
                ExecutorToCore::InteractionRequest(interaction) => {
                    failure = Some(ExecutorFailure::new(
                        ExecutorErrorCode::ProtocolError,
                        format!(
                            "远程执行器不支持交互（interaction {}）",
                            interaction.interaction_id
                        ),
                    ));
                }
                ExecutorToCore::Hello(_) | ExecutorToCore::ShutdownAck(_) => {}
            }
        }
        Err(failure.unwrap_or_else(|| {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                "远程执行服务未返回执行结果（messages 中缺少 result/error）",
            )
        }))
    }

    async fn open_session<F>(
        &self,
        spec: &ExecutionSpec,
        on_event: &mut F,
    ) -> std::result::Result<ExecutorSession, ExecutorFailure>
    where
        F: FnMut(ExecutorEvent) + Send,
    {
        let mut child = Command::new(&spec.program)
            .args(&spec.args)
            .current_dir(&spec.working_dir)
            // 网关密钥只通过执行上下文 secrets 注入给官方执行器，不进入所有子进程的环境。
            .env_remove("KEMO_GATEWAY_API_KEY")
            .env_remove(&self.gateway_key_env)
            .env_remove(crate::config::WEB_TOKEN)
            .env_remove(crate::config::WEB_PASSWORD)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|error| {
                ExecutorFailure::new(
                    ExecutorErrorCode::Unavailable,
                    format!(
                        "无法启动执行器进程 {}（工作目录 {}）：{error}",
                        spec.program.display(),
                        spec.working_dir.display()
                    ),
                )
            })?;

        let mut stdin = child.stdin.take().ok_or_else(|| {
            ExecutorFailure::new(ExecutorErrorCode::Crash, "执行器进程缺少 stdin")
        })?;
        let stdout = child.stdout.take().ok_or_else(|| {
            ExecutorFailure::new(ExecutorErrorCode::Crash, "执行器进程缺少 stdout")
        })?;
        let mut stderr = child.stderr.take();
        let mut reader = BufReader::new(stdout);

        // 下发 hello_ack，随后等待执行器 hello。
        let ack = CoreToExecutor::HelloAck(HelloAck {
            protocol: PROTOCOL.to_string(),
            limits: self.limits.clone(),
            rejected_reason: None,
        });
        send_line(&mut stdin, &ack).await?;

        let line = read_line(&mut reader, self.max_line_bytes).await?;
        let Some(line) = line else {
            let mut diagnostic = String::new();
            if let Some(mut stderr) = stderr.take() {
                // 只收集已退出进程的剩余诊断，避免等待仍存活的子进程。
                let _ = tokio::time::timeout(
                    Duration::from_millis(250),
                    stderr.read_to_string(&mut diagnostic),
                )
                .await;
                diagnostic.truncate(4000);
            }
            let status = child
                .try_wait()
                .ok()
                .flatten()
                .map(|s| s.to_string())
                .unwrap_or_else(|| "仍在运行".into());
            terminate(&mut child).await;
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::Crash,
                format!("执行器在握手前退出（状态 {status}）：{diagnostic}"),
            ));
        };
        let message = decode_executor_line(&line).map_err(|error| {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("握手消息不是合法协议 JSON：{error}"),
            )
        })?;
        let hello = match message {
            kemo_contracts::executor::ExecutorToCore::Hello(hello) => hello,
            other => {
                terminate(&mut child).await;
                return Err(ExecutorFailure::new(
                    ExecutorErrorCode::ProtocolError,
                    format!("握手阶段收到意外消息：{other:?}"),
                ));
            }
        };
        if hello.protocol != PROTOCOL {
            terminate(&mut child).await;
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("执行器协议不兼容：期望 {PROTOCOL}，实际 {}", hello.protocol),
            ));
        }
        if !spec.expected_languages.is_empty()
            && !spec
                .expected_languages
                .iter()
                .any(|language| hello.languages.contains(language))
        {
            terminate(&mut child).await;
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::Unavailable,
                format!(
                    "执行器 {} 不支持声明语言（期望 {:?}，实际 {:?}）",
                    hello.executor.id, spec.expected_languages, hello.languages
                ),
            ));
        }
        // 将执行器自报能力透传为诊断日志（宿主不因此启用未实现能力）。
        on_event(ExecutorEvent::Log {
            level: LogLevel::Debug,
            message: format!(
                "执行器 {} 已握手（语言 {:?}，常驻复用={}，交互={}，取消={}）",
                hello.executor.id,
                hello.languages,
                hello.capabilities.resident,
                hello.capabilities.interaction,
                hello.capabilities.cancel
            ),
            data: Some(serde_json::json!({
                "capabilities": hello.capabilities,
                "executor_version": hello.executor.version,
            })),
        });

        Ok(ExecutorSession {
            child,
            stdin,
            reader,
            stderr: stderr.map(BufReader::new),
        })
    }

    /// 在已握手的会话上派发一次执行并等待结果（不负责进程生命周期）。
    async fn run_session<F>(
        &self,
        session: &mut ExecutorSession,
        spec: ExecutionSpec,
        on_event: &mut F,
    ) -> std::result::Result<NodeExecutionResult, ExecutorFailure>
    where
        F: FnMut(ExecutorEvent) + Send,
    {
        let ExecutorSession {
            child,
            stdin,
            reader,
            stderr,
        } = session;

        let request_id: OpaqueId = format!("req_{}", uuid::Uuid::new_v4().simple())
            .parse()
            .map_err(|_| {
                ExecutorFailure::new(ExecutorErrorCode::InternalError, "请求 ID 生成失败")
            })?;
        let execute = build_execute(&spec, request_id.clone());
        send_line(stdin, &CoreToExecutor::Execute(Box::new(execute))).await?;

        let timeout = spec.timeout.or(Some(self.default_timeout));
        let deadline = timeout.map(|duration| tokio::time::Instant::now() + duration);
        let mut ticker = tokio::time::interval(TICK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                biased;
                result = read_line(reader, self.max_line_bytes) => {
                    match result {
                        Err(error) => {
                            terminate(child).await;
                            return Err(error);
                        }
                        Ok(None) => {
                            let status = child.wait().await.ok();
                            return Err(ExecutorFailure::new(
                                ExecutorErrorCode::Crash,
                                format!("执行器未返回结果就退出（状态：{status:?}）"),
                            )
                            .retryable());
                        }
                        Ok(Some(line)) => {
                            match decode_executor_line(&line) {
                                Err(error) => {
                                    terminate(child).await;
                                    return Err(ExecutorFailure::new(
                                        ExecutorErrorCode::ProtocolError,
                                        format!("执行器消息不是合法协议 JSON：{error}"),
                                    ));
                                }
                                Ok(message) => match message {
                                    kemo_contracts::executor::ExecutorToCore::Log(log) => {
                                        on_event(ExecutorEvent::Log {
                                            level: log.level.clone(),
                                            message: log.message.clone(),
                                            data: log.data.clone(),
                                        });
                                    }
                                    kemo_contracts::executor::ExecutorToCore::Progress(progress) => {
                                        on_event(ExecutorEvent::Progress {
                                            percent: progress.percent,
                                            message: progress.message.clone(),
                                        });
                                    }
                                    kemo_contracts::executor::ExecutorToCore::InteractionRequest(interaction) => {
                                        let interaction_id = interaction.interaction_id.as_str().to_string();
                                        let Some(mut response_rx) = spec.interactions.register(&interaction_id) else {
                                            terminate(child).await;
                                            return Err(ExecutorFailure::new(
                                                ExecutorErrorCode::ProtocolError,
                                                format!("交互 ID 重复：{interaction_id}"),
                                            ));
                                        };
                                        on_event(ExecutorEvent::InteractionRequested {
                                            interaction_id: interaction_id.clone(),
                                            schema: interaction.schema.clone(),
                                            timeout_seconds: interaction.timeout_seconds,
                                            default_decision: interaction.default_decision.clone(),
                                        });
                                        let wait_timeout = interaction
                                            .timeout_seconds
                                            .map(Duration::from_secs)
                                            .or(Some(Duration::from_secs(600)));
                                        let wait_deadline = wait_timeout
                                            .map(|duration| tokio::time::Instant::now() + duration);
                                        let decision = loop {
                                            tokio::select! {
                                                biased;
                                                response = &mut response_rx => {
                                                    break response.ok();
                                                }
                                                result = read_line(reader, self.max_line_bytes) => {
                                                    match result {
                                                        Err(error) => {
                                                            terminate(child).await;
                                                            return Err(error);
                                                        }
                                                        Ok(None) => {
                                                            terminate(child).await;
                                                            return Err(ExecutorFailure::new(
                                                                ExecutorErrorCode::Crash,
                                                                "等待交互应答期间执行器退出",
                                                            )
                                                            .retryable());
                                                        }
                                                        Ok(Some(line)) => match decode_executor_line(&line) {
                                                            Err(error) => {
                                                                terminate(child).await;
                                                                return Err(ExecutorFailure::new(
                                                                    ExecutorErrorCode::ProtocolError,
                                                                    format!("等待交互应答期间收到非法协议消息：{error}"),
                                                                ));
                                                            }
                                                            Ok(kemo_contracts::executor::ExecutorToCore::Log(log)) => {
                                                                on_event(ExecutorEvent::Log {
                                                                    level: log.level.clone(),
                                                                    message: log.message.clone(),
                                                                    data: log.data.clone(),
                                                                });
                                                            }
                                                            Ok(kemo_contracts::executor::ExecutorToCore::Progress(progress)) => {
                                                                on_event(ExecutorEvent::Progress {
                                                                    percent: progress.percent,
                                                                    message: progress.message.clone(),
                                                                });
                                                            }
                                                            Ok(_) => {
                                                                terminate(child).await;
                                                                return Err(ExecutorFailure::new(
                                                                    ExecutorErrorCode::ProtocolError,
                                                                    "交互未应答前执行器返回了结果或错误",
                                                                ));
                                                            }
                                                        },
                                                    }
                                                }
                                                line = read_stderr_line(stderr, self.max_line_bytes), if stderr.is_some() => {
                                                    match line {
                                                        Ok(Some(text)) => on_event(stderr_log_event(text)),
                                                        _ => *stderr = None,
                                                    }
                                                }
                                                _ = ticker.tick() => {
                                                    if spec.cancel.is_cancelled() {
                                                        let _ = send_line(
                                                            stdin,
                                                            &CoreToExecutor::Cancel(Cancel {
                                                                request_id: request_id.clone(),
                                                                reason: "用户取消运行".to_string(),
                                                                deadline_ms: Some(2000),
                                                            }),
                                                        )
                                                        .await;
                                                        terminate(child).await;
                                                        return Err(ExecutorFailure::new(
                                                            ExecutorErrorCode::Cancelled,
                                                            "运行已取消",
                                                        ));
                                                    }
                                                }
                                                _ = tokio::time::sleep_until(wait_deadline.unwrap()), if wait_deadline.is_some() => {
                                                    terminate(child).await;
                                                    return Err(ExecutorFailure::new(
                                                        ExecutorErrorCode::InteractionFailed,
                                                        format!("等待交互 {interaction_id} 应答超时"),
                                                    ));
                                                }
                                            }
                                        };
                                        let Some(decision) = decision else {
                                            terminate(child).await;
                                            return Err(ExecutorFailure::new(
                                                ExecutorErrorCode::InteractionFailed,
                                                "交互应答通道已关闭",
                                            ));
                                        };
                                        send_line(
                                            stdin,
                                            &CoreToExecutor::InteractionResponse(InteractionResponse {
                                                request_id: request_id.clone(),
                                                interaction_id: interaction.interaction_id.clone(),
                                                decision: decision.clone(),
                                            }),
                                        )
                                        .await?;
                                        on_event(ExecutorEvent::InteractionResolved {
                                            interaction_id,
                                            decision,
                                        });
                                    }
                                    kemo_contracts::executor::ExecutorToCore::Result(result) => {
                                        let outcome = validate_result(result, &spec.outputs_contract);
                                        match outcome {
                                            Ok(result) => {
                                                return Ok(NodeExecutionResult {
                                                    outputs: result.outputs,
                                                    control: result.control,
                                                    metrics: result.metrics,
                                                    artifacts: Vec::new(),
                                                    logs: Vec::new(),
                                                });
                                            }
                                            Err(error) => {
                                                terminate(child).await;
                                                return Err(error);
                                            }
                                        }
                                    }
                                    kemo_contracts::executor::ExecutorToCore::Error(error) => {
                                        terminate(child).await;
                                        return Err(ExecutorFailure {
                                            code: error.error.code.clone(),
                                            message: error.error.message.clone(),
                                            retryable: error.error.retryable,
                                        });
                                    }
                                    kemo_contracts::executor::ExecutorToCore::Cancelled(_) => {
                                        terminate(child).await;
                                        return Err(ExecutorFailure::new(
                                            ExecutorErrorCode::Cancelled,
                                            "执行器已取消",
                                        ));
                                    }
                                    kemo_contracts::executor::ExecutorToCore::ShutdownAck(_) => {
                                        // 不该在结果前出现；忽略。
                                    }
                                    kemo_contracts::executor::ExecutorToCore::Hello(_) => {
                                        terminate(child).await;
                                        return Err(ExecutorFailure::new(
                                            ExecutorErrorCode::ProtocolError,
                                            "重复的 hello 消息",
                                        ));
                                    }
                                },
                            }
                        }
                    }
                }
                line = read_stderr_line(stderr, self.max_line_bytes), if stderr.is_some() => {
                    match line {
                        Ok(Some(text)) => on_event(stderr_log_event(text)),
                        _ => *stderr = None,
                    }
                }
                _ = ticker.tick() => {
                    if spec.cancel.is_cancelled() {
                        // 运行器可能仍持有子进程；先给它一个有界的清理窗口，再回收执行器。
                        cancel_session(stdin, reader, &request_id, self.max_line_bytes).await;
                        terminate(child).await;
                        return Err(ExecutorFailure::new(
                            ExecutorErrorCode::Cancelled,
                            "运行已取消",
                        ));
                    }
                }
                _ = tokio::time::sleep_until(deadline.unwrap()), if deadline.is_some() => {
                    cancel_session(stdin, reader, &request_id, self.max_line_bytes).await;
                    terminate(child).await;
                    return Err(ExecutorFailure::new(
                        ExecutorErrorCode::Timeout,
                        format!("节点执行超时（{:?}）", timeout.unwrap_or_default()),
                    )
                    .retryable());
                }
            }
        }
    }
}

/// 构造执行器协议 `execute` 消息（process/http 两种传输共用）。
fn build_execute(spec: &ExecutionSpec, request_id: OpaqueId) -> Execute {
    Execute {
        protocol: PROTOCOL.to_string(),
        request_id,
        run_id: spec.run_id.clone(),
        node_id: spec.node_id.clone(),
        attempt: spec.attempt,
        binding: kemo_contracts::executor::ExecutionBinding {
            executor: spec.executor.clone(),
            entry: spec.binding_entry.clone(),
            args: if spec.args.is_empty() {
                None
            } else {
                Some(spec.args.clone())
            },
            timeout_seconds: spec.timeout.map(|duration| duration.as_secs().max(1)),
        },
        inputs: spec.inputs.clone(),
        outputs_contract: spec.outputs_contract.clone(),
        config: spec.config.clone(),
        config_inputs: spec.config_inputs.clone(),
        context: spec.context.clone(),
    }
}

/// 把执行器返回的 `result` 校验并转换为节点执行结果。
fn finish_result(
    result: ExecutionResult,
    contract: &[Port],
) -> std::result::Result<NodeExecutionResult, ExecutorFailure> {
    let result = validate_result(result, contract)?;
    Ok(NodeExecutionResult {
        outputs: result.outputs,
        control: result.control,
        metrics: result.metrics,
        artifacts: Vec::new(),
        logs: Vec::new(),
    })
}

/// 已解析的远程执行端点（仅 http://）。
#[derive(Debug, Clone)]
struct HttpEndpoint {
    host: String,
    port: u16,
    path: String,
}

impl HttpEndpoint {
    fn host_literal(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        }
    }

    fn display(&self) -> String {
        if self.port == 80 {
            format!("http://{}{}", self.host_literal(), self.path)
        } else {
            format!("http://{}:{}{}", self.host_literal(), self.port, self.path)
        }
    }
}

/// 远程执行服务响应信封。
#[derive(Debug, serde::Deserialize)]
struct HttpExecutorResponse {
    #[serde(default)]
    protocol: String,
    #[serde(default)]
    request_id: Option<OpaqueId>,
    #[serde(default)]
    messages: Vec<ExecutorToCore>,
}

/// 解析执行器的 `endpoint`：支持字面量 URL 与 `env:VAR`（先查节点 env，再查宿主环境）。
fn resolve_http_endpoint(
    spec: &ExecutionSpec,
    gateway_key_env: &str,
) -> std::result::Result<HttpEndpoint, ExecutorFailure> {
    let unavailable =
        |message: String| ExecutorFailure::new(ExecutorErrorCode::Unavailable, message);
    let raw = spec
        .endpoint
        .as_deref()
        .ok_or_else(|| unavailable("http 执行器缺少远程执行端点（entry）".to_string()))?;
    let value = if let Some(variable) = raw.strip_prefix("env:") {
        let variable = variable.trim();
        if variable.eq_ignore_ascii_case("KEMO_GATEWAY_API_KEY")
            || variable.eq_ignore_ascii_case(gateway_key_env)
            || variable.eq_ignore_ascii_case(crate::config::WEB_TOKEN)
            || variable.eq_ignore_ascii_case(crate::config::WEB_PASSWORD)
        {
            return Err(unavailable("远程端点不能引用宿主密钥".into()));
        }
        let from_context = spec
            .context
            .env
            .as_ref()
            .and_then(|env| env.get(variable))
            .cloned();
        from_context
            .or_else(|| std::env::var(variable).ok())
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| unavailable(format!("远程执行端点环境变量 {variable} 未设置或为空")))?
    } else {
        raw.to_string()
    };
    let value = value.trim();
    if value.is_empty() {
        return Err(unavailable("远程执行端点为空".to_string()));
    }
    if value.len() > 2048 {
        return Err(unavailable(
            "远程执行端点过长（超过 2048 字符）".to_string(),
        ));
    }
    parse_http_endpoint_value(value)
}

/// 解析 `http://host[:port][/path]`；IPv6 主机使用 `[addr]:port` 形式。
fn parse_http_endpoint_value(value: &str) -> std::result::Result<HttpEndpoint, ExecutorFailure> {
    let unavailable =
        |message: String| ExecutorFailure::new(ExecutorErrorCode::Unavailable, message);
    let rest = value.strip_prefix("http://").ok_or_else(|| {
        if value.starts_with("https://") {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                "https 远程执行端点暂不支持；请在部署侧用反向代理终结 TLS 并以 http 暴露",
            )
        } else {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("远程执行端点必须是 http:// URL：{value}"),
            )
        }
    })?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    if authority.is_empty() {
        return Err(unavailable("远程执行端点缺少主机名".to_string()));
    }
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let end = stripped
            .find(']')
            .ok_or_else(|| unavailable("远程执行端点 IPv6 地址缺少右方括号".to_string()))?;
        let host = &stripped[..end];
        let suffix = &stripped[end + 1..];
        let port = if suffix.is_empty() {
            80
        } else if let Some(port) = suffix.strip_prefix(':') {
            port.parse::<u16>()
                .map_err(|_| unavailable(format!("远程执行端点端口不合法：{port}")))?
        } else {
            return Err(unavailable("远程执行端点 IPv6 地址格式不合法".to_string()));
        };
        (host.to_string(), port)
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.contains(':') {
            return Err(unavailable(
                "IPv6 远程执行端点必须使用 [地址]:端口 形式".to_string(),
            ));
        }
        let port = port
            .parse::<u16>()
            .map_err(|_| unavailable(format!("远程执行端点端口不合法：{port}")))?;
        (host.to_string(), port)
    } else {
        (authority.to_string(), 80)
    };
    if host.is_empty() {
        return Err(unavailable("远程执行端点缺少主机名".to_string()));
    }
    let path = if path.is_empty() {
        "/".to_string()
    } else {
        path.to_string()
    };
    Ok(HttpEndpoint { host, port, path })
}

/// 执行一次远程 HTTP 交换：连接 → 发送请求 → 读取完整响应 → 解析。
async fn http_exchange(
    endpoint: &HttpEndpoint,
    execute: &Execute,
    auth_token: Option<&str>,
) -> std::result::Result<HttpExecutorResponse, ExecutorFailure> {
    let disconnected = |error: std::io::Error| {
        ExecutorFailure::new(
            ExecutorErrorCode::Unavailable,
            format!("无法连接远程执行服务 {}：{error}", endpoint.display()),
        )
        .retryable()
    };
    let mut stream = TcpStream::connect((endpoint.host.as_str(), endpoint.port))
        .await
        .map_err(disconnected)?;
    let mut body_value = serde_json::to_value(execute).map_err(|error| {
        ExecutorFailure::new(
            ExecutorErrorCode::InternalError,
            format!("序列化远程执行请求失败：{error}"),
        )
    })?;
    body_value["type"] = Value::String("execute".to_string());
    let body = serde_json::to_vec(&body_value).map_err(|error| {
        ExecutorFailure::new(
            ExecutorErrorCode::InternalError,
            format!("序列化远程执行请求失败：{error}"),
        )
    })?;
    let host_header = if endpoint.port == 80 {
        endpoint.host_literal()
    } else {
        format!("{}:{}", endpoint.host_literal(), endpoint.port)
    };
    let mut head = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\nUser-Agent: kemo-runtime/{}\r\n{}: {}\r\n",
        endpoint.path,
        host_header,
        body.len(),
        env!("CARGO_PKG_VERSION"),
        HTTP_PROTOCOL_HEADER,
        PROTOCOL,
    );
    if let Some(token) = auth_token {
        let token = token.trim();
        if token.contains('\r') || token.contains('\n') {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                "KEMO_REMOTE_EXECUTOR_TOKEN 含非法换行符".to_string(),
            ));
        }
        head.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .await
        .map_err(disconnected)?;
    stream.write_all(&body).await.map_err(disconnected)?;
    stream.flush().await.map_err(disconnected)?;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = stream.read(&mut chunk).await.map_err(disconnected)?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..read]);
        if raw.len() > MAX_HTTP_RESPONSE_BYTES {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("远程执行响应超过上限（{MAX_HTTP_RESPONSE_BYTES} 字节）"),
            ));
        }
    }
    parse_http_response(&raw)
}

/// 解析远程执行服务的 HTTP/1.1 响应；要求 JSON 信封且非 chunked。
fn parse_http_response(raw: &[u8]) -> std::result::Result<HttpExecutorResponse, ExecutorFailure> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                "远程执行响应缺少 HTTP 头/体分隔",
            )
        })?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("无法解析远程执行 HTTP 状态行：{status_line}"),
            )
        })?;
    let mut chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            let value = value.trim();
            if name == "transfer-encoding" && value.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
            if name == "content-length" {
                content_length = value.parse::<usize>().ok();
            }
        }
    }
    let body = &raw[split + 4..];
    if !(200..300).contains(&status) {
        let snippet = String::from_utf8_lossy(body);
        let snippet: String = snippet.chars().take(300).collect();
        return Err(ExecutorFailure::new(
            ExecutorErrorCode::ProtocolError,
            format!("远程执行服务返回 HTTP {status}：{snippet}"),
        ));
    }
    if chunked {
        return Err(ExecutorFailure::new(
            ExecutorErrorCode::ProtocolError,
            "远程执行服务返回 chunked 响应；HTTP 传输要求 Content-Length 或连接关闭分隔",
        ));
    }
    let body = match content_length {
        Some(length) if length > body.len() => {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!(
                    "远程执行响应体不完整（声明 {length} 字节，实际 {} 字节）",
                    body.len()
                ),
            ))
        }
        Some(length) => &body[..length],
        None => body,
    };
    let response: HttpExecutorResponse = serde_json::from_slice(body).map_err(|error| {
        ExecutorFailure::new(
            ExecutorErrorCode::ProtocolError,
            format!("远程执行响应不是合法 JSON：{error}"),
        )
    })?;
    if response.protocol != PROTOCOL {
        return Err(ExecutorFailure::new(
            ExecutorErrorCode::ProtocolError,
            format!(
                "远程执行响应 protocol={}，期望 {PROTOCOL}",
                response.protocol
            ),
        ));
    }
    Ok(response)
}

async fn cancel_session(
    stdin: &mut ChildStdin,
    reader: &mut BufReader<ChildStdout>,
    request_id: &OpaqueId,
    max_bytes: u64,
) {
    let cancel = Cancel {
        request_id: request_id.clone(),
        reason: "运行取消或超时".to_string(),
        deadline_ms: Some(800),
    };
    let _ = tokio::time::timeout(Duration::from_millis(800), async {
        if send_line(stdin, &CoreToExecutor::Cancel(cancel)).await.is_err() {
            return;
        }
        while let Ok(Some(line)) = read_line(reader, max_bytes).await {
            if matches!(decode_executor_line(&line), Ok(ExecutorToCore::Cancelled(ack)) if &ack.request_id == request_id) {
                break;
            }
        }
    }).await;
}

async fn graceful_shutdown(
    child: &mut Child,
    stdin: &mut ChildStdin,
    reader: &mut BufReader<ChildStdout>,
) -> Option<()> {
    let _ = send_line(
        stdin,
        &CoreToExecutor::Shutdown(Shutdown {
            reason: Some("执行完成".to_string()),
            deadline_ms: Some(1000),
        }),
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    while let Ok(Ok(Some(line))) =
        tokio::time::timeout_at(deadline, read_line(reader, 1024 * 1024)).await
    {
        if matches!(
            decode_executor_line(&line),
            Ok(kemo_contracts::executor::ExecutorToCore::ShutdownAck(_))
        ) {
            break;
        }
    }
    terminate(child).await;
    Some(())
}

async fn terminate(child: &mut Child) {
    if let Some(id) = child.id() {
        let _ = id;
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

fn stderr_log_event(text: String) -> ExecutorEvent {
    ExecutorEvent::Log {
        level: LogLevel::Warn,
        message: format!("[stderr] {text}"),
        data: None,
    }
}

async fn read_stderr_line(
    reader: &mut Option<BufReader<ChildStderr>>,
    max_bytes: u64,
) -> std::io::Result<Option<String>> {
    let Some(reader) = reader.as_mut() else {
        return Ok(None);
    };
    let mut buffer = Vec::new();
    let read = reader.read_until(b'\n', &mut buffer).await?;
    if read == 0 {
        return Ok(None);
    }
    if buffer.len() as u64 > max_bytes {
        buffer.truncate(max_bytes.max(1) as usize);
    }
    let line = String::from_utf8_lossy(&buffer).trim_end().to_string();
    if line.is_empty() {
        return Ok(None);
    }
    Ok(Some(line))
}

async fn read_line(
    reader: &mut BufReader<ChildStdout>,
    max_bytes: u64,
) -> std::result::Result<Option<String>, ExecutorFailure> {
    let mut buffer = Vec::new();
    let read = reader
        .read_until(b'\n', &mut buffer)
        .await
        .map_err(|error| {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("读取执行器输出失败：{error}"),
            )
        })?;
    if read == 0 {
        return Ok(None);
    }
    if buffer.len() as u64 > max_bytes {
        return Err(ExecutorFailure::new(
            ExecutorErrorCode::ProtocolError,
            format!("执行器单行消息超过上限 {max_bytes} 字节"),
        ));
    }
    let line = String::from_utf8_lossy(&buffer).trim_end().to_string();
    if line.is_empty() {
        return Ok(Some(String::new()));
    }
    Ok(Some(line))
}

async fn send_line<T: Serialize>(
    stdin: &mut ChildStdin,
    message: &T,
) -> std::result::Result<(), ExecutorFailure> {
    let line = encode_line(message).map_err(|error| {
        ExecutorFailure::new(
            ExecutorErrorCode::InternalError,
            format!("消息序列化失败：{error}"),
        )
    })?;
    stdin.write_all(line.as_bytes()).await.map_err(|error| {
        ExecutorFailure::new(ExecutorErrorCode::Crash, format!("写入执行器失败：{error}"))
    })?;
    stdin.write_all(b"\n").await.map_err(|error| {
        ExecutorFailure::new(ExecutorErrorCode::Crash, format!("写入执行器失败：{error}"))
    })?;
    stdin.flush().await.map_err(|error| {
        ExecutorFailure::new(
            ExecutorErrorCode::Crash,
            format!("刷新执行器输入失败：{error}"),
        )
    })?;
    Ok(())
}

/// 正常执行和检查点恢复都不能把缺失的必需文件当作空输入继续传递。
pub fn missing_required_file<'a>(
    contract: &'a [Port],
    outputs: &BTreeMap<String, Vec<DataValue>>,
) -> Option<&'a Port> {
    contract.iter().find(|port| {
        port.required
            && port.data_type == kemo_contracts::data::DataType::File
            && outputs.get(&port.id).is_none_or(Vec::is_empty)
    })
}

fn validate_result(
    result: ExecutionResult,
    contract: &[Port],
) -> std::result::Result<ExecutionResult, ExecutorFailure> {
    if let Some(port) = missing_required_file(contract, &result.outputs) {
        return Err(ExecutorFailure::new(
            ExecutorErrorCode::InvalidOutput,
            format!("缺少必需文件输出：{}", port.id),
        ));
    }
    for (port_id, values) in &result.outputs {
        let Some(port) = contract.iter().find(|port| &port.id == port_id) else {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::InvalidOutput,
                format!("执行器返回了未声明的输出端口 {port_id}"),
            ));
        };
        if port.dimension == kemo_contracts::data::Dimension::Single && values.len() != 1 {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::InvalidOutput,
                format!(
                    "单值输出端口 {port_id} 必须恰好返回 1 个值，实际 {} 个",
                    values.len()
                ),
            ));
        }
        for value in values {
            // 媒体/引用端口的输出允许先给「待入库的暂存文件」提示，
            // 由引擎在同一次执行的输出目录内完成产物入库并用真实 Ref 替换。
            if is_staged_file_hint(port, value) {
                continue;
            }
            let issues = value.validate();
            if !issues.is_empty() {
                return Err(ExecutorFailure::new(
                    ExecutorErrorCode::InvalidOutput,
                    format!("输出端口 {port_id} 的值不合法：{}", issues.join("；")),
                ));
            }
        }
    }
    Ok(result)
}

/// 判断媒体端口的输出是否是合法的暂存文件提示（`{"staged_file": "..."}`）。
fn is_staged_file_hint(port: &Port, value: &kemo_contracts::data::DataValue) -> bool {
    if !port.data_type.is_media() {
        return false;
    }
    value.value.as_ref().is_some_and(|value| {
        value
            .get("staged_file")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|path| !path.trim().is_empty())
    })
}

/// 判断执行器是否声明了流式能力（Phase 0 仅用于提示）。
pub fn supports_streaming(capabilities: &ExecutorCapabilities) -> bool {
    capabilities.streaming
}

#[cfg(test)]
mod interaction_tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn pending_interactions_roundtrip() {
        let pending = PendingInteractions::new();
        let receiver = pending.register("int_1").expect("register 必须成功");
        assert_eq!(pending.pending_count(), 1);
        assert!(pending.register("int_1").is_none(), "重复注册必须被拒绝");
        assert!(pending.respond("int_1", json!({ "approved": true })));
        assert_eq!(
            receiver.await.expect("decision 必须送达"),
            json!({ "approved": true })
        );
        assert_eq!(pending.pending_count(), 0);
        assert!(!pending.respond("int_1", json!({})));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_flag_is_shared_across_clones() {
        let flag = CancelFlag::new();
        let clone = flag.clone();
        assert!(!clone.is_cancelled());
        flag.cancel();
        assert!(clone.is_cancelled());
    }

    #[test]
    fn validation_rejects_unknown_output_port() {
        let mut outputs = BTreeMap::new();
        outputs.insert(
            "unknown".to_string(),
            vec![DataValue {
                data_type: kemo_contracts::data::DataType::String,
                custom_type: None,
                dimension: kemo_contracts::data::Dimension::Single,
                value: Some(serde_json::json!("x")),
            }],
        );
        let contract = vec![Port {
            id: "text".into(),
            data_type: kemo_contracts::data::DataType::String,
            dimension: kemo_contracts::data::Dimension::Single,
            ..Port::default()
        }];
        let result = ExecutionResult {
            request_id: "req".parse().unwrap(),
            outputs,
            control: None,
            metrics: None,
        };
        let error = validate_result(result, &contract).unwrap_err();
        assert_eq!(error.code, ExecutorErrorCode::InvalidOutput);
    }

    #[test]
    fn required_file_groups_reject_missing_or_empty_values() {
        let mut port = Port {
            id: "docs".into(),
            data_type: kemo_contracts::data::DataType::File,
            dimension: kemo_contracts::data::Dimension::List,
            ..Port::default()
        };
        let empty = BTreeMap::from([("docs".into(), vec![])]);
        assert!(missing_required_file(std::slice::from_ref(&port), &BTreeMap::new()).is_some());
        assert!(missing_required_file(std::slice::from_ref(&port), &empty).is_some());
        port.required = false;
        assert!(missing_required_file(&[port], &empty).is_none());
    }

    #[test]
    fn manager_defaults_are_sane() {
        let manager = ExecutorManager::new();
        assert!(manager.default_timeout.as_secs() >= 1);
        assert!(!manager.resident_idle.is_zero());
    }

    #[test]
    fn parses_http_endpoints() {
        let endpoint = parse_http_endpoint_value("http://127.0.0.1:8099/kemo/executor/execute")
            .expect("endpoint");
        assert_eq!(endpoint.host, "127.0.0.1");
        assert_eq!(endpoint.port, 8099);
        assert_eq!(endpoint.path, "/kemo/executor/execute");
        assert_eq!(
            endpoint.display(),
            "http://127.0.0.1:8099/kemo/executor/execute"
        );

        let default_port = parse_http_endpoint_value("http://example.test").expect("endpoint");
        assert_eq!(default_port.port, 80);
        assert_eq!(default_port.path, "/");

        let ipv6 = parse_http_endpoint_value("http://[::1]:9000/x").expect("endpoint");
        assert_eq!(ipv6.host, "::1");
        assert_eq!(ipv6.display(), "http://[::1]:9000/x");

        assert!(parse_http_endpoint_value("https://example.test/x").is_err());
        assert!(parse_http_endpoint_value("ftp://example.test/x").is_err());
        assert!(parse_http_endpoint_value("http://").is_err());
        assert!(parse_http_endpoint_value("http://host:99999/x").is_err());
    }

    #[test]
    fn parses_http_executor_response_envelope() {
        let body = r#"{"protocol":"kemo.contracts/executor/v1","request_id":"req_test","messages":[{"type":"log","request_id":"req_test","level":"info","message":"remote hello"}]}"#;
        let raw = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let response = parse_http_response(raw.as_bytes()).expect("response");
        assert_eq!(response.protocol, PROTOCOL);
        assert_eq!(response.messages.len(), 1);
    }

    #[test]
    fn rejects_bad_http_responses() {
        let not_found = b"HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\n\r\nnope";
        assert!(parse_http_response(not_found).is_err());
        let truncated = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{}";
        assert!(parse_http_response(truncated).is_err());
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n";
        assert!(parse_http_response(chunked).is_err());
        let no_separator = b"HTTP/1.1 200 OK";
        assert!(parse_http_response(no_separator).is_err());
        let wrong_protocol =
            b"HTTP/1.1 200 OK\r\nContent-Length: 37\r\n\r\n{\"protocol\":\"other\",\"messages\":[]}";
        assert!(parse_http_response(wrong_protocol).is_err());
    }
}
