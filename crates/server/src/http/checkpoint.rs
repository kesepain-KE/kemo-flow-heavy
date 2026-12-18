use super::*;
use std::collections::BTreeSet;

fn invalid() -> ApiError {
    ApiError::conflict(
        "checkpoint_invalid",
        "运行事件、操作身份或检查点不完整，请人工核对后新建运行",
    )
}

// 对父运行带来的控制状态做完整性校验，不能把字段缺失解释成空集合。
pub(super) fn inheritance_digest(payload: &Value) -> String {
    let values = [
        "parent_run_id",
        "operation_root",
        "resumed_nodes",
        "skipped_nodes",
        "loop_iterations",
        "attempts",
        "activated_controls",
    ]
    .map(|name| &payload[name]);
    ContentStore::digest(&serde_json::to_vec(&values).expect("继承记录必须可以序列化"))
}

// 先按历史原貌校验票据；回环重放后才能确定哪些批准和目标会被继承。
#[must_use = "重放控制流后必须检查最终继承的授权"]
pub(super) struct Authorizations(Vec<(String, Vec<String>)>);

impl Authorizations {
    pub(super) fn check(self, seed: &ResumeSeed) -> Result<(), ApiError> {
        for (gate, targets) in self.0 {
            if seed.completed.contains_key(&gate)
                && targets
                    .iter()
                    .any(|id| !seed.completed.contains_key(id) && !seed.skipped.contains(id))
            {
                return Err(ApiError::conflict(
                    "checkpoint_invalid",
                    "未完成的受保护操作不能继承旧授权，请重新审批",
                ));
            }
        }
        Ok(())
    }
}

