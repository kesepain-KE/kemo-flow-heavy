use super::*;

/// 产物事件、索引、分支选择、回环和成功输出是同一次 SQLite 提交。
pub(super) fn commit(
    store: &Store,
    cas: &ContentStore,
    events: &[Envelope],
    outputs: Option<&BTreeMap<String, Vec<DataValue>>>,
) -> Result<(), RuntimeError> {
    store.transaction(|| {
        for event in events {
            project(store, event)?;
        }
        if let Some(outputs) = outputs {
            let end = events.last().expect("节点提交");
            for (port, values) in outputs {
                for value in values
                    .iter()
                    .filter(|v| v.data_type.is_media() || v.data_type == DataType::AssetRef)
                {
                    let asset = value
                        .value
                        .as_ref()
                        .and_then(|v| v["asset_id"].as_str())
                        .ok_or_else(|| RuntimeError::Engine("缺少资产标识".into()))?;
                    let index = store
                        .asset_get(asset)?
                        .ok_or_else(|| RuntimeError::Engine("缺少资产索引".into()))?;
                    if asset != format!("sha256:{}", index.sha256)
                        || cas.verify_blob(&index.sha256)? != index.size_bytes
                        || (value.data_type.is_media()
                            && !events.iter().any(|e| {
                                e.event_type == EventType::NodeArtifact
                                    && e.payload["asset_id"] == asset
                                    && e.payload["port_id"] == *port
                            }))
                    {
                        return Err(RuntimeError::Engine("交付与资产索引不一致".into()));
                    }
                }
            }
            store.finish_execution(end, outputs)?;
        }
        Ok(())
    })
}

fn project(store: &Store, envelope: &Envelope) -> Result<(), RuntimeError> {
    let run_for_sink = envelope.run_id.clone();
    if !store.append_event(envelope)? {
        return Err(RuntimeError::Engine("运行事件序号冲突".into()));
    }
    if envelope.event_type == EventType::RunStateChanged {
        if let Some(next) = envelope.payload["to"]
            .as_str()
            .and_then(RunState::from_known)
        {
            if matches!(
                next,
                RunState::Running
                    | RunState::WaitingInteraction
                    | RunState::Paused
                    | RunState::Cancelling
            ) {
                store.set_run_state(&run_for_sink, next, None)?;
            }
        }
    }
    if envelope.event_type == EventType::RunFinished {
        if let Some(next) = envelope.payload["state"]
            .as_str()
            .and_then(RunState::from_known)
        {
            store.close_attempts(run_for_sink.as_str(), next == RunState::Cancelled)?;
            store.set_run_state(&run_for_sink, next, envelope.payload.get("error"))?;
        }
    }

    match envelope.event_type {
        EventType::NodeStarted | EventType::NodeSkipped => {
            let skip = envelope.event_type == EventType::NodeSkipped;
            if let Some(node) = &envelope.node_id {
                store.upsert_node_run(&NodeRunRecord {
                    run_id: run_for_sink.clone(),
                    node_id: node.to_string(),
                    execution_id: envelope
                        .execution_id
                        .clone()
                        .unwrap_or_else(|| envelope.event_id.clone()),
                    attempt: envelope.payload["attempt"].as_u64().unwrap_or(1) as u32,
                    state: if skip {
                        NodeState::Skipped
                    } else {
                        NodeState::Running
                    },
                    inputs: None,
                    outputs: None,
                    error: None,
                    started_at: Some(envelope.ts.clone()),
                    finished_at: skip.then(|| envelope.ts.clone()),
                })?;
            }
        }
        EventType::NodeFailed => store.update_execution(envelope, NodeState::Failed)?,
        EventType::NodeStateChanged => match envelope.payload["to"].as_str() {
            Some("waiting_interaction") => {
                store.update_execution(envelope, NodeState::WaitingInteraction)?
            }
            Some("running") => store.update_execution(envelope, NodeState::Running)?,
            Some("retrying") => store.update_execution(envelope, NodeState::Failed)?,
            Some("cancelled") => store.update_execution(envelope, NodeState::Cancelled)?,
            _ => {}
        },
        _ => {}
    }
    if envelope.event_type == EventType::NodeArtifact {
        if let Some(asset_id) = envelope.payload.get("asset_id").and_then(Value::as_str) {
            if let Some(sha) = digest_from_asset_id(asset_id) {
                let record = AssetRecord {
                    asset_id: format!("sha256:{sha}"),
                    sha256: sha,
                    mime_type: envelope
                        .payload
                        .get("mime_type")
                        .and_then(Value::as_str)
                        .unwrap_or("application/octet-stream")
                        .to_string(),
                    file_name: envelope
                        .payload
                        .get("file_name")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    size_bytes: envelope
                        .payload
                        .get("size_bytes")
                        .and_then(Value::as_u64)
                        .unwrap_or(0),
                    source: "artifact".to_string(),
                    created_at: envelope.ts.clone(),
                };
                store.asset_put(&record)?;
            }
        }
    }
    Ok(())
}

pub(super) fn fail(store: &Store, id: &OpaqueId, message: &str) -> Result<(), RuntimeError> {
    let seq = store.last_event(id.as_str())?.map_or(1, |(seq, _)| seq + 1);
    store.transaction(|| {
        project(
            store,
            &Envelope::new(
                id.clone(),
                seq,
                format!("evt_{seq}").parse().expect("事件 ID"),
                now_rfc3339(),
                EventType::RunFinished,
                json!({"state":"failed","error":{"code":"runtime_error","message":message}}),
            ),
        )
    })
}
