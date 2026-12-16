//! 运行引擎：按拓扑顺序调度节点，驱动执行器，发出运行事件。
//!
//! Phase 1 在串行执行的基础上支持控制边门控：未被激活的分支节点会标记为 skipped，
//! 其下游 data 依赖也会级联跳过。事件通过闭包直接交给调用方（服务层负责持久化）。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use kemo_contracts::data::DataValue;
use kemo_contracts::events::{Envelope, EventType};
use kemo_contracts::executor::{ControlOutput, EnvMap, ExecutionContext, LogLevel};
use kemo_contracts::ids::OpaqueId;

use crate::cache::{compute_key, CachedNodeOutput, NodeCacheStore};
use crate::cas::{ContentStore, MaterializedArtifact};
use crate::error::RuntimeError;
use crate::executor::{
    CancelFlag, ExecutionSpec, ExecutorEvent, ExecutorFailure, ExecutorManager, PendingInteractions,
};
use crate::persistence::now_rfc3339;
use crate::registry::Registry;
use crate::scheduler::ModuleGovernor;
use crate::workflow::{
    resolve_with_options, ResolveOptions, ResolvedNode, ResolvedWorkflow, WorkflowDocument,
};

/// Windows 的 canonicalize 会返回 `\\?\C:\...`。Node 对扩展路径支持良好，
/// 但测试预加载（NODE_OPTIONS --require）等入口在部分版本会把它误解析为 UNC。
/// 传给解释器的脚本入口因此去掉设备前缀，仍保持绝对路径。
#[cfg(windows)]
fn interpreter_entry_path(entry: &Path) -> String {
    let path = entry.to_string_lossy();
    path.strip_prefix(r"\\?\")
        .unwrap_or(path.as_ref())
        .to_owned()
}

#[cfg(not(windows))]
fn interpreter_entry_path(entry: &Path) -> String {
    entry.to_string_lossy().into_owned()
}

/// 顶层节点返回时同步持久化，不能等并发批次中其他节点（例如人工审批）结束。
pub type CheckpointWriter = Arc<
    dyn Fn(&str, &OpaqueId, &BTreeMap<String, Vec<DataValue>>) -> Result<(), RuntimeError>
        + Send
        + Sync,
>;

/// 运行选项。
#[derive(Clone)]
pub struct RunOptions {
    /// run 工作目录根（每次 run 使用其下的子目录）。
    pub workspace_root: PathBuf,
    pub cancel: CancelFlag,
    pub env: Option<EnvMap>,
    pub secrets: Option<EnvMap>,
    /// 单节点默认超时（模块声明优先级更高）。
    pub node_timeout: Option<Duration>,
    /// 事件 seq 起始值（服务层先写过 run.created 时传 1）。
    pub start_seq: u64,
    /// 交互应答表；服务层持有同一实例用于接收 HTTP 决策。
    pub interactions: PendingInteractions,
    /// 同一批可并发执行的节点上限（默认 4）。
    pub max_parallel: usize,
    /// 可重试失败的基础退避毫秒数（默认 100，按尝试次数指数增长）。
    pub retry_backoff_base_ms: u64,
    /// 退避上限（默认 1000 毫秒）。
    pub retry_backoff_max_ms: u64,
    /// 检查点恢复种子：已完成节点的输出、跳过集合、重跑计数与控制门状态。
    pub resume: Option<ResumeSeed>,
    pub checkpoint: Option<CheckpointWriter>,
    /// 独占模式下宿主注入的官方网关环境（仅对官方 gateway-executor 生效）。
    pub gateway_env: Option<EnvMap>,
    /// 独占模式下宿主注入的官方网关密钥（仅对官方 gateway-executor 生效）。
    pub gateway_secrets: Option<EnvMap>,
}

/// 检查点恢复种子。
///
/// 服务层从父 run 的 node_runs 与事件历史重建这些状态后交给引擎；引擎把它们当作
/// 本轮已完成的节点，只调度剩余节点，也不会为其重新发出事件。
#[derive(Debug, Clone, Default)]
pub struct ResumeSeed {
    /// node_id -> (output_port -> values)。
    pub completed: BTreeMap<String, BTreeMap<String, Vec<DataValue>>>,
    /// 已跳过的节点 ID。
    pub skipped: BTreeSet<String>,
    /// node_id -> 已发生的执行次数。
    pub attempts: BTreeMap<String, u32>,
    /// 已激活的控制边 ID。
    pub activated_controls: BTreeSet<String>,
    /// loop edge ID -> 已发生的迭代次数。
    pub loop_iterations: BTreeMap<String, u32>,
}

impl RunOptions {
    pub fn for_host(
        workspace_root: PathBuf,
        max_parallel: usize,
        timeout: Duration,
        policy: &crate::GatewayPolicyConfig,
        key: Option<&str>,
    ) -> Self {
        let mut options = Self::new(workspace_root);
        options.max_parallel = max_parallel;
        options.node_timeout = Some(timeout);
        if policy.is_enforced() {
            options.gateway_env = Some(EnvMap::from([(
                "KEMO_GATEWAY_BASE_URL".into(),
                policy.base_url.clone(),
            )]));
            options.gateway_secrets =
                key.map(|value| EnvMap::from([("KEMO_GATEWAY_API_KEY".into(), value.into())]));
        }
        options
    }

    pub fn new(workspace_root: impl Into<PathBuf>) -> Self {
        Self {
            workspace_root: workspace_root.into(),
            cancel: CancelFlag::new(),
            env: None,
            secrets: None,
            node_timeout: Some(Duration::from_secs(300)),
            start_seq: 0,
            interactions: PendingInteractions::new(),
            max_parallel: 4,
            retry_backoff_base_ms: 100,
            retry_backoff_max_ms: 1000,
            resume: None,
            checkpoint: None,
            gateway_env: None,
            gateway_secrets: None,
        }
    }
}

/// 单节点执行报告。
#[derive(Debug, Clone)]
pub struct NodeReport {
    pub node_id: String,
    pub state: String,
    pub outputs: BTreeMap<String, Vec<DataValue>>,
    pub error: Option<Value>,
    pub duration_ms: u64,
}

/// 一次运行的最终报告。
#[derive(Debug, Clone)]
pub struct RunReport {
    pub run_id: OpaqueId,
    pub state: String,
    pub error: Option<Value>,
    pub duration_ms: u64,
    pub node_reports: Vec<NodeReport>,
    pub outputs: BTreeMap<String, BTreeMap<String, Vec<DataValue>>>,
}

/// 共享事件发射器（维护 run 内单调 seq）。
///
/// 节点可并发执行，事件通过互斥锁串行写入同一个 sink；seq 用原子计数保证唯一。
struct SharedEmitter<'a, S: FnMut(Envelope)> {
    run_id: OpaqueId,
    seq: AtomicU64,
    sink: Mutex<&'a mut S>,
}

impl<'a, S: FnMut(Envelope)> SharedEmitter<'a, S> {
    fn new(run_id: OpaqueId, seq: u64, sink: &'a mut S) -> Self {
        Self {
            run_id,
            seq: AtomicU64::new(seq),
            sink: Mutex::new(sink),
        }
    }

    fn emit(
        &self,
        event_type: EventType,
        node_id: Option<&str>,
        execution_id: Option<&OpaqueId>,
        payload: Value,
    ) {
        let seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let event_id = format!("evt_{}", seq)
            .parse::<OpaqueId>()
            .expect("事件 ID 必须合法");
        let mut envelope = Envelope::new(
            self.run_id.clone(),
            seq,
            event_id,
            now_rfc3339(),
            event_type,
            payload,
        );
        envelope.node_id = node_id.and_then(|value| value.parse::<OpaqueId>().ok());
        envelope.execution_id = execution_id.cloned();
        let mut sink = self.sink.lock().expect("事件 sink 锁不能中毒");
        (**sink)(envelope);
    }
}

/// 节点在当前调度轮次中的状态。
enum NodeStatus {
    /// 依赖已满足，可执行。
    Ready,
    /// 仍有未完成的上游节点。
    Pending,
    /// 应跳过（控制门未激活或上游已跳过）。
    Skip(String),
}

/// 运行引擎。
pub struct Engine {
    pub registry: Arc<Registry>,
    pub cas: Arc<ContentStore>,
    pub executors: ExecutorManager,
    /// 节点级缓存后端；未接线时不做缓存。
    pub cache: Option<Arc<dyn NodeCacheStore>>,
    /// 模块级并发治理器；未接线时不做模块限流。
    pub governor: Option<Arc<ModuleGovernor>>,
}

impl Engine {
    pub fn new(
        registry: Arc<Registry>,
        cas: Arc<ContentStore>,
        executors: ExecutorManager,
    ) -> Self {
        Self {
            registry,
            cas,
            executors,
            cache: None,
            governor: None,
        }
    }

    /// 接线节点级缓存后端。
    pub fn with_cache(mut self, cache: Arc<dyn NodeCacheStore>) -> Self {
        self.cache = Some(cache);
        self
    }

    /// 接线模块级并发治理器（跨运行共享）。
    pub fn with_governor(mut self, governor: Option<Arc<ModuleGovernor>>) -> Self {
        self.governor = governor;
        self
    }

