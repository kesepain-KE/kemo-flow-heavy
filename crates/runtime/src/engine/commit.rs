use super::*;

type Outputs = BTreeMap<String, Vec<DataValue>>;
/// 同步写入单个事件或一次完整节点提交。输出只进入投影，不放进公开事件。
pub type EventWriter =
    Arc<dyn Fn(&[Envelope], Option<&Outputs>) -> Result<(), RuntimeError> + Send + Sync>;

pub(super) struct Completion {
    pub value: CachedNodeOutput,
    pub duration_ms: u64,
    pub cache_key: Option<String>,
}

impl Completion {
    pub fn cache(&self, engine: &Engine) {
        if let (Some(key), Some(cache)) = (&self.cache_key, &engine.cache) {
            cache.put(key, &self.value);
        }
    }
}

// seq 分配、写入和通知同一把锁；数据库拒绝后禁止后续通知和调度。
pub(super) struct SharedEmitter<'a, S> {
    run_id: OpaqueId,
    state: Mutex<(u64, &'a mut S)>,
    writer: Option<EventWriter>,
    cancel: CancelFlag,
}

impl<'a, S: FnMut(Envelope)> SharedEmitter<'a, S> {
    pub fn new(run_id: OpaqueId, options: &RunOptions, sink: &'a mut S) -> Self {
        Self {
            run_id,
            state: Mutex::new((options.start_seq, sink)),
            writer: options.writer.clone(),
            cancel: options.cancel.clone(),
        }
    }

    fn publish(
        &self,
        node: Option<&str>,
        execution: Option<&OpaqueId>,
        items: Vec<(EventType, Value)>,
        outputs: Option<&Outputs>,
    ) -> Result<(), RuntimeError> {
        let mut state = self.state.lock().expect("事件 sink 锁不能中毒");
        let events: Vec<_> = items
            .into_iter()
            .map(|(kind, payload)| {
                state.0 += 1;
                let seq = state.0;
                let mut e = Envelope::new(
                    self.run_id.clone(),
                    seq,
                    format!("evt_{seq}").parse().expect("事件 ID"),
                    now_rfc3339(),
                    kind,
                    payload,
                );
                e.node_id = node.and_then(|v| v.parse().ok());
                e.execution_id = execution.cloned();
                e
            })
            .collect();
        if let Some(write) = &self.writer {
            if let Err(error) = write(&events, outputs) {
                self.cancel.cancel();
                return Err(error);
            }
        }
        for event in events {
            (state.1)(event)
        }
        Ok(())
    }

    pub fn emit(
        &self,
        kind: EventType,
        node: Option<&str>,
        execution: Option<&OpaqueId>,
        payload: Value,
    ) {
        // 非结果事件的错误由持久运行门面保存，并同步取消（包括交互应答）。
        let _ = self.publish(node, execution, vec![(kind, payload)], None);
    }

    pub fn complete(
        &self,
        node: &str,
        execution: &OpaqueId,
        attempt: u32,
        result: &Completion,
        iteration: Option<Value>,
    ) -> Result<(), RuntimeError> {
        let mut batch: Vec<_> = result
            .value
            .artifacts
            .iter()
            .map(|a| (EventType::NodeArtifact, artifact_payload(a)))
            .collect();
        if let Some(control) = &result.value.control {
            let mut signal = json!({"signal":control.signal.as_str(),"from_node_id":node});
            if let Some(route) = control.payload.as_ref().and_then(|p| p["route"].as_str()) {
                signal["route"] = json!(route);
            }
            batch.push((EventType::ControlSignal, signal));
        }
        if let Some(payload) = iteration {
            batch.push((EventType::LoopIteration, payload));
        }
        let proof = ContentStore::digest(&serde_json::to_vec(&batch)?);
        batch.push((
            EventType::NodeStateChanged,
            json!({"from":"running","to":"succeeded"}),
        ));
        batch.push((
            EventType::NodeSucceeded,
            json!({"attempt":attempt,"duration_ms":result.duration_ms,
            "commit_digest":proof,"control":result.value.control.is_some(),"artifact_count":result.value.artifacts.len(),
            "output_digest": ContentStore::digest(&serde_json::to_vec(&result.value.outputs)?)}),
        ));
        self.publish(
            Some(node),
            Some(execution),
            batch,
            Some(&result.value.outputs),
        )
    }
}

pub fn reset_controls(
    workflow: &ResolvedWorkflow,
    edge: &crate::workflow::LoopEdge,
    active: &mut BTreeSet<String>,
) -> BTreeSet<String> {
    let reset: BTreeSet<_> = edge
        .scope
        .iter()
        .cloned()
        .chain(std::iter::once(edge.source_node.clone()))
        .collect();
    for source in &reset {
        for gate in workflow.control_outgoing.get(source).into_iter().flatten() {
            active.remove(&gate.edge_id);
        }
    }
    reset
}