// 手动、自动接续共用。父链必须能追溯至首次提交，不得将丢失的操作根替换成子运行 ID。
pub(super) fn audit(
    state: &AppState,
    graph: &ResolvedWorkflow,
    snapshot: &Value,
    id: &str,
    events: &[Envelope],
    records: &[NodeRunRecord],
    seed: &ResumeSeed,
) -> Result<Authorizations, ApiError> {
    let mut approvals = Authorizations(Vec::new());
    if events.iter().any(|e| {
        e.event_type == EventType::BudgetExceeded
            || e.payload["error"]["code"] == "LOOP_BUDGET_EXCEEDED"
    }) {
        return Err(ApiError::conflict(
            "loop_budget_exceeded",
            "回环预算已用尽，请调整工作流后重新运行",
        ));
    }
    let digest = ContentStore::digest(&serde_json::to_vec(snapshot).map_err(|_| invalid())?);
    let root = seed.root.as_deref().ok_or_else(invalid)?;
    let mut current = id.to_owned();
    let mut seen = BTreeSet::new();
    let mut pending: Vec<_> = records
        .iter()
        .filter(|r| matches!(r.state, NodeState::Succeeded | NodeState::Skipped))
        .collect();
    let mut prior;
    let mut history = events;
    loop {
        let first = history.first().ok_or_else(invalid)?;
        let created = &first.payload;
        let end = history.last().ok_or_else(invalid)?;
        if !seen.insert(current.clone())
            || first.event_type != EventType::RunCreated
            || end.event_type != EventType::RunFinished
            || history
                .iter()
                .enumerate()
                .any(|(i, e)| e.seq != i as u64 + 1 || e.run_id.as_str() != current)
        {
            return Err(invalid());
        }
        if created["checkpoint_version"] != 2 {
            return Err(ApiError::conflict(
                "legacy_checkpoint",
                "旧检查点没有原子交付证明，请核对后新建运行",
            ));
        }
        if created["operation_root"] != root
            || created["snapshot_digest"] != digest
            || created["restart"]["operation_identity"] != 1
        {
            return Err(invalid());
        }
        if created["trigger"] == "resume"
            && created["inheritance_digest"] != inheritance_digest(created)
        {
            return Err(invalid());
        }
        verify_batches(history)?;
        if current == id {
            for (key, state) in [
                ("resumed_nodes", NodeState::Succeeded),
                ("skipped_nodes", NodeState::Skipped),
            ] {
                if created["trigger"] == "resume"
                    && created[key].as_array().is_none_or(|ids| {
                        ids.iter().any(|v| {
                            !records.iter().any(|r| {
                                v == &r.node_id
                                    && (r.state == state
                                        || history.iter().any(|e| {
                                            e.execution_id.as_ref() == Some(&r.execution_id)
                                        }))
                            })
                        })
                    })
                {
                    return Err(invalid());
                }
            }
            if seed.attempts.values().any(|v| *v == u32::MAX) {
                return Err(invalid());
            }
            for event in history.iter().filter(|e| {
                matches!(
                    e.event_type,
                    EventType::NodeStarted | EventType::NodeSkipped
                )
            }) {
                if !records.iter().any(|r| {
                    event
                        .node_id
                        .as_ref()
                        .is_some_and(|n| n.as_str() == r.node_id)
                        && (event.payload["attempt"]
                            .as_u64()
                            .is_some_and(|a| a < u64::from(r.attempt))
                            || event.execution_id.as_ref() == Some(&r.execution_id))
                }) {
                    return Err(invalid());
                }
            }
        }
        let mut inherited = vec![];
        for record in pending {
            let own: Vec<_> = history
                .iter()
                .filter(|e| {
                    e.execution_id.as_ref() == Some(&record.execution_id)
                        && e.node_id
                            .as_ref()
                            .is_some_and(|n| n.as_str() == record.node_id)
                })
                .collect();
            if own.is_empty() {
                let key = if record.state == NodeState::Skipped {
                    "skipped_nodes"
                } else {
                    "resumed_nodes"
                };
                if !created[key]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|id| id == &record.node_id))
                {
                    return Err(invalid());
                }
                inherited.push(record);
            } else if let Some(targets) = verify_record(state, graph, record, seed, &own)? {
                approvals.0.push((record.node_id.clone(), targets));
            }
        }
        pending = inherited;
        let db = state.store.lock().map_err(|_| internal_lock_error())?;
        if db.unfinished_delivery(&current)? {
            return Err(ApiError::conflict(
                "delivery_incomplete",
                "外部操作已返回但本地交付未完成，请人工核对",
            ));
        }
        if end.payload["error"]["code"] == "runtime_error" {
            return Err(invalid());
        }
        let parent = db.recovery_parent(&current)?;
        match parent {
            None if current == root && pending.is_empty() && created["trigger"] != "resume" => {
                return Ok(approvals)
            }
            Some(parent)
                if created["trigger"] == "resume" && created["parent_run_id"] == parent =>
            {
                current = parent;
                prior = db.events_since(&current, 0)?;
                history = &prior;
            }
            _ => return Err(invalid()),
        }
    }
}