    /// 动态调度执行工作流：无依赖的节点可以并发执行，返回最终运行报告。
    pub async fn run<S>(
        &self,
        run_id: OpaqueId,
        workflow: &ResolvedWorkflow,
        options: RunOptions,
        sink: &mut S,
    ) -> Result<RunReport, RuntimeError>
    where
        S: FnMut(Envelope) + Send,
    {
        let started = Instant::now();
        let emitter = Arc::new(SharedEmitter::new(run_id.clone(), options.start_seq, sink));
        let mut node_reports: Vec<NodeReport> = Vec::new();
        let mut outputs: BTreeMap<String, BTreeMap<String, Vec<DataValue>>> = BTreeMap::new();
        let mut node_executions = 0u32;
        // 每个节点的执行次数（含回环重跑），用于 node.started.attempt。
        let mut attempts: BTreeMap<String, u32> = BTreeMap::new();
        // 每条回环边已经发生的迭代次数（熔断预算按边独立计数）。
        let mut loop_iterations: BTreeMap<String, u32> = BTreeMap::new();
        // 控制门：已激活的 control 边 ID；skipped：被跳过的节点。
        let mut activated_controls: BTreeSet<String> = BTreeSet::new();
        let mut skipped: BTreeSet<String> = BTreeSet::new();
        // 并发上限：工作流声明优先于宿主默认值（KEMO_MAX_PARALLEL）。
        let max_parallel = workflow.max_parallel.unwrap_or(options.max_parallel).max(1);
        // 检查点恢复：把父 run 已完成的状态当作本轮起点，只调度剩余节点。
        if let Some(seed) = options.resume.clone() {
            outputs.extend(seed.completed);
            skipped.extend(seed.skipped);
            attempts.extend(seed.attempts);
            activated_controls.extend(seed.activated_controls);
            loop_iterations.extend(seed.loop_iterations);
        }

        emitter.emit(
            EventType::RunStateChanged,
            None,
            None,
            json!({ "from": "created", "to": "running" }),
        );

        'schedule: loop {
            if options.cancel.is_cancelled() {
                emitter.emit(
                    EventType::RunStateChanged,
                    None,
                    None,
                    json!({ "from": "running", "to": "cancelled" }),
                );
                emitter.emit(
                    EventType::RunFinished,
                    None,
                    None,
                    json!({
                        "state": "cancelled",
                        "duration_ms": started.elapsed().as_millis() as u64,
                    }),
                );
                return Ok(RunReport {
                    run_id,
                    state: "cancelled".to_string(),
                    error: None,
                    duration_ms: started.elapsed().as_millis() as u64,
                    node_reports,
                    outputs,
                });
            }

            // 1) 扫描本轮状态：把可判定的分支标记为跳过，收集可并发执行的节点。
            let mut ready: Vec<String> = Vec::new();
            for node_id in &workflow.order {
                if outputs.contains_key(node_id) || skipped.contains(node_id) {
                    continue;
                }
                match Self::node_status(node_id, workflow, &outputs, &skipped, &activated_controls)
                {
                    NodeStatus::Skip(reason) => {
                        emitter.emit(
                            EventType::NodeStateChanged,
                            Some(node_id),
                            None,
                            json!({ "from": "pending", "to": "skipped" }),
                        );
                        emitter.emit(
                            EventType::NodeSkipped,
                            Some(node_id),
                            None,
                            json!({ "reason": reason }),
                        );
                        node_reports.push(NodeReport {
                            node_id: node_id.clone(),
                            state: "skipped".to_string(),
                            outputs: BTreeMap::new(),
                            error: None,
                            duration_ms: 0,
                        });
                        skipped.insert(node_id.clone());
                    }
                    NodeStatus::Ready => ready.push(node_id.clone()),
                    NodeStatus::Pending => {}
                }
            }

            let finished = outputs.len() + skipped.len();
            if ready.is_empty() {
                if finished >= workflow.order.len() {
                    break 'schedule;
                }
                return Err(RuntimeError::Engine(
                    "调度停滞：存在无法就绪的节点".to_string(),
                ));
            }

            // 2) 取一批节点并发执行；先发出 ready/started 事件，再统一构造执行 future。
            let batch: Vec<String> = ready.into_iter().take(max_parallel).collect();
            let mut metas: Vec<(String, OpaqueId, Instant, u32)> = Vec::with_capacity(batch.len());
            for node_id in &batch {
                node_executions += 1;
                let execution_id = format!("ex_{}", node_executions)
                    .parse::<OpaqueId>()
                    .map_err(|_| RuntimeError::Engine("执行 ID 生成失败".to_string()))?;
                emitter.emit(
                    EventType::NodeStateChanged,
                    Some(node_id),
                    Some(&execution_id),
                    json!({ "from": "pending", "to": "ready" }),
                );
                let attempt = {
                    let counter = attempts.entry(node_id.clone()).or_insert(0);
                    *counter += 1;
                    *counter
                };
                emitter.emit(
                    EventType::NodeStarted,
                    Some(node_id),
                    Some(&execution_id),
                    json!({ "attempt": attempt }),
                );
                metas.push((node_id.clone(), execution_id, Instant::now(), attempt));
            }

            let mut futures = Vec::with_capacity(metas.len());
            for (node_id, execution_id, _, attempt) in &metas {
                let Some(resolved_node) = workflow.nodes.get(node_id) else {
                    return Err(RuntimeError::Engine(format!(
                        "拓扑中的节点 {node_id} 不存在"
                    )));
                };
                let inputs = self.collect_inputs(node_id, workflow, &outputs);
                let config_inputs = self.collect_config_inputs(node_id, workflow);
                futures.push(self.execute_node(
                    &run_id,
                    node_id,
                    resolved_node,
                    execution_id,
                    inputs,
                    config_inputs,
                    &options,
                    Arc::clone(&emitter),
                    *attempt,
                    0,
                ));
            }

            let results = futures_util::future::join_all(futures).await;

            // 3) 按 batch 顺序处理结果，保证事件顺序稳定。
            //    可重试失败在本节点内按 max_retries 指数退避重试，不阻塞同批其他节点。
            for ((node_id, mut execution_id, node_started, attempt), outcome) in
                metas.into_iter().zip(results)
            {
                let mut attempt = attempt;
                let mut outcome = outcome;
                'outcome: loop {
                    match &outcome {
                        Ok((node_outputs, control, duration_ms)) => {
                            emitter.emit(
                                EventType::NodeStateChanged,
                                Some(node_id.as_str()),
                                Some(&execution_id),
                                json!({ "from": "running", "to": "succeeded" }),
                            );
                            emitter.emit(
                                EventType::NodeSucceeded,
                                Some(node_id.as_str()),
                                Some(&execution_id),
                                json!({ "duration_ms": *duration_ms }),
                            );
                            if let Some(control) = control.clone() {
                                let signal = control.signal.as_str().to_string();
                                let route = control
                                    .payload
                                    .as_ref()
                                    .and_then(|payload| payload.get("route"))
                                    .and_then(Value::as_str)
                                    .map(str::to_string);
                                let loop_edge = workflow
                                    .loop_edges
                                    .iter()
                                    .find(|edge| {
                                        edge.source_node == node_id
                                            && edge.matches(&signal, route.as_deref())
                                    })
                                    .cloned();
                                if let Some(loop_edge) = loop_edge {
                                    let iteration = {
                                        let counter = loop_iterations
                                            .entry(loop_edge.edge_id.clone())
                                            .or_insert(0);
                                        *counter += 1;
                                        *counter
                                    };
                                    let mut signal_payload = json!({
                                        "signal": signal,
                                        "from_node_id": node_id,
                                    });
                                    if let Some(route) = &route {
                                        signal_payload["route"] = Value::String(route.clone());
                                    }
                                    emitter.emit(
                                        EventType::ControlSignal,
                                        Some(node_id.as_str()),
                                        Some(&execution_id),
                                        signal_payload,
                                    );
                                    if iteration > loop_edge.max_iterations {
                                        let message = format!(
                                            "回环 {} 已执行 {} 次，超过上限 {}",
                                            loop_edge.edge_id,
                                            iteration - 1,
                                            loop_edge.max_iterations
                                        );
                                        let error = json!({
                                            "code": "LOOP_BUDGET_EXCEEDED",
                                            "message": message,
                                            "retryable": false,
                                        });
                                        emitter.emit(
                                            EventType::BudgetExceeded,
                                            None,
                                            None,
                                            json!({
                                                "kind": "loops",
                                                "limit": loop_edge.max_iterations,
                                                "used": iteration - 1,
                                                "edge_id": loop_edge.edge_id,
                                                "message": message,
                                            }),
                                        );
                                        emitter.emit(
                                            EventType::RunStateChanged,
                                            None,
                                            None,
                                            json!({ "from": "running", "to": "failed" }),
                                        );
                                        emitter.emit(
                                            EventType::RunFinished,
                                            None,
                                            None,
                                            json!({
                                                "state": "failed",
                                                "duration_ms": started.elapsed().as_millis() as u64,
                                                "error": error,
                                            }),
                                        );
                                        return Ok(RunReport {
                                            run_id,
                                            state: "failed".to_string(),
                                            error: Some(error),
                                            duration_ms: started.elapsed().as_millis() as u64,
                                            node_reports,
                                            outputs,
                                        });
                                    }
                                    emitter.emit(
                                        EventType::LoopIteration,
                                        Some(node_id.as_str()),
                                        Some(&execution_id),
                                        json!({
                                            "edge_id": loop_edge.edge_id,
                                            "iteration": iteration,
                                            "max_iterations": loop_edge.max_iterations,
                                            "scope": loop_edge.scope,
                                            "from_node_id": node_id,
                                            "to_node_id": loop_edge.target_node,
                                        }),
                                    );
                                    // 重置作用域与源节点：下一批重新执行，形成受控的新一轮迭代。
                                    let reset_nodes: BTreeSet<String> = loop_edge
                                        .scope
                                        .iter()
                                        .cloned()
                                        .chain(std::iter::once(node_id.clone()))
                                        .collect();
                                    for id in &reset_nodes {
                                        outputs.remove(id);
                                        skipped.remove(id);
                                    }
                                    node_reports
                                        .retain(|report| !reset_nodes.contains(&report.node_id));
                                    activated_controls.retain(|edge_id| {
                                        !reset_nodes.iter().any(|source| {
                                            workflow.control_outgoing.get(source).is_some_and(
                                                |gates| {
                                                    gates
                                                        .iter()
                                                        .any(|gate| &gate.edge_id == edge_id)
                                                },
                                            )
                                        })
                                    });
                                    // join_all 已经执行了同批的其他节点；先消费它们的结果，不能重复外部副作用。
                                    break 'outcome;
                                }
                                for gate in workflow
                                    .control_outgoing
                                    .get(&node_id)
                                    .map(Vec::as_slice)
                                    .unwrap_or(&[])
                                {
                                    if gate.signal != signal {
                                        continue;
                                    }
                                    let matched = match (&gate.key, &route) {
                                        (None, _) => true,
                                        (Some(key), Some(route)) => key == route,
                                        (Some(_), None) => false,
                                    };
                                    if matched {
                                        activated_controls.insert(gate.edge_id.clone());
                                    }
                                }
                                let mut signal_payload = json!({
                                    "signal": signal,
                                    "from_node_id": node_id,
                                });
                                if let Some(route) = &route {
                                    signal_payload["route"] = Value::String(route.clone());
                                }
                                emitter.emit(
                                    EventType::ControlSignal,
                                    Some(node_id.as_str()),
                                    Some(&execution_id),
                                    signal_payload,
                                );
                            }
                            outputs.insert(node_id.clone(), node_outputs.clone());
                            node_reports.push(NodeReport {
                                node_id,
                                state: "succeeded".to_string(),
                                outputs: node_outputs.clone(),
                                error: None,
                                duration_ms: *duration_ms,
                            });
                            let _ = node_started;
                            break 'outcome;
                        }
                        Err((failure, cancelled)) => {
                            let failure = failure.clone();
                            let cancelled = *cancelled;
                            if cancelled {
                                emitter.emit(
                                    EventType::NodeStateChanged,
                                    Some(node_id.as_str()),
                                    Some(&execution_id),
                                    json!({ "from": "running", "to": "cancelled" }),
                                );
                                emitter.emit(
                                    EventType::RunStateChanged,
                                    None,
                                    None,
                                    json!({ "from": "running", "to": "cancelled" }),
                                );
                                emitter.emit(
                                    EventType::RunFinished,
                                    None,
                                    None,
                                    json!({
                                        "state": "cancelled",
                                        "duration_ms": started.elapsed().as_millis() as u64,
                                    }),
                                );
                                return Ok(RunReport {
                                    run_id,
                                    state: "cancelled".to_string(),
                                    error: None,
                                    duration_ms: started.elapsed().as_millis() as u64,
                                    node_reports,
                                    outputs,
                                });
                            }
                            if failure.retryable {
                                let max_retries = workflow
                                    .nodes
                                    .get(&node_id)
                                    .map(|node| node.module.limits.max_retries.unwrap_or(0))
                                    .unwrap_or(0);
                                if attempt <= max_retries {
                                    node_executions += 1;
                                    let next_execution_id = format!("ex_{}", node_executions)
                                        .parse::<OpaqueId>()
                                        .map_err(|_| {
                                            RuntimeError::Engine("执行 ID 生成失败".to_string())
                                        })?;
                                    let delay_ms = options
                                        .retry_backoff_base_ms
                                        .saturating_mul(
                                            2u64.saturating_pow(attempt.saturating_sub(1).min(10)),
                                        )
                                        .min(options.retry_backoff_max_ms);
                                    emitter.emit(
                                        EventType::NodeStateChanged,
                                        Some(node_id.as_str()),
                                        Some(&execution_id),
                                        json!({
                                            "from": "running",
                                            "to": "retrying",
                                            "attempt": attempt,
                                            "max_retries": max_retries,
                                            "delay_ms": delay_ms,
                                            "error": {
                                                "code": failure.code.as_str(),
                                                "message": failure.message.clone(),
                                                "retryable": true,
                                            },
                                        }),
                                    );
                                    emitter.emit(
                                        EventType::NodeRetryScheduled,
                                        Some(node_id.as_str()),
                                        Some(&execution_id),
                                        json!({
                                            "attempt": attempt + 1,
                                            "delay_ms": delay_ms,
                                            "error": {
                                                "code": failure.code.as_str(),
                                                "message": failure.message.clone(),
                                                "retryable": true,
                                            },
                                        }),
                                    );
                                    if delay_ms > 0 {
                                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                                    }
                                    attempt += 1;
                                    if let Some(counter) = attempts.get_mut(&node_id) {
                                        *counter = attempt;
                                    }
                                    emitter.emit(
                                        EventType::NodeStateChanged,
                                        Some(node_id.as_str()),
                                        Some(&next_execution_id),
                                        json!({ "from": "retrying", "to": "running" }),
                                    );
                                    emitter.emit(
                                        EventType::NodeStarted,
                                        Some(node_id.as_str()),
                                        Some(&next_execution_id),
                                        json!({ "attempt": attempt }),
                                    );
                                    let Some(resolved_node) = workflow.nodes.get(&node_id) else {
                                        return Err(RuntimeError::Engine(format!(
                                            "拓扑中的节点 {node_id} 不存在"
                                        )));
                                    };
                                    let inputs = self.collect_inputs(&node_id, workflow, &outputs);
                                    let config_inputs =
                                        self.collect_config_inputs(&node_id, workflow);
                                    outcome = self
                                        .execute_node(
                                            &run_id,
                                            &node_id,
                                            resolved_node,
                                            &next_execution_id,
                                            inputs,
                                            config_inputs,
                                            &options,
                                            Arc::clone(&emitter),
                                            attempt,
                                            0,
                                        )
                                        .await;
                                    execution_id = next_execution_id;
                                    continue 'outcome;
                                }
                            }
                            let error = json!({
                                "code": failure.code.as_str(),
                                "message": failure.message,
                                "retryable": failure.retryable,
                            });
                            emitter.emit(
                                EventType::NodeStateChanged,
                                Some(node_id.as_str()),
                                Some(&execution_id),
                                json!({ "from": "running", "to": "failed" }),
                            );
                            emitter.emit(
                                EventType::NodeFailed,
                                Some(node_id.as_str()),
                                Some(&execution_id),
                                json!({ "error": error }),
                            );
                            node_reports.push(NodeReport {
                                node_id,
                                state: "failed".to_string(),
                                outputs: BTreeMap::new(),
                                error: Some(error.clone()),
                                duration_ms: node_started.elapsed().as_millis() as u64,
                            });
                            emitter.emit(
                                EventType::RunStateChanged,
                                None,
                                None,
                                json!({ "from": "running", "to": "failed" }),
                            );
                            emitter.emit(
                                EventType::RunFinished,
                                None,
                                None,
                                json!({
                                    "state": "failed",
                                    "duration_ms": started.elapsed().as_millis() as u64,
                                    "error": error,
                                }),
                            );
                            return Ok(RunReport {
                                run_id,
                                state: "failed".to_string(),
                                error: Some(json!({
                                    "code": failure.code.as_str(),
                                    "message": failure.message,
                                    "retryable": failure.retryable,
                                })),
                                duration_ms: started.elapsed().as_millis() as u64,
                                node_reports,
                                outputs,
                            });
                        }
                    }
                }
            }
        }

        emitter.emit(
            EventType::RunStateChanged,
            None,
            None,
            json!({ "from": "running", "to": "succeeded" }),
        );
        emitter.emit(
            EventType::RunFinished,
            None,
            None,
            json!({
                "state": "succeeded",
                "duration_ms": started.elapsed().as_millis() as u64,
            }),
        );
        Ok(RunReport {
            run_id,
            state: "succeeded".to_string(),
            error: None,
            duration_ms: started.elapsed().as_millis() as u64,
            node_reports,
            outputs,
        })
    }

    /// 判定节点当前状态：就绪、等待上游、或应跳过（门控/上游跳过）。
    fn node_status(
        node_id: &str,
        workflow: &ResolvedWorkflow,
        completed: &BTreeMap<String, BTreeMap<String, Vec<DataValue>>>,
        skipped: &BTreeSet<String>,
        activated_controls: &BTreeSet<String>,
    ) -> NodeStatus {
        if let Some(gates) = workflow.control_incoming.get(node_id) {
            for gate in gates {
                if skipped.contains(&gate.source_node) {
                    return NodeStatus::Skip(format!("控制门来源 {} 已跳过", gate.source_node));
                }
                if !completed.contains_key(&gate.source_node) {
                    return NodeStatus::Pending;
                }
            }
            let inactive: Vec<String> = gates
                .iter()
                .filter(|gate| !activated_controls.contains(&gate.edge_id))
                .map(|gate| match &gate.key {
                    Some(key) => format!("{}:{}", gate.signal, key),
                    None => gate.signal.clone(),
                })
                .collect();
            if !inactive.is_empty() {
                return NodeStatus::Skip(format!("控制门未激活：{}", inactive.join(", ")));
            }
        }
        if let Some(edges) = workflow.incoming.get(node_id) {
            for edge in edges {
                if skipped.contains(&edge.source_node) {
                    return NodeStatus::Skip(format!("上游节点 {} 已跳过", edge.source_node));
                }
                let Some(upstream) = completed.get(&edge.source_node) else {
                    return NodeStatus::Pending;
                };
                if crate::workflow::text_tool(
                    &workflow.nodes[&edge.source_node].module.reference,
                    "all_of",
                ) && !upstream.contains_key("d")
                {
                    return NodeStatus::Skip("汇合条件未满足".to_string());
                }
            }
        }
        NodeStatus::Ready
    }

    fn collect_inputs(
        &self,
        node_id: &str,
        workflow: &ResolvedWorkflow,
        completed: &BTreeMap<String, BTreeMap<String, Vec<DataValue>>>,
    ) -> BTreeMap<String, Vec<DataValue>> {
        let mut inputs: BTreeMap<String, Vec<DataValue>> = BTreeMap::new();
        let Some(edges) = workflow.incoming.get(node_id) else {
            return inputs;
        };
        for edge in edges {
            let source_port = edge.source_port.clone().unwrap_or_default();
            let Some(source_outputs) = completed.get(&edge.source_node) else {
                continue;
            };
            let Some(values) = source_outputs.get(&source_port) else {
                continue;
            };
            inputs
                .entry(edge.target_port.clone())
                .or_default()
                .extend(values.iter().cloned());
        }
        // 报告连接的是执行文本而非文件；仅传递单份交付物的名字，不引入隐式文件读取权限。
        if crate::workflow::text_tool(&workflow.nodes[node_id].module.reference, "report")
            && !inputs.contains_key("source_name")
        {
            if let Some(outputs) = edges
                .iter()
                .find(|e| e.target_port == "text_in")
                .and_then(|e| completed.get(&e.source_node))
            {
                let mut names = outputs
                    .values()
                    .flatten()
                    .filter(|v| v.data_type.is_media())
                    .filter_map(|v| v.value.as_ref()?.get("file_name")?.as_str());
                if let (Some(name), None) = (names.next(), names.next()) {
                    inputs.insert(
                        "source_name".into(),
                        vec![DataValue {
                            data_type: kemo_contracts::data::DataType::String,
                            custom_type: None,
                            dimension: kemo_contracts::data::Dimension::Single,
                            value: Some(json!(name)),
                        }],
                    );
                }
            }
        }
        inputs
    }

    /// 解析配置总线：config input id → 提供方（配置模块）的节点配置。
    /// 单绑定为对象；`multiple` 场景为数组。
    fn collect_config_inputs(
        &self,
        node_id: &str,
        workflow: &ResolvedWorkflow,
    ) -> BTreeMap<String, Value> {
        let mut resolved: BTreeMap<String, Value> = BTreeMap::new();
        let Some(bindings) = workflow.config_incoming.get(node_id) else {
            return resolved;
        };
        let mut grouped: BTreeMap<String, Vec<Value>> = BTreeMap::new();
        for binding in bindings {
            let Some(provider) = workflow.nodes.get(&binding.provider_node) else {
                continue;
            };
            // 配置解析链：注册默认（端口 default）→ 工作流共享配置 → 节点局部覆写。
            let provider_config = crate::workflow::effective_provider_config(
                &provider.module,
                &provider.definition.config,
                &workflow.document.shared_config,
            );
            let entry = grouped.entry(binding.config_input_id.clone()).or_default();
            if !entry.contains(&provider_config) {
                entry.push(provider_config);
            }
        }
        for (config_input_id, configs) in grouped {
            let value = if configs.len() == 1 {
                configs.into_iter().next().unwrap_or_else(|| json!({}))
            } else {
                Value::Array(configs)
            };
            resolved.insert(config_input_id, value);
        }
        resolved
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_node<S>(
        &self,
        run_id: &OpaqueId,
        node_id: &str,
        node: &ResolvedNode,
        execution_id: &OpaqueId,
        inputs: BTreeMap<String, Vec<DataValue>>,
        config_inputs: BTreeMap<String, Value>,
        options: &RunOptions,
        emitter: Arc<SharedEmitter<'_, S>>,
        attempt: u32,
        depth: u32,
    ) -> Result<
        (
            BTreeMap<String, Vec<DataValue>>,
            Option<kemo_contracts::executor::ControlOutput>,
            u64,
        ),
        (ExecutorFailure, bool),
    >
    where
        S: FnMut(Envelope) + Send,
    {
        let outcome = if matches!(
            node.module
                .implementation
                .as_ref()
                .map(|implementation| implementation.kind.as_str()),
            Some("subworkflow")
        ) {
            self.execute_subworkflow_node(
                run_id,
                node_id,
                node,
                execution_id,
                inputs,
                options,
                emitter,
                depth,
            )
            .await
        } else {
            self.execute_leaf_node(
                run_id,
                node_id,
                node,
                execution_id,
                inputs,
                config_inputs,
                options,
                emitter,
                attempt,
            )
            .await
        };
        if let (Some(write), Ok((outputs, _, _))) = (&options.checkpoint, &outcome) {
            write(node_id, execution_id, outputs).map_err(|error| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::InternalError,
                        format!("无法保存节点检查点：{error}"),
                    ),
                    false,
                )
            })?;
        }
        outcome
    }

    /// 单节点执行（普通执行器/脚本/智能体模块）；子工作流由 `execute_node` 分派。
    #[allow(clippy::too_many_arguments)]
    async fn execute_leaf_node<S>(
        &self,
        run_id: &OpaqueId,
        node_id: &str,
        node: &ResolvedNode,
        execution_id: &OpaqueId,
        inputs: BTreeMap<String, Vec<DataValue>>,
        config_inputs: BTreeMap<String, Value>,
        options: &RunOptions,
        emitter: Arc<SharedEmitter<'_, S>>,
        attempt: u32,
    ) -> Result<
        (
            BTreeMap<String, Vec<DataValue>>,
            Option<kemo_contracts::executor::ControlOutput>,
            u64,
        ),
        (ExecutorFailure, bool),
    >
    where
        S: FnMut(Envelope) + Send,
    {
        let node_started = Instant::now();
        let resolved = self
            .registry
            .resolve_configured_execution(&node.module.reference, &node.definition.config)
            .map_err(|error| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::Unavailable,
                        format!("模块执行计划解析失败：{error}"),
                    ),
                    false,
                )
            })?;

        // 节点级缓存：命中则复用上次成功执行的输出 / 产物 / 控制信号，
        // 不再启动执行器进程。键在“解析执行计划”之后计算，保证模块存在。
        let cache_key = if node.module.cacheable && node.gateway_key.is_none() {
            self.cache.as_ref().and_then(|_| {
                self.registry.module(&node.module.reference).map(|entry| {
                    compute_key(
                        &node.module.reference.to_string(),
                        entry.package_id.as_str(),
                        entry.package_version.as_str(),
                        &node.definition.config,
                        &config_inputs,
                        &inputs,
                    )
                })
            })
        } else {
            None
        };
        if let (Some(cache), Some(key)) = (self.cache.as_ref(), cache_key.as_ref()) {
            if let Some(hit) = cache.get(key) {
                emitter.emit(
                    EventType::NodeCacheHit,
                    Some(node_id),
                    Some(execution_id),
                    json!({
                        "cache_key": key,
                        "module_ref": node.module.reference.to_string(),
                    }),
                );
                for artifact in &hit.artifacts {
                    emitter.emit(
                        EventType::NodeArtifact,
                        Some(node_id),
                        Some(execution_id),
                        artifact_payload(artifact),
                    );
                }
                return Ok((hit.outputs, hit.control, 0));
            }
        }

        let Some(executor_entry) = self.registry.executor(&resolved.executor) else {
            return Err((
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::Unavailable,
                    format!("执行器 {} 未注册", resolved.executor),
                ),
                false,
            ));
        };

        let run_dir = options.workspace_root.join(run_id.as_str());
        let node_output_dir = run_dir.join("outputs").join(node_id);
        let temp_dir = run_dir.join("temp");
        std::fs::create_dir_all(&node_output_dir).map_err(|error| {
            (
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::InternalError,
                    format!("创建工作目录失败：{error}"),
                ),
                false,
            )
        })?;
        std::fs::create_dir_all(&temp_dir).map_err(|error| {
            (
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::InternalError,
                    format!("创建临时目录失败：{error}"),
                ),
                false,
            )
        })?;

        // 远程执行（transport=http）由 ExecutorManager 按 endpoint 派发，不经过本地进程解释器；
        // 保留空 program/args 仅用于满足 ExecutionSpec 结构。
        let (program, args) = if resolved.transport == "http" {
            (PathBuf::new(), Vec::new())
        } else {
            match self
                .executors
                .interpreter_for(&executor_entry.meta.languages)
            {
                Some(interpreter) => {
                    let mut args = vec![interpreter_entry_path(&resolved.executor_entry)];
                    args.extend(resolved.args.clone());
                    (interpreter, args)
                }
                None => (resolved.executor_entry.clone(), resolved.args.clone()),
            }
        };
        let timeout = resolved
            .timeout_seconds
            .map(Duration::from_secs)
            .or(options.node_timeout);
        let official_gateway = crate::gateway_policy::official_executor_ref();
        let timeout = if self.registry.policy.is_enforced() && resolved.executor == official_gateway
        {
            Some(
                timeout
                    .unwrap_or(self.registry.policy.exec_timeout)
                    .min(self.registry.policy.exec_timeout),
            )
        } else {
            timeout
        };
        let deadline_epoch_ms = timeout.map(|duration| {
            (std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_millis() as u64)
                .unwrap_or(0))
                + duration.as_millis() as u64
        });
        // 独占模式下，宿主对官方 gateway-executor 注入固定网关地址与密钥；
        // 节点/配置里的同名字段在注册包内被覆盖，避免工作流携带或改写网关凭据。
        let (mut context_env, mut context_secrets) = (options.env.clone(), options.secrets.clone());
        if resolved.executor == official_gateway {
            if !self.registry.policy.is_enforced() {
                if let Some(key) = &node.gateway_key {
                    context_env
                        .get_or_insert_with(Default::default)
                        .insert("KEMO_RUN_GATEWAY_ORIGIN".into(), key.origin.clone());
                    context_secrets
                        .get_or_insert_with(Default::default)
                        .insert("KEMO_GATEWAY_API_KEY".into(), key.api_key.clone());
                }
            }
            if let Some(extra) = options.gateway_env.as_ref() {
                context_env
                    .get_or_insert_with(Default::default)
                    .extend(extra.clone());
            }
            if let Some(extra) = options.gateway_secrets.as_ref() {
                context_secrets
                    .get_or_insert_with(Default::default)
                    .extend(extra.clone());
            }
        }
        // 本机进程只收到已连线文件的独立副本。远程执行器不接收本机路径。
        let can_read = |id| {
            self.registry
                .require_permission(id, "workspace.read")
                .is_ok()
        };
        let mut staged = if resolved.transport == "process"
            && inputs
                .values()
                .flatten()
                .any(|v| v.data_type == kemo_contracts::data::DataType::File)
            && can_read(&executor_entry.package_id)
            && can_read(&node.module.reference.package)
        {
            self.cas.stage_inputs(&inputs, &temp_dir).map_err(|error| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::InternalError,
                        format!("文件输入准备失败：{error}"),
                    ),
                    false,
                )
            })?
        } else {
            Default::default()
        };
        let context = ExecutionContext {
            workspace_path: run_dir.to_string_lossy().to_string(),
            output_dir: node_output_dir.to_string_lossy().to_string(),
            temp_dir: temp_dir.to_string_lossy().to_string(),
            env: context_env,
            secrets: context_secrets,
            run_vars: None,
            assets: (!staged.assets.is_empty()).then(|| std::mem::take(&mut staged.assets)),
            limits: Some(self.executors.limits.clone()),
            deadline_epoch_ms,
        };

        let spec = ExecutionSpec {
            run_id: run_id.clone(),
            node_id: node_id.parse::<OpaqueId>().map_err(|_| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::ProtocolError,
                        format!("节点 ID 不合法：{node_id}"),
                    ),
                    false,
                )
            })?,
            execution_id: execution_id.clone(),
            attempt,
            executor: resolved.executor.clone(),
            expected_languages: executor_entry.meta.languages.clone(),
            program,
            binding_entry: resolved.binding_entry.clone(),
            args,
            working_dir: resolved.working_dir.clone(),
            inputs,
            outputs_contract: node.module.contract.outputs.clone(),
            config: node.definition.config.clone(),
            config_inputs,
            context,
            timeout,
            cancel: options.cancel.clone(),
            resident: resolved.resident,
            transport: resolved.transport.clone(),
            endpoint: resolved.endpoint.clone(),
            interactions: options.interactions.clone(),
        };

        let node_id_string = node_id.to_string();
        let execution_id_clone = execution_id.clone();
        let mut on_event = |event: ExecutorEvent| match event {
            ExecutorEvent::Log {
                level,
                message,
                data,
            } => {
                let level: LogLevel = level;
                emitter.emit(
                    EventType::NodeLog,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({
                        "level": level.as_str(),
                        "message": message,
                        "channel": "executor",
                        "data": data,
                    }),
                );
            }
            ExecutorEvent::Progress { percent, message } => {
                emitter.emit(
                    EventType::NodeProgress,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "percent": percent, "message": message }),
                );
            }
            ExecutorEvent::InteractionRequested {
                interaction_id,
                schema,
                timeout_seconds,
                default_decision,
            } => {
                emitter.emit(
                    EventType::NodeStateChanged,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "from": "running", "to": "waiting_interaction" }),
                );
                emitter.emit(
                    EventType::RunStateChanged,
                    None,
                    None,
                    json!({ "from": "running", "to": "waiting_interaction" }),
                );
                let mut payload = json!({
                    "interaction_id": interaction_id,
                    "schema": schema,
                });
                if let Some(timeout_seconds) = timeout_seconds {
                    payload["timeout_seconds"] = json!(timeout_seconds);
                }
                if let Some(default_decision) = default_decision {
                    payload["default_decision"] = default_decision;
                }
                emitter.emit(
                    EventType::NodeInteractionRequested,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    payload,
                );
            }
            ExecutorEvent::InteractionResolved {
                interaction_id,
                decision,
            } => {
                emitter.emit(
                    EventType::NodeInteractionResolved,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "interaction_id": interaction_id, "decision": decision }),
                );
                emitter.emit(
                    EventType::NodeStateChanged,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "from": "waiting_interaction", "to": "running" }),
                );
                emitter.emit(
                    EventType::RunStateChanged,
                    None,
                    None,
                    json!({ "from": "waiting_interaction", "to": "running" }),
                );
            }
        };

        // 模块级并发治理：同一模块引用（跨运行/跨分支）共享配额；许可随本函数结束归还。
        let _governor_permit = match self.governor.as_ref() {
            Some(governor) => governor.acquire(&node.module.reference).await,
            None => None,
        };

        match self.executors.execute(spec, &mut on_event).await {
            Ok(result) => {
                let mut node_outputs = result.outputs;
                let artifacts = self
                    .cas
                    .materialize_outputs(&node_output_dir, &mut node_outputs)
                    .map_err(|error| {
                        (
                            ExecutorFailure::new(
                                kemo_contracts::executor::ExecutorErrorCode::InternalError,
                                format!("产物入库失败：{error}"),
                            ),
                            false,
                        )
                    })?;
                for artifact in &artifacts {
                    emitter.emit(
                        EventType::NodeArtifact,
                        Some(node_id),
                        Some(execution_id),
                        artifact_payload(artifact),
                    );
                }
                // 成功执行后写入缓存；只缓存声明 cacheable 的模块。
                if let (Some(cache), Some(key)) = (self.cache.as_ref(), cache_key.as_ref()) {
                    if node.module.cacheable {
                        cache.put(
                            key,
                            &CachedNodeOutput {
                                outputs: node_outputs.clone(),
                                artifacts: artifacts.clone(),
                                control: result.control.clone(),
                            },
                        );
                    }
                }
                Ok((
                    node_outputs,
                    result.control,
                    node_started.elapsed().as_millis() as u64,
                ))
            }
            Err(failure) => {
                let cancelled =
                    failure.code == kemo_contracts::executor::ExecutorErrorCode::Cancelled;
                Err((failure, cancelled))
            }
        }
    }

    /// 子工作流节点：加载注册包内的工作流文档并顺序执行，完成外层端口与内层端口绑定。
    ///
    /// 约束（Phase 2）：内层仅支持纯数据工作流（不允许控制边/回环），版本按
    /// `implementation.version` 锁定，嵌套深度与节点规模受 `max_depth`/`max_nodes` 限制。
    #[allow(clippy::too_many_arguments)]
    async fn execute_subworkflow_node<S>(
        &self,
        run_id: &OpaqueId,
        node_id: &str,
        node: &ResolvedNode,
        execution_id: &OpaqueId,
        inputs: BTreeMap<String, Vec<DataValue>>,
        options: &RunOptions,
        emitter: Arc<SharedEmitter<'_, S>>,
        depth: u32,
    ) -> Result<
        (BTreeMap<String, Vec<DataValue>>, Option<ControlOutput>, u64),
        (ExecutorFailure, bool),
    >
    where
        S: FnMut(Envelope) + Send,
    {
        let started = Instant::now();
        let Some(implementation) = node.module.implementation.as_ref() else {
            return Err(subworkflow_failure(format!(
                "子工作流模块 {node_id} 缺少 implementation"
            )));
        };
        let Some(workflow_path) = implementation.workflow.as_deref() else {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 缺少 workflow 声明"
            )));
        };
        let Some(expected_version) = implementation.version.as_ref() else {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 缺少 version 声明"
            )));
        };
        let expected_version = expected_version.to_string();
        let max_depth = implementation.max_depth.unwrap_or(4).clamp(1, 8);
        if depth >= max_depth {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 嵌套深度超过上限 {max_depth}"
            )));
        }
        let relative = Path::new(workflow_path);
        if relative.is_absolute()
            || relative.components().any(|component| {
                matches!(
                    component,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 的 workflow 路径必须是包内相对路径：{workflow_path}"
            )));
        }
        let document_path = node.module.package_root.join(relative);
        let raw = std::fs::read_to_string(&document_path).map_err(|error| {
            subworkflow_failure(format!(
                "读取子工作流 {node_id} 文档失败（{}）：{error}",
                document_path.display()
            ))
        })?;
        let document: WorkflowDocument = serde_json::from_str(&raw).map_err(|error| {
            subworkflow_failure(format!("解析子工作流 {node_id} 文档失败：{error}"))
        })?;
        let declared_version = document
            .metadata
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);
        if declared_version.as_deref() != Some(expected_version.as_str()) {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 版本不匹配：注册声明 {expected_version}，文档声明 {declared_version:?}"
            )));
        }
        let max_nodes = implementation.max_nodes.unwrap_or(200);
        if (document.nodes.len() as u64) > max_nodes {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 节点数超过上限 {max_nodes}"
            )));
        }
        let bindings = document
            .metadata
            .get("subworkflow")
            .cloned()
            .unwrap_or(Value::Null);
        let input_bindings = bindings
            .get("inputs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let output_bindings = bindings
            .get("outputs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let resolved = resolve_with_options(
            document,
            &self.registry,
            ResolveOptions {
                allow_unbound_required_inputs: true,
            },
        )
        .map_err(|error| subworkflow_failure(format!("子工作流 {node_id} 解析失败：{error}")))?;
        if !resolved.control_incoming.is_empty() || !resolved.loop_edges.is_empty() {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 目前仅支持纯数据工作流（不允许控制边或回环）"
            )));
        }

        // 输入绑定：外层端口 → 内层节点端口；内层目标端口不得已有数据入边。
        let mut seeds: BTreeMap<String, BTreeMap<String, Vec<DataValue>>> = BTreeMap::new();
        for port in &node.module.contract.inputs {
            let Some(binding) = input_bindings.get(&port.id) else {
                if port.required {
                    return Err(subworkflow_failure(format!(
                        "子工作流 {node_id} 缺少输入端口 {} 的绑定",
                        port.id
                    )));
                }
                continue;
            };
            let (inner_node_id, inner_port_id) = parse_binding(binding).map_err(|message| {
                subworkflow_failure(format!(
                    "子工作流输入绑定 {}.{} 无效：{message}",
                    node_id, port.id
                ))
            })?;
            let Some(inner_node) = resolved.nodes.get(&inner_node_id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流输入绑定指向不存在的内层节点 {inner_node_id}"
                )));
            };
            if inner_node.module.contract.input(&inner_port_id).is_none() {
                return Err(subworkflow_failure(format!(
                    "子工作流输入绑定指向不存在的内层端口 {inner_node_id}.{inner_port_id}"
                )));
            }
            let has_incoming = resolved
                .incoming
                .get(&inner_node_id)
                .map(|edges| edges.iter().any(|edge| edge.target_port == inner_port_id))
                .unwrap_or(false);
            if has_incoming {
                return Err(subworkflow_failure(format!(
                    "子工作流输入绑定 {inner_node_id}.{inner_port_id} 在内层工作流中已有数据入边"
                )));
            }
            let values = inputs.get(&port.id).cloned().unwrap_or_default();
            seeds
                .entry(inner_node_id)
                .or_default()
                .entry(inner_port_id)
                .or_default()
                .extend(values);
        }

        // 输出绑定校验：每个外层输出端口必须有映射。
        for port in &node.module.contract.outputs {
            let Some(binding) = output_bindings.get(&port.id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流 {node_id} 缺少输出端口 {} 的绑定",
                    port.id
                )));
            };
            let (inner_node_id, inner_port_id) = parse_binding(binding).map_err(|message| {
                subworkflow_failure(format!(
                    "子工作流输出绑定 {}.{} 无效：{message}",
                    node_id, port.id
                ))
            })?;
            let Some(inner_node) = resolved.nodes.get(&inner_node_id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流输出绑定指向不存在的内层节点 {inner_node_id}"
                )));
            };
            if inner_node.module.contract.output(&inner_port_id).is_none() {
                return Err(subworkflow_failure(format!(
                    "子工作流输出绑定指向不存在的内层端口 {inner_node_id}.{inner_port_id}"
                )));
            }
        }

        let mut completed: BTreeMap<String, BTreeMap<String, Vec<DataValue>>> = BTreeMap::new();
        for inner_node_id in &resolved.order {
            if options.cancel.is_cancelled() {
                return Err((
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::Cancelled,
                        "运行已取消",
                    ),
                    true,
                ));
            }
            let Some(inner_node) = resolved.nodes.get(inner_node_id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流 {node_id} 拓扑中的节点 {inner_node_id} 不存在"
                )));
            };
            let mut inner_inputs = self.collect_inputs(inner_node_id, &resolved, &completed);
            if let Some(extra) = seeds.get(inner_node_id) {
                for (target_port, values) in extra {
                    inner_inputs
                        .entry(target_port.clone())
                        .or_default()
                        .extend(values.iter().cloned());
                }
            }
            let prefixed_node_id = format!("{node_id}.{inner_node_id}");
            let inner_execution_id: OpaqueId = format!("{execution_id}.{inner_node_id}")
                .parse()
                .map_err(|_| {
                    subworkflow_failure(format!("子工作流节点标识过长：{inner_node_id}"))
                })?;
            let config_inputs = self.collect_config_inputs(inner_node_id, &resolved);
            if matches!(
                inner_node
                    .module
                    .implementation
                    .as_ref()
                    .map(|implementation| implementation.kind.as_str()),
                Some("subworkflow")
            ) {
                return Err(subworkflow_failure(format!(
                    "子工作流 {node_id} 内暂不支持嵌套子工作流节点 {inner_node_id}"
                )));
            }
            let (inner_outputs, _control, _duration) = self
                .execute_leaf_node(
                    run_id,
                    &prefixed_node_id,
                    inner_node,
                    &inner_execution_id,
                    inner_inputs,
                    config_inputs,
                    options,
                    Arc::clone(&emitter),
                    0,
                )
                .await?;
            completed.insert(inner_node_id.clone(), inner_outputs);
        }

        let mut outputs: BTreeMap<String, Vec<DataValue>> = BTreeMap::new();
        for port in &node.module.contract.outputs {
            let Some(binding) = output_bindings.get(&port.id) else {
                continue;
            };
            let (inner_node_id, inner_port_id) = parse_binding(binding).map_err(|message| {
                subworkflow_failure(format!(
                    "子工作流输出绑定 {}.{} 无效：{message}",
                    node_id, port.id
                ))
            })?;
            let values = completed
                .get(&inner_node_id)
                .and_then(|ports| ports.get(&inner_port_id))
                .cloned()
                .unwrap_or_default();
            outputs.insert(port.id.clone(), values);
        }
        Ok((outputs, None, started.elapsed().as_millis() as u64))
    }
}

