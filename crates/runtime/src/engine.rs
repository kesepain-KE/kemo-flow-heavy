//! 运行引擎：按拓扑顺序调度节点，驱动执行器，发出运行事件。
//!
//! Phase 1 在串行执行的基础上支持控制边门控：未被激活的分支节点会标记为 skipped，
//! 其下游 data 依赖也会级联跳过。事件通过闭包直接交给调用方（服务层负责持久化）。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use kemo_contracts::data::DataValue;
use kemo_contracts::events::{Envelope, EventType};
use kemo_contracts::executor::{EnvMap, ExecutionContext, LogLevel};
use kemo_contracts::ids::OpaqueId;

use crate::cache::{compute_key, CachedNodeOutput, NodeCacheStore};
use crate::cas::{ContentStore, MaterializedArtifact};
use crate::error::RuntimeError;
use crate::executor::{
    CancelFlag, ExecutionSpec, ExecutorEvent, ExecutorFailure, ExecutorManager, PendingInteractions,
};
use crate::interpreter_entry_path;
use crate::persistence::now_rfc3339;
use crate::registry::Registry;
use crate::scheduler::ModuleGovernor;
use crate::workflow::{
    resolve_with_options, ResolveOptions, ResolvedNode, ResolvedWorkflow, WorkflowDocument,
};

mod identity;
mod privacy;
pub use identity::{requires_journal, Journal, Operation};