fn verify_record(
    state: &AppState,
    graph: &ResolvedWorkflow,
    record: &NodeRunRecord,
    seed: &ResumeSeed,
    own: &[&Envelope],
) -> Result<Option<Vec<String>>, ApiError> {
    let get = |kind| {
        own.iter()
            .copied()
            .find(|e| e.event_type == kind)
            .ok_or_else(invalid)
    };
    if record.state == NodeState::Skipped {
        return if get(EventType::NodeSkipped)?.payload["attempt"] == record.attempt {
            Ok(None)
        } else {
            Err(invalid())
        };
    }
    let start = get(EventType::NodeStarted)?;
    let end = get(EventType::NodeSucceeded)?;
    let outputs = seed.completed.get(&record.node_id).ok_or_else(invalid)?;
    let artifacts: Vec<_> = own
        .iter()
        .filter(|e| e.event_type == EventType::NodeArtifact)
        .collect();
    if start.seq >= end.seq
        || start.payload["attempt"] != record.attempt
        || end.payload["attempt"] != record.attempt
        || end.payload["output_digest"]
            != ContentStore::digest(&serde_json::to_vec(outputs).map_err(|_| invalid())?)
        || end.payload["control"] != get(EventType::ControlSignal).is_ok()
        || end.payload["artifact_count"] != artifacts.len()
    {
        return Err(invalid());
    }
    for (port, values) in outputs {
        for v in values
            .iter()
            .filter(|v| v.data_type.is_media() || v.data_type == DataType::AssetRef)
        {
            let id = v
                .value
                .as_ref()
                .and_then(|v| v["asset_id"].as_str())
                .ok_or_else(invalid)?;
            let asset = state
                .store
                .lock()
                .map_err(|_| internal_lock_error())?
                .asset_get(id)?
                .ok_or_else(invalid)?;
            if id != format!("sha256:{}", asset.sha256)
                || state.cas.verify_blob(&asset.sha256).ok() != Some(asset.size_bytes)
                || (v.data_type.is_media()
                    && !artifacts.iter().any(|e| {
                        e.payload["asset_id"] == id
                            && e.payload["port_id"] == *port
                            && e.seq < end.seq
                    }))
            {
                return Err(ApiError::conflict(
                    "checkpoint_missing_file",
                    "交付事件、资产登记与文件不一致",
                ));
            }
        }
    }
    let node = graph.node(&record.node_id).ok_or_else(invalid)?;
    if node.module.reference.to_string() == "kemo.builtin.text-tools/approve"
        && node.definition.config["mode"] != "opinion"
    {
        let req = get(EventType::NodeInteractionRequested)?;
        let res = get(EventType::NodeInteractionResolved)?;
        let mut scope = req.payload["scope"].clone();
        let binding = scope
            .as_object_mut()
            .and_then(|s| s.remove("binding"))
            .ok_or_else(invalid)?;
        if !(start.seq < req.seq && req.seq < res.seq && res.seq < end.seq)
            || scope["request_digest"]
                != ContentStore::digest(
                    &serde_json::to_vec(&req.payload["schema"]).map_err(|_| invalid())?,
                )
            || scope["interaction_id"] != req.payload["interaction_id"]
            || scope["interaction_id"] != res.payload["interaction_id"]
            || binding != ContentStore::digest(&serde_json::to_vec(&scope).map_err(|_| invalid())?)
            || res.payload["binding"] != binding
            || res.payload["decision"]["approved"] != true
            || scope["operation_id"] != start.payload["operation_id"]
            || scope["round"] != start.payload["round"]
            || scope["attempt"] != record.attempt
            || scope["mode"] != "authorize"
            || scope["workflow_digest"]
                != ContentStore::digest(
                    &serde_json::to_vec(&graph.document).map_err(|_| invalid())?,
                )
        {
            return Err(invalid());
        }
        let targets = scope["targets"]
            .as_array()
            .ok_or_else(invalid)?
            .iter()
            .map(|target| {
                target["node"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(invalid)
            })
            .collect::<Result<_, _>>()?;
        return Ok(Some(targets));
    }
    Ok(None)
}

// 结果事件必须连续出现；路线、交付、回环即使总序号没变也不能被替换。
fn verify_batches(history: &[Envelope]) -> Result<(), ApiError> {
    let mut pending = Vec::new();
    for event in history {
        match event.event_type {
            EventType::ControlSignal | EventType::LoopIteration | EventType::NodeArtifact
                if event
                    .execution_id
                    .as_ref()
                    .is_some_and(|id| !id.as_str().contains('.')) =>
            {
                pending.push(event)
            }
            EventType::NodeStateChanged if event.payload["to"] == "succeeded" => {}
            EventType::NodeSucceeded => {
                if pending
                    .iter()
                    .any(|v| v.execution_id != event.execution_id || v.node_id != event.node_id)
                {
                    return Err(invalid());
                }
                let payloads: Vec<_> = pending
                    .drain(..)
                    .map(|e| (&e.event_type, &e.payload))
                    .collect();
                if event.payload["commit_digest"]
                    != ContentStore::digest(&serde_json::to_vec(&payloads).map_err(|_| invalid())?)
                {
                    return Err(invalid());
                }
            }
            _ if !pending.is_empty() => return Err(invalid()),
            _ => {}
        }
    }
    if !pending.is_empty() {
        return Err(invalid());
    }
    Ok(())
}