fn subworkflow_failure(message: String) -> (ExecutorFailure, bool) {
    (
        ExecutorFailure::new(
            kemo_contracts::executor::ExecutorErrorCode::ContractViolation,
            message,
        ),
        false,
    )
}

/// 解析子工作流绑定：`{ "node": "...", "port": "..." }`。
fn parse_binding(value: &Value) -> std::result::Result<(String, String), String> {
    let Some(node) = value.get("node").and_then(Value::as_str) else {
        return Err("缺少 node 字段".to_string());
    };
    let Some(port) = value.get("port").and_then(Value::as_str) else {
        return Err("缺少 port 字段".to_string());
    };
    if node.is_empty() || port.is_empty() {
        return Err("node/port 不能为空".to_string());
    }
    Ok((node.to_string(), port.to_string()))
}

/// 构造与 `Runtime Event Protocol` 对齐的 `node.artifact` 事件负载。
///
/// 载荷字段：`artifact_id`（必填）、`asset_id`、`port_id`、`mime_type`、`size_bytes`、`file_name`。
/// 大文件实体只以资产引用传递，前端通过 `/api/assets/{id}/content` 预览或下载。
fn artifact_payload(artifact: &MaterializedArtifact) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert("artifact_id".to_string(), json!(artifact.asset.path));
    payload.insert("asset_id".to_string(), json!(artifact.asset.path));
    payload.insert("port_id".to_string(), json!(artifact.port_id));
    if let Some(mime_type) = artifact.asset.mime_type.as_ref() {
        payload.insert("mime_type".to_string(), json!(mime_type));
    }
    if let Some(size_bytes) = artifact.asset.size_bytes {
        payload.insert("size_bytes".to_string(), json!(size_bytes));
    }
    if let Some(file_name) = artifact.file_name.as_ref() {
        payload.insert("file_name".to_string(), json!(file_name));
    }
    Value::Object(payload)
}

