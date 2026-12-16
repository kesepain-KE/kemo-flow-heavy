use super::*;
use kemo_contracts::events::NodeState;
use kemo_runtime::discovery::ExtensionSource;

// 旧版运行没有节点级持久化保证，不能仅凭状态猜测是否执行过。
pub(super) fn restart_marker(graph: &ResolvedWorkflow, registry: &Registry, depth: u64) -> Value {
    let safe = graph.loop_edges.is_empty()
        && graph.control_outgoing.is_empty()
        && graph.nodes.values().all(|node| {
            node.gateway_key.is_none()
                && registry
                    .module(&node.module.reference)
                    .is_some_and(|entry| entry.source == ExtensionSource::Builtin)
        });
    json!({"version":1, "eligible":safe, "depth":depth})
}

pub(super) fn validate(
    graph: &ResolvedWorkflow,
    registry: &Registry,
    events: &[Envelope],
    records: &[NodeRunRecord],
    seed: &ResumeSeed,
    enforced: bool,
) -> Result<u64, ApiError> {
    let manual = |msg| ApiError::conflict("manual_recovery", msg);
    let marker = events
        .first()
        .filter(|e| e.event_type == EventType::RunCreated)
        .and_then(|e| e.payload.get("restart"))
        .ok_or_else(|| manual("旧运行缺少可靠的节点检查点"))?;
    if marker["version"] != 1
        || marker["eligible"] != true
        || restart_marker(graph, registry, 0)["eligible"] != true
    {
        return Err(manual("临时凭据、外部扩展或控制流需要人工核对"));
    }
    // 缺失的启动事件或继承记录可能掩盖一次已经发生的写入，不可将其当成未开始。
    if events
        .iter()
        .enumerate()
        .any(|(i, e)| e.seq != i as u64 + 1 || e.run_id != events[0].run_id)
        || events[0].payload["resumed_nodes"]
            .as_array()
            .is_some_and(|ids| {
                ids.iter().any(|id| {
                    !id.as_str()
                        .is_some_and(|id| seed.completed.contains_key(id))
                })
            })
    {
        return Err(manual("运行事件或继承的检查点不完整，请人工核对"));
    }
    let started: std::collections::BTreeSet<_> = events
        .iter()
        .filter(|event| event.event_type == EventType::NodeStarted)
        .filter_map(|e| e.node_id.as_ref().map(OpaqueId::as_str))
        .collect();
    if records.iter().any(|r| {
        !matches!(r.state, NodeState::Succeeded | NodeState::Skipped)
            && (r.state != NodeState::Interrupted || !started.contains(r.node_id.as_str()))
    }) {
        return Err(manual("节点状态与启动记录不一致，请人工核对"));
    }
    let depth = marker["depth"].as_u64().unwrap_or(u64::MAX);
    if depth >= 3 {
        return Err(manual("已连续自动恢复三次，请先排查宿主"));
    }
    if !enforced
        && graph
            .nodes
            .values()
            .any(|n| n.module.reference.package.as_str() == GATEWAY_PACKAGE)
    {
        return Err(manual("请重新确认开发网关和临时凭据"));
    }
    for event in events {
        if event.event_type == EventType::NodeFailed
            || (event.event_type == EventType::NodeStateChanged && event.payload["to"] == "failed")
        {
            return Err(manual("中断前节点已失败，请检查日志"));
        }
        if event.event_type != EventType::NodeStarted {
            continue;
        }
        let id = event
            .node_id
            .as_ref()
            .map(OpaqueId::as_str)
            .unwrap_or_default();
        if seed.completed.contains_key(id) {
            continue;
        }
        // 仅允许无外部副作用的内置节点重放。工具、推理和写入是否已完成无法从崩溃现场推断。
        let reference = graph.node(id).map(|n| n.module.reference.to_string());
        if !matches!(
            reference.as_deref(),
            Some(
                "kemo.builtin.text-tools/constant"
                    | "kemo.builtin.text-tools/slow"
                    | "kemo.builtin.text-tools/approve"
            )
        ) {
            return Err(ApiError::conflict(
                "manual_recovery",
                format!("节点 {id} 已启动但结果未确认，请核对外部副作用"),
            ));
        }
    }
    Ok(depth + 1)
}

pub(super) async fn startup(state: &SharedState) -> Result<(), RuntimeError> {
    let lock = || {
        state
            .store
            .lock()
            .map_err(|_| RuntimeError::Engine("运行库锁失效".into()))
    };
    let pending = lock()?.reconcile_runs()?;
    for id in pending {
        let reason = if !state.auto_resume {
            "已关闭自动恢复".to_owned()
        } else {
            match resume_checkpoint(state.clone(), id.clone(), Bytes::new(), true).await {
                Ok(_) => {
                    tracing::info!("已从检查点接续 {id}");
                    continue;
                }
                Err(error) if error.code == "manual_recovery" => error.message,
                Err(error) => format!(
                    "恢复校验未通过（{}），请检查网关、注册包和检查点",
                    error.code
                ),
            }
        };
        tracing::warn!("运行 {id} 等待人工确认：{reason}");
        lock()?.defer_recovery(&id, &reason)?;
    }
    Ok(())
}

pub(super) fn writer(
    store: Arc<Mutex<Store>>,
    run_id: OpaqueId,
) -> kemo_runtime::engine::CheckpointWriter {
    Arc::new(move |node, execution, outputs| {
        store
            .lock()
            .map_err(|_| RuntimeError::Engine("检查点存储锁失效".into()))?
            .upsert_node_run(&NodeRunRecord {
                run_id: run_id.clone(),
                node_id: node.to_string(),
                execution_id: execution.clone(),
                attempt: 1,
                state: NodeState::Succeeded,
                inputs: None,
                outputs: Some(serde_json::to_value(outputs)?),
                error: None,
                started_at: None,
                finished_at: Some(now_rfc3339()),
            })
    })
}
