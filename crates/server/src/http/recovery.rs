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
    json!({"version":1,"operation_identity":1,"eligible":safe,"depth":depth})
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
                Err(error)
                    if matches!(
                        error.code,
                        "manual_recovery"
                            | "outcome_unknown"
                            | "legacy_checkpoint"
                            | "checkpoint_invalid"
                            | "delivery_incomplete"
                    ) =>
                {
                    error.message
                }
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

pub(super) async fn resume_checkpoint(
    state: SharedState,
    id: String,
    body: Bytes,
    automatic: bool,
) -> ApiResult {
    // 1) 读取父 run、快照、节点记录与事件历史。
    let (parent_run_id, document, snapshot, records, events) = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        let run = store
            .run(&id)?
            .ok_or_else(|| ApiError::not_found(format!("未找到运行：{id}")))?;
        let terminal = matches!(
            run.state,
            RunState::Succeeded | RunState::Failed | RunState::Cancelled | RunState::Interrupted
        );
        if !terminal {
            return Err(ApiError::conflict(
                "run_not_finished",
                "只有已经结束的运行才能从检查点恢复",
            ));
        }
        if store.unresolved(&id)? {
            return Err(ApiError::conflict(
                "outcome_unknown",
                "外部操作结果未知，请先核对网关用量与交付记录，不允许从此检查点重放",
            ));
        }
        let snapshot = run.snapshot.clone().ok_or_else(|| {
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "snapshot_missing",
                "该运行没有工作流快照，无法从检查点恢复",
            )
        })?;
        let document: WorkflowDocument =
            serde_json::from_value(snapshot.clone()).map_err(|_| {
                ApiError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "snapshot_invalid",
                    "运行快照无法解析为工作流",
                )
            })?;
        let records = store.node_runs(&run.run_id)?;
        let events = store.events_since(run.run_id.as_str(), 0)?;
        if automatic && store.workflow(&run.workflow_id)?.is_none() {
            return Err(ApiError::conflict(
                "manual_recovery",
                "工作流已删除或在回收站中",
            ));
        }
        let recovery = store.recoveries(Some(&id))?.pop();
        if recovery.as_ref().is_some_and(|r| r.child_id.is_some()) {
            return Err(ApiError::conflict(
                "already_resumed",
                "中断任务已恢复，请查看后续运行",
            ));
        }
        (run.run_id, document, snapshot, records, events)
    };

    // 2) 解析快照并重建恢复种子。
    let declared_models = gateway_policy_scan_document(&state.gateway_policy, &document)?;
    let registry = state
        .registry
        .read()
        .map_err(|_| internal_lock_error())?
        .clone();
    let mut resolved = match resolve(document.clone(), &registry) {
        Ok(resolved) => resolved,
        Err(RuntimeError::InvalidWorkflow(message)) => {
            return Err(ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "graph_invalid",
                "工作流图校验失败",
            )
            .with_details(json!({ "problems": message.split('\n').collect::<Vec<_>>() })));
        }
        Err(other) => return Err(other.into()),
    };

    bind_run_keys(&mut resolved, &state.gateway_policy, &body)?;
    let root = events
        .first()
        .and_then(|e| e.payload["operation_root"].as_str())
        .unwrap_or_default()
        .to_string();
    let mut seed = ResumeSeed {
        root: Some(root.clone()),
        ..Default::default()
    };
    if let Some(first) = events.first() {
        macro_rules! inherit { ($field:ident)=>{ if let Some(v)=first.payload.get(stringify!($field)){
             seed.$field=serde_json::from_value(v.clone()).map_err(|_|ApiError::conflict("checkpoint_invalid","继承状态损坏"))?;
        }}}
        inherit!(attempts);
        inherit!(loop_iterations);
        inherit!(activated_controls);
    }
    let mut inherited: Vec<NodeRunRecord> = Vec::new();
    for record in &records {
        match record.state {
            NodeState::Succeeded => {
                let invalid = || {
                    ApiError::conflict(
                        "checkpoint_invalid",
                        format!("节点 {} 的已完成输出无法读取", record.node_id),
                    )
                };
                let values: BTreeMap<String, Vec<DataValue>> =
                    serde_json::from_value(record.outputs.clone().ok_or_else(invalid)?)
                        .map_err(|_| invalid())?;
                let node = resolved.node(&record.node_id).ok_or_else(invalid)?;
                if let Some(port) = kemo_runtime::executor::missing_required_file(
                    &node.module.contract.outputs,
                    &values,
                ) {
                    return Err(ApiError::conflict(
                        "checkpoint_missing_file",
                        format!(
                            "检查点中节点 {} 缺少文件输出 {}，请重新运行工作流",
                            record.node_id, port.id
                        ),
                    ));
                }
                seed.completed.insert(record.node_id.clone(), values);
                inherited.push(record.clone());
            }
            NodeState::Skipped => {
                seed.skipped.insert(record.node_id.clone());
                inherited.push(record.clone());
            }
            _ => {}
        }
        let attempt = seed.attempts.entry(record.node_id.clone()).or_insert(0);
        *attempt = (*attempt).max(record.attempt);
    }
    let approvals = checkpoint::audit(&state, &resolved, &snapshot, &id, &events, &records, &seed)?;
    for event in &events {
        match event.event_type {
            EventType::NodeStarted => {
                if let (Some(node), Some(attempt)) =
                    (&event.node_id, event.payload["attempt"].as_u64())
                {
                    let attempt = u32::try_from(attempt)
                        .ok()
                        .filter(|n| *n < u32::MAX)
                        .ok_or_else(|| {
                            ApiError::conflict("checkpoint_invalid", "节点执行次数不合法")
                        })?;
                    let counter = seed.attempts.entry(node.to_string()).or_default();
                    *counter = (*counter).max(attempt);
                }
            }
            EventType::ControlSignal => {
                let Some(signal) = event.payload.get("signal").and_then(Value::as_str) else {
                    continue;
                };
                let Some(from) = event.payload.get("from_node_id").and_then(Value::as_str) else {
                    continue;
                };
                let route = event.payload.get("route").and_then(Value::as_str);
                if resolved
                    .loop_edges
                    .iter()
                    .any(|edge| edge.source_node == from && edge.matches(signal, route))
                {
                    if !events.iter().any(|next| {
                        next.seq == event.seq + 1
                            && next.execution_id == event.execution_id
                            && next.event_type == EventType::LoopIteration
                    }) {
                        return Err(ApiError::conflict("checkpoint_invalid", "丢失回环决定"));
                    }
                    continue;
                }
                if let Some(gates) = resolved.control_outgoing.get(from) {
                    for gate in gates {
                        let matched = gate.signal == signal
                            && (gate.key.is_none() || gate.key.as_deref() == route);
                        if matched {
                            seed.activated_controls.insert(gate.edge_id.clone());
                        }
                    }
                }
            }
            EventType::LoopIteration => {
                let edge = resolved
                    .loop_edges
                    .iter()
                    .find(|edge| {
                        event.payload["edge_id"] == edge.edge_id
                            && event.payload["from_node_id"] == edge.source_node
                    })
                    .ok_or_else(|| ApiError::conflict("checkpoint_invalid", "回环边不完整"))?;
                let reset = kemo_runtime::engine::reset_controls(
                    &resolved,
                    edge,
                    &mut seed.activated_controls,
                );
                for target in &reset {
                    if !records.iter().any(|r| {
                        &r.node_id == target
                            && matches!(r.state, NodeState::Succeeded | NodeState::Skipped)
                            && events.iter().any(|later| {
                                later.seq > event.seq
                                    && matches!(
                                        later.event_type,
                                        EventType::NodeStarted | EventType::NodeSkipped
                                    )
                                    && later.execution_id.as_ref() == Some(&r.execution_id)
                            })
                    }) {
                        seed.completed.remove(target);
                        seed.skipped.remove(target);
                        inherited.retain(|r| &r.node_id != target);
                    }
                }
                let counter = seed
                    .loop_iterations
                    .entry(edge.edge_id.clone())
                    .or_default();
                if *counter >= edge.max_iterations || event.payload["iteration"] != *counter + 1 {
                    return Err(ApiError::conflict(
                        "checkpoint_invalid",
                        "回环轮次或预算不一致",
                    ));
                }
                *counter += 1;
            }
            _ => {}
        }
    }

    approvals.check(&seed)?;
    let depth = if automatic {
        recovery::validate(
            &resolved,
            &registry,
            &events,
            &records,
            &seed,
            state.gateway_policy.is_enforced(),
        )?
    } else {
        0
    };
    enforce_gateway_models(&state.gateway_catalog, &declared_models).await?;
    // 3) 创建新的 run，写入 run.created 事件并复制继承节点的记录。
    let run_id: OpaqueId = format!("run_{}", uuid::Uuid::new_v4().simple())
        .parse()
        .map_err(|_| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "run id 生成失败",
            )
        })?;
    let resumed_nodes: Vec<String> = seed.completed.keys().cloned().collect();
    let skipped_nodes: Vec<String> = seed.skipped.iter().cloned().collect();
    let permit;
    {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        permit = admission::permit(&state)?;
        if store
            .recoveries(Some(&id))?
            .iter()
            .any(|r| r.child_id.is_some())
        {
            return Err(ApiError::conflict(
                "already_resumed",
                "中断任务已恢复，请查看后续运行",
            ));
        }
        store.transaction(|| {
            store.create_run(&run_id, &document, RunState::Created, Some(&snapshot))?;
            let mut created = Envelope::new(
                run_id.clone(),
                1,
                format!("evt_{}", uuid::Uuid::new_v4().simple())
                    .parse::<OpaqueId>()
                    .expect("event id 必须合法"),
                now_rfc3339(),
                EventType::RunCreated,
                json!({
                    "workflow_id": document.id,
                    "revision": document.revision,
                    "trigger": "resume",
                    "automatic":automatic,
                    "restart": recovery::restart_marker(&resolved,&registry,depth),
                    "checkpoint_version":2,"snapshot_digest":ContentStore::digest(&serde_json::to_vec(&snapshot).map_err(RuntimeError::from)?),
                    "parent_run_id": parent_run_id, "operation_root":root,
                    "resumed_nodes": resumed_nodes,
                    "skipped_nodes": skipped_nodes,"loop_iterations":seed.loop_iterations,"attempts":seed.attempts,"activated_controls":seed.activated_controls,
                }),
            );
            created.payload["inheritance_digest"]=json!(checkpoint::inheritance_digest(&created.payload));
            if !store.append_event(&created)?{return Err(RuntimeError::Engine("恢复起始事件冲突".into()))}
            for record in &inherited {
                let mut copy = record.clone();
                copy.run_id = run_id.clone();
                store.upsert_node_run(&copy)?;
            }
            store.link_recovery(&id, run_id.as_str())?;
            Ok(())
        })?;
    }

    let cancel = CancelFlag::new();
    if let Ok(mut running) = state.running.lock() {
        running.insert(run_id.as_str().to_string(), cancel.clone());
    }
    spawn_run(
        state.clone(),
        run_id.clone(),
        resolved,
        registry,
        permit,
        cancel,
        Some(seed),
    );

    Ok(Json(json!({
        "run_id": run_id,
        "parent_run_id": parent_run_id,
        "workflow_id": document.id,
        "events_url": format!("/api/runs/{run_id}/events"),
        "status": "created",
        "trigger": "resume",
    })))
}