/// 确保目录存在（供服务层调用）。
pub fn ensure_dir(path: &Path) -> Result<(), RuntimeError> {
    std::fs::create_dir_all(path)
        .map_err(|error| RuntimeError::Engine(format!("创建目录 {} 失败：{error}", path.display())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::{ExtensionRoot, ExtensionSource};
    use crate::workflow::{resolve, WorkflowDocument};

    fn repo_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
    }

    #[test]
    fn interpreter_entry_path_removes_windows_device_prefix() {
        let input = if cfg!(windows) {
            r"\\?\D:\repo\runner.js"
        } else {
            "/repo/runner.js"
        };
        let expected = if cfg!(windows) {
            r"D:\repo\runner.js"
        } else {
            input
        };
        assert_eq!(interpreter_entry_path(Path::new(input)), expected);
    }

    fn fixture_engine() -> (Engine, PathBuf) {
        let roots = vec![ExtensionRoot {
            path: repo_root().join("extensions").join("builtin"),
            source: ExtensionSource::Builtin,
        }];
        let registry = Registry::load_roots(&roots);
        assert!(
            registry.modules().count() >= 4,
            "内置 text-tools 扩展应能加载"
        );
        let data = std::env::temp_dir().join(format!(
            "kemo-engine-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&data).expect("创建测试目录");
        let cas = Arc::new(ContentStore::new(data.join("cas")));
        (
            Engine::new(Arc::new(registry), cas, ExecutorManager::new()),
            data,
        )
    }

    fn two_constant_workflow() -> WorkflowDocument {
        let raw = r#"{
            "id": "wf_engine_parallel",
            "name": "并行引擎测试",
            "nodes": [
                {"id": "a", "type": "module", "label": "常量 A", "position": {"x": 0, "y": 0},
                 "config": {"value": "A"}, "module": "kemo.builtin.text-tools/constant"},
                {"id": "b", "type": "module", "label": "常量 B", "position": {"x": 0, "y": 120},
                 "config": {"value": "B"}, "module": "kemo.builtin.text-tools/constant"}
            ],
            "edges": []
        }"#;
        serde_json::from_str(raw).expect("工作流 JSON 必须合法")
    }

    fn collect_events(
        engine: &Engine,
        resolved: &crate::workflow::ResolvedWorkflow,
        options: RunOptions,
    ) -> Vec<(String, String)> {
        let run_id = "run_engine_test".parse::<OpaqueId>().expect("run id");
        let mut events: Vec<(String, String)> = Vec::new();
        let mut sink = |envelope: Envelope| {
            events.push((
                envelope.event_type.as_str().to_string(),
                envelope
                    .node_id
                    .as_ref()
                    .map(|node| node.as_str().to_string())
                    .unwrap_or_default(),
            ));
        };
        let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
        let report = runtime.block_on(async {
            let report = engine
                .run(run_id, resolved, options, &mut sink)
                .await
                .expect("run 必须成功");
            engine.executors.shutdown_resident().await;
            report
        });
        assert_eq!(report.state, "succeeded");
        assert_eq!(report.node_reports.len(), 2);
        drop(runtime);
        events
    }

    fn position(events: &[(String, String)], event_type: &str, node: &str) -> usize {
        events
            .iter()
            .position(|(kind, id)| kind == event_type && id == node)
            .unwrap_or_else(|| panic!("缺少事件 {event_type} / {node}：{events:?}"))
    }

    #[test]
    fn parallel_branches_start_before_first_finishes() {
        let (engine, data) = fixture_engine();
        let mut resolved = resolve(two_constant_workflow(), &engine.registry).expect("解析工作流");
        resolved.order = vec!["a".to_string(), "b".to_string()];
        let mut options = RunOptions::new(data.join("workspaces"));
        options.max_parallel = 4;
        let events = collect_events(&engine, &resolved, options);

        // 两个无依赖节点应在同一批并发启动：b 的 started 先于 a 的 succeeded。
        assert!(position(&events, "node.started", "a") < position(&events, "node.started", "b"));
        assert!(
            position(&events, "node.started", "b") < position(&events, "node.succeeded", "a"),
            "并发批次中 b 必须在 a 完成前启动：{events:?}"
        );
        assert!(
            position(&events, "node.succeeded", "a") < position(&events, "node.succeeded", "b")
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn max_parallel_one_restores_sequential_order() {
        let (engine, data) = fixture_engine();
        let mut resolved = resolve(two_constant_workflow(), &engine.registry).expect("解析工作流");
        resolved.order = vec!["a".to_string(), "b".to_string()];
        let mut options = RunOptions::new(data.join("workspaces"));
        options.max_parallel = 1;
        let events = collect_events(&engine, &resolved, options);

        assert!(
            position(&events, "node.succeeded", "a") < position(&events, "node.started", "b"),
            "max_parallel=1 时必须串行：{events:?}"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn resume_seed_skips_completed_nodes() {
        let (engine, data) = fixture_engine();
        let resolved = resolve(two_constant_workflow(), &engine.registry).expect("解析工作流");
        let mut options = RunOptions::new(data.join("workspaces"));
        let mut seed = ResumeSeed::default();
        seed.completed.insert("a".to_string(), BTreeMap::new());
        seed.completed.insert("b".to_string(), BTreeMap::new());
        options.resume = Some(seed);

        let run_id = "run_engine_resume".parse::<OpaqueId>().expect("run id");
        let mut events: Vec<String> = Vec::new();
        let mut sink = |envelope: Envelope| {
            events.push(envelope.event_type.as_str().to_string());
        };
        let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
        let report = runtime
            .block_on(engine.run(run_id, &resolved, options, &mut sink))
            .expect("恢复运行必须成功");

        assert_eq!(report.state, "succeeded");
        assert!(
            report.node_reports.is_empty(),
            "播种的节点不应重新执行：{:?}",
            report.node_reports
        );
        assert_eq!(report.outputs.len(), 2, "播种输出应保留在报告中");
        assert!(
            !events.iter().any(|event| event.starts_with("node.")),
            "播种节点不应再产生节点事件：{events:?}"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    fn upper_workflow(value: &str) -> WorkflowDocument {
        let raw = format!(
            r#"{{
            "id": "wf_engine_cache",
            "name": "缓存引擎测试",
            "nodes": [
                {{"id": "seed", "type": "module", "label": "常量", "position": {{"x": 0, "y": 0}},
                 "config": {{"value": "{value}"}}, "module": "kemo.builtin.text-tools/constant"}},
                {{"id": "up", "type": "module", "label": "大写", "position": {{"x": 0, "y": 120}},
                 "config": {{}}, "module": "kemo.builtin.text-tools/upper"}}
            ],
            "edges": [
                {{"id": "e1", "source_node": "seed", "source_port": "text",
                  "target_node": "up", "target_port": "text_in"}}
            ]
        }}"#
        );
        serde_json::from_str(&raw).expect("工作流 JSON 必须合法")
    }

    #[derive(Default)]
    struct MemoryCacheStore {
        values: std::sync::Mutex<BTreeMap<String, CachedNodeOutput>>,
    }

    impl NodeCacheStore for MemoryCacheStore {
        fn get(&self, key: &str) -> Option<CachedNodeOutput> {
            let values = self.values.lock().ok()?;
            values.get(key).cloned()
        }

        fn put(&self, key: &str, value: &CachedNodeOutput) {
            if let Ok(mut values) = self.values.lock() {
                values.insert(key.to_string(), value.clone());
            }
        }
    }

    #[test]
    fn cacheable_nodes_reuse_previous_outputs() {
        let cache = Arc::new(MemoryCacheStore::default());
        let (engine, data) = fixture_engine();
        let engine = engine.with_cache(cache.clone());

        let run = |engine: &Engine, value: &str, run_id: &str| -> Vec<(String, String)> {
            let resolved = resolve(upper_workflow(value), &engine.registry).expect("解析工作流");
            let mut options = RunOptions::new(data.join("workspaces"));
            options.max_parallel = 2;
            let mut events: Vec<(String, String)> = Vec::new();
            let mut sink = |envelope: Envelope| {
                events.push((
                    envelope.event_type.as_str().to_string(),
                    envelope
                        .node_id
                        .as_ref()
                        .map(|node| node.as_str().to_string())
                        .unwrap_or_default(),
                ));
            };
            let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
            let report = runtime.block_on(async {
                let report = engine
                    .run(run_id.parse().unwrap(), &resolved, options, &mut sink)
                    .await
                    .expect("run 必须成功");
                engine.executors.shutdown_resident().await;
                report
            });
            drop(runtime);
            assert_eq!(report.state, "succeeded");
            events
        };

        let first = run(&engine, "hello", "run_cache_1");
        assert!(
            !first.iter().any(|(kind, _)| kind == "node.cache_hit"),
            "首次运行不应有缓存命中：{first:?}"
        );

        let second = run(&engine, "hello", "run_cache_2");
        assert!(
            second
                .iter()
                .any(|(kind, node)| kind == "node.cache_hit" && node == "up"),
            "相同输入第二次运行应命中缓存：{second:?}"
        );

        let third = run(&engine, "other", "run_cache_3");
        assert!(
            !third.iter().any(|(kind, _)| kind == "node.cache_hit"),
            "输入变化后不应命中缓存：{third:?}"
        );

        let _ = std::fs::remove_dir_all(&data);
    }

    fn loop_workflow() -> WorkflowDocument {
        let raw = r#"{
            "id": "wf_engine_loop",
            "name": "有界回环测试",
            "nodes": [
                {"id": "seed", "type": "module", "label": "种子", "position": {"x": 0, "y": 0},
                 "config": {"value": "loop"}, "module": "kemo.builtin.text-tools/constant"},
                {"id": "upper", "type": "module", "label": "转大写", "position": {"x": 0, "y": 120},
                 "config": {}, "module": "kemo.builtin.text-tools/upper"},
                {"id": "gate", "type": "module", "label": "回环闸门", "position": {"x": 0, "y": 240},
                 "config": {"route": "retry"}, "module": "kemo.builtin.text-tools/loop_gate"}
            ],
            "edges": [
                {"id": "e1", "source": "seed", "source_port": "text", "target": "upper", "target_port": "text_in",
                 "kind": "data"},
                {"id": "e2", "source": "upper", "source_port": "text", "target": "gate", "target_port": "text_in",
                 "kind": "data"},
                {"id": "c1", "source": "gate", "source_port": "route", "target": "upper", "target_port": "control",
                 "kind": "control", "label": "retry", "loop": {"max_iterations": 2}}
            ]
        }"#;
        serde_json::from_str(raw).expect("工作流 JSON 必须合法")
    }

    #[test]
    fn loop_budget_exceeded_fails_run() {
        let (engine, data) = fixture_engine();
        let resolved = resolve(loop_workflow(), &engine.registry).expect("解析回环工作流");
        assert_eq!(resolved.loop_edges.len(), 1);
        let options = RunOptions::new(data.join("workspaces"));
        let run_id = "run_engine_loop".parse::<OpaqueId>().expect("run id");
        let mut events: Vec<(String, String, Option<u32>)> = Vec::new();
        let mut sink = |envelope: Envelope| {
            // 只关心事件类型与 attempt 值，attempt 从 node.started payload 取。
            let attempt = if envelope.event_type.as_str() == "node.started" {
                envelope
                    .payload
                    .get("attempt")
                    .and_then(Value::as_u64)
                    .map(|value| value as u32)
            } else {
                None
            };
            events.push((
                envelope.event_type.as_str().to_string(),
                envelope
                    .node_id
                    .as_ref()
                    .map(|node| node.as_str().to_string())
                    .unwrap_or_default(),
                attempt,
            ));
        };
        let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
        let report = runtime.block_on(async {
            let report = engine
                .run(run_id, &resolved, options, &mut sink)
                .await
                .expect("run 必须返回结果");
            engine.executors.shutdown_resident().await;
            report
        });

        assert_eq!(report.state, "failed");
        let error = report.error.expect("失败必须带错误");
        assert_eq!(error["code"], "LOOP_BUDGET_EXCEEDED", "{error}");
        let iterations = events
            .iter()
            .filter(|(kind, _, _)| kind == "loop.iteration")
            .count();
        assert_eq!(
            iterations, 2,
            "max_iterations=2 时应经历 2 次回环：{events:?}"
        );
        let attempts: Vec<Option<u32>> = events
            .iter()
            .filter(|(kind, node, _)| kind == "node.started" && node == "upper")
            .map(|(_, _, attempt)| *attempt)
            .collect();
        assert_eq!(
            attempts,
            vec![Some(1), Some(2), Some(3)],
            "每次重跑 attempt 递增：{events:?}"
        );
        assert!(
            events.iter().any(|(kind, _, _)| kind == "budget.exceeded"),
            "必须发出 budget.exceeded 事件：{events:?}"
        );
        assert!(
            events.iter().any(|(kind, _, _)| kind == "run.finished"),
            "必须发出 run.finished"
        );
        let _ = std::fs::remove_dir_all(&data);
    }

    fn run_capture(
        engine: &Engine,
        workflow: &crate::workflow::ResolvedWorkflow,
        options: RunOptions,
    ) -> (RunReport, Vec<(String, String, Value)>) {
        let run_id = "run_retry_test".parse::<OpaqueId>().expect("run id");
        let mut events: Vec<(String, String, Value)> = Vec::new();
        let mut sink = |envelope: Envelope| {
            events.push((
                envelope.event_type.as_str().to_string(),
                envelope
                    .node_id
                    .as_ref()
                    .map(|node| node.as_str().to_string())
                    .unwrap_or_default(),
                envelope.payload.clone(),
            ));
        };
        let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
        let report = runtime.block_on(async {
            let report = engine
                .run(run_id, workflow, options, &mut sink)
                .await
                .expect("run 必须返回报告");
            engine.executors.shutdown_resident().await;
            report
        });
        (report, events)
    }

    fn flaky_workflow(fail_times: u64) -> WorkflowDocument {
        let raw = format!(
            r#"{{
                "id": "wf_engine_retry",
                "name": "重试测试",
                "nodes": [
                    {{"id": "c", "type": "module", "label": "常量", "position": {{"x": 0, "y": 0}},
                     "config": {{"value": "hello"}},
                     "module": "kemo.builtin.text-tools/constant"}},
                    {{"id": "f", "type": "module", "label": "瞬时失败", "position": {{"x": 240, "y": 0}},
                     "config": {{"behavior": {{"fail_times": {fail_times}}}}},
                     "module": "kemo.builtin.text-tools/flaky"}}
                ],
                "edges": [
                    {{"id": "e1", "source_node": "c", "source_port": "text", "target_node": "f", "target_port": "text_in"}}
                ]
            }}"#
        );
        serde_json::from_str(&raw).expect("工作流 JSON 必须合法")
    }

    #[test]
    fn retryable_failure_retries_until_success() {
        let (engine, data) = fixture_engine();
        let doc = flaky_workflow(2);
        let workflow = resolve(doc, &engine.registry).expect("解析工作流");
        let mut options = RunOptions::new(data.join("workspace"));
        options.retry_backoff_base_ms = 1;
        options.retry_backoff_max_ms = 2;
        let (report, events) = run_capture(&engine, &workflow, options);
        assert_eq!(report.state, "succeeded", "重试耗尽前应成功：{events:?}");

        let retries: Vec<u64> = events
            .iter()
            .filter(|(kind, node, payload)| {
                kind == "node.state_changed"
                    && node == "f"
                    && payload.get("to").and_then(Value::as_str) == Some("retrying")
            })
            .map(|(_, _, payload)| payload.get("attempt").and_then(Value::as_u64).unwrap_or(0))
            .collect();
        assert_eq!(
            retries,
            vec![1, 2],
            "应发出两次 running→retrying：{events:?}"
        );

        let started: Vec<u64> = events
            .iter()
            .filter(|(kind, node, _)| kind == "node.started" && node == "f")
            .map(|(_, _, payload)| payload.get("attempt").and_then(Value::as_u64).unwrap_or(0))
            .collect();
        assert_eq!(started, vec![1, 2, 3], "每次重试 attempt 递增：{events:?}");
        assert!(events
            .iter()
            .any(|(kind, node, _)| kind == "node.succeeded" && node == "f"));
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn retry_budget_exhaustion_fails_run() {
        let (engine, data) = fixture_engine();
        let doc = flaky_workflow(5);
        let workflow = resolve(doc, &engine.registry).expect("解析工作流");
        let mut options = RunOptions::new(data.join("workspace"));
        options.retry_backoff_base_ms = 1;
        options.retry_backoff_max_ms = 2;
        let (report, events) = run_capture(&engine, &workflow, options);
        assert_eq!(report.state, "failed", "超过重试预算后应失败：{events:?}");
        let error = report.error.expect("失败必须有 error");
        assert!(
            error
                .get("message")
                .and_then(Value::as_str)
                .is_some_and(|message| message.contains("模拟瞬时失败")),
            "error 应包含执行器失败信息：{error:?}"
        );
        let retries = events
            .iter()
            .filter(|(kind, node, payload)| {
                kind == "node.state_changed"
                    && node == "f"
                    && payload.get("to").and_then(Value::as_str) == Some("retrying")
            })
            .count();
        assert_eq!(retries, 2, "max_retries=2 时只允许两次重试：{events:?}");
        let failed = events
            .iter()
            .filter(|(kind, node, _)| kind == "node.failed" && node == "f")
            .count();
        assert_eq!(failed, 1, "最终只应有一次 node.failed");
        let _ = std::fs::remove_dir_all(&data);
    }

    fn subworkflow_outer_workflow() -> WorkflowDocument {
        let raw = r#"{
            "id": "wf_engine_subworkflow",
            "name": "子工作流测试",
            "nodes": [
                {"id": "c", "type": "module", "label": "常量", "position": {"x": 0, "y": 0},
                 "config": {"value": "kemo"},
                 "module": "kemo.builtin.text-tools/constant"},
                {"id": "pipe", "type": "module", "label": "管线", "position": {"x": 240, "y": 0},
                 "config": {},
                 "module": "kemo.builtin.text-tools/text_pipeline"}
            ],
            "edges": [
                {"id": "e1", "source_node": "c", "source_port": "text", "target_node": "pipe", "target_port": "text_in"}
            ]
        }"#;
        serde_json::from_str(raw).expect("工作流 JSON 必须合法")
    }

    #[test]
    fn subworkflow_module_runs_nested_data_workflow() {
        let (engine, data) = fixture_engine();
        let doc = subworkflow_outer_workflow();
        let workflow = resolve(doc, &engine.registry).expect("解析工作流");
        let options = RunOptions::new(data.join("workspace"));
        let (report, events) = run_capture(&engine, &workflow, options);
        assert_eq!(report.state, "succeeded", "子工作流应成功：{events:?}");
        let values = report
            .outputs
            .get("pipe")
            .and_then(|ports| ports.get("text"))
            .expect("子工作流输出必须存在");
        let text = values
            .first()
            .and_then(|value| value.value.as_ref())
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert_eq!(text, "kemo", "upper→lower 的最终结果应为小写");
        // 外层只登记顶层节点；内层节点（日志/产物事件）使用 `pipe.` 前缀。
        assert!(
            report
                .node_reports
                .iter()
                .any(|item| item.node_id == "pipe" && item.state == "succeeded"),
            "顶层节点报告应包含 pipe：{:?}",
            report.node_reports
        );
        let _ = std::fs::remove_dir_all(&data);
    }
}