mod authorization;
mod commit;
pub use commit::{reset_controls, EventWriter};
use commit::{Completion, SharedEmitter};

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
    pub writer: Option<EventWriter>,
    pub journal: Option<Journal>,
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
    pub root: Option<String>,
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
            writer: None,
            journal: None,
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
        let emitter = Arc::new(SharedEmitter::new(run_id.clone(), &options, sink));
        let mut node_reports: Vec<NodeReport> = Vec::new();
        let mut outputs: BTreeMap<String, BTreeMap<String, Vec<DataValue>>> = BTreeMap::new();
        let root = options
            .resume
            .as_ref()
            .and_then(|seed| seed.root.clone())
            .unwrap_or_else(|| run_id.to_string());

        // 每个节点的执行次数（含回环重跑），用于 node.started.attempt。
        let mut attempts: BTreeMap<String, u32> = BTreeMap::new();
        // 每条回环边已经发生的迭代次数（熔断预算按边独立计数）。
        let mut loop_iterations: BTreeMap<String, u32> = BTreeMap::new();
        // 控制门：已激活的 control 边 ID；skipped：被跳过的节点。
        let mut activated_controls: BTreeSet<String> = BTreeSet::new();
        let mut skipped: BTreeSet<String> = BTreeSet::new();
        // 并发上限：工作流声明优先于宿主默认值（KEMO_MAX_PARALLEL）。
        let max_parallel = workflow
            .max_parallel
            .unwrap_or(options.max_parallel)
            .min(options.max_parallel)
            .max(1);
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
                        let attempt = attempts.entry(node_id.clone()).or_default();
                        *attempt += 1;
                        emitter.emit(
                            EventType::NodeSkipped,
                            Some(node_id),
                            Some(&identity::execution()),
                            json!({ "reason": reason,"attempt":attempt }),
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
            let mut metas: Vec<(String, OpaqueId, Instant, u32, u32, String)> =
                Vec::with_capacity(batch.len());
            for node_id in &batch {
                let round = workflow
                    .loop_edges
                    .iter()
                    .filter(|edge| edge.source_node == *node_id || edge.scope.contains(node_id))
                    .fold(1u32, |n, edge| {
                        n.saturating_add(*loop_iterations.get(&edge.edge_id).unwrap_or(&0))
                    });
                let operation = identity::operation(&root, node_id, round);
                let execution_id = identity::execution();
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
                    json!({ "attempt": attempt, "operation_id": operation,"round":round }),
                );
                metas.push((
                    node_id.clone(),
                    execution_id,
                    Instant::now(),
                    round,
                    attempt,
                    operation,
                ));
            }

            let mut futures = Vec::with_capacity(metas.len());
            for (node_id, execution_id, _, round, attempt, operation) in &metas {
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
                    operation,
                    inputs,
                    config_inputs,
                    &options,
                    Arc::clone(&emitter),
                    *attempt,
                    workflow,
                    *round,
                    0,
                ));
            }

            let results = futures_util::future::join_all(futures).await;

            // 3) 按 batch 顺序处理结果，保证事件顺序稳定。
            //    可重试失败在本节点内按 max_retries 指数退避重试，不阻塞同批其他节点。
            for ((node_id, mut execution_id, node_started, round, attempt, operation), outcome) in
                metas.into_iter().zip(results)
            {
                let mut attempt = attempt;
                let first_attempt = attempt;
                let mut outcome = outcome;
                'outcome: loop {
                    match &outcome {
                        Ok(result) => {
                            let node_outputs = &result.value.outputs;
                            if let Some(control) = &result.value.control {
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
                                            EventType::NodeFailed,
                                            Some(&node_id),
                                            Some(&execution_id),
                                            json!({"error":error}),
                                        );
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
                                    emitter.complete(
                                        &node_id,
                                        &execution_id,
                                        attempt,
                                        result,
                                        Some(json!({
                                            "edge_id": loop_edge.edge_id,
                                            "iteration": iteration,
                                            "max_iterations": loop_edge.max_iterations,
                                            "scope": loop_edge.scope,
                                            "from_node_id": node_id,
                                            "to_node_id": loop_edge.target_node,
                                        })),
                                    )?;
                                    result.cache(self);
                                    // 重置作用域与源节点：下一批重新执行，形成受控的新一轮迭代。
                                    let reset_nodes = reset_controls(
                                        workflow,
                                        &loop_edge,
                                        &mut activated_controls,
                                    );
                                    for id in &reset_nodes {
                                        outputs.remove(id);
                                        skipped.remove(id);
                                    }
                                    node_reports
                                        .retain(|report| !reset_nodes.contains(&report.node_id));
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
                                emitter.complete(&node_id, &execution_id, attempt, result, None)?;
                                result.cache(self);
                            }
                            outputs.insert(node_id.clone(), node_outputs.clone());
                            node_reports.push(NodeReport {
                                node_id,
                                state: "succeeded".to_string(),
                                outputs: node_outputs.clone(),
                                error: None,
                                duration_ms: result.duration_ms,
                            });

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
                                if attempt - first_attempt < max_retries {
                                    let next_execution_id = identity::execution();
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
                                        tokio::select! {_=tokio::time::sleep(Duration::from_millis(delay_ms))=>{},_=options.cancel.cancelled()=>continue 'schedule,}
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
                                        json!({ "attempt": attempt, "operation_id": operation,"round":round }),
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
                                            &operation,
                                            inputs,
                                            config_inputs,
                                            &options,
                                            Arc::clone(&emitter),
                                            attempt,
                                            workflow,
                                            round,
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
        operation: &str,
        inputs: BTreeMap<String, Vec<DataValue>>,
        config_inputs: BTreeMap<String, Value>,
        options: &RunOptions,
        emitter: Arc<SharedEmitter<'_, S>>,
        attempt: u32,
        workflow: &ResolvedWorkflow,
        round: u32,
        depth: u32,
    ) -> Result<Completion, (ExecutorFailure, bool)>
    where
        S: FnMut(Envelope) + Send,
    {
        if options.cancel.is_cancelled() {
            return Err((
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::Cancelled,
                    "运行已取消",
                ),
                true,
            ));
        }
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
                operation,
                inputs,
                options,
                emitter.clone(),
                depth,
            )
            .await
        } else {
            self.execute_leaf_node(
                run_id,
                node_id,
                node,
                execution_id,
                operation,
                inputs,
                config_inputs,
                options,
                emitter.clone(),
                attempt,
                workflow,
                round,
            )
            .await
        };
        // 数据节点无需等待同批审批；控制节点先由调度器核准预算和轮次。
        if let Ok(result) = &outcome {
            if result.value.control.is_none() {
                emitter
                    .complete(node_id, execution_id, attempt, result, None)
                    .map_err(identity::failure)?;
                result.cache(self);
            }
        }
        outcome
    }
}
mod dispatch;
mod subgraph;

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
