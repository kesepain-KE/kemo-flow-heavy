use super::*;
#[derive(Debug, Clone, Default)]
pub struct PendingInteractions {
    inner: Arc<Mutex<HashMap<String, Ticket>>>,
}
#[derive(Debug)]
struct Ticket {
    run: String,
    cancel: CancelFlag,
    sender: oneshot::Sender<Value>,
}
pub(super) struct Pending {
    owner: PendingInteractions,
    pub id: String,
    pub receiver: oneshot::Receiver<Value>,
}
impl Drop for Pending {
    fn drop(&mut self) {
        if let Ok(mut map) = self.owner.inner.lock() {
            map.remove(&self.id);
        }
    }
}
impl PendingInteractions {
    pub fn new() -> Self {
        Self::default()
    }
    // 每次等待签发宿主票据，避免执行器复用本地 ID 时误消费旧回复。
    pub(super) fn register(&self, run: &str, cancel: &CancelFlag) -> Option<Pending> {
        let (sender, receiver) = oneshot::channel();
        let id = format!("int_{}", uuid::Uuid::new_v4().simple());
        self.inner.lock().ok()?.insert(
            id.clone(),
            Ticket {
                run: run.to_owned(),
                cancel: cancel.clone(),
                sender,
            },
        );
        Some(Pending {
            owner: self.clone(),
            id,
            receiver,
        })
    }
    pub fn respond(&self, run: &str, id: &str, decision: Value) -> bool {
        let Ok(mut map) = self.inner.lock() else {
            return false;
        };
        if !map
            .get(id)
            .is_some_and(|t| t.run == run && !t.cancel.is_cancelled())
        {
            return false;
        }
        map.remove(id)
            .is_some_and(|t| t.sender.send(decision).is_ok())
    }
    pub fn pending_count(&self) -> usize {
        self.inner.lock().map_or(0, |m| m.len())
    }
    pub fn owns(&self, run: &str, id: &str) -> bool {
        self.inner.lock().is_ok_and(|map| {
            map.get(id)
                .is_some_and(|ticket| ticket.run == run && !ticket.cancel.is_cancelled())
        })
    }
    pub fn waiting(&self, run: &str) -> bool {
        self.inner
            .lock()
            .is_ok_and(|m| m.values().any(|t| t.run == run))
    }
}

/// 即使执行器只读 approved，也不能让互相矛盾的表单字段放行。
pub(super) fn normalize(schema: &Value, mut decision: Value) -> Value {
    if decision["approved"] == true {
        for field in schema["fields"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|f| f["type"] == "approve_reject")
        {
            let Some(id) = field["id"].as_str() else {
                continue;
            };
            if decision.get(id).is_some_and(|v| v != true)
                || decision["values"].get(id).is_some_and(|v| v != true)
                || decision["values"]
                    .get("approved")
                    .is_some_and(|v| v != true)
                || decision
                    .get("value")
                    .is_some_and(|v| !matches!(v.as_str(), Some("approve" | "approved" | "yes")))
            {
                decision["approved"] = Value::Bool(false);
            }
        }
    }
    decision
}

#[test]
fn conflicting_native_grant_is_not_forwarded() {
    use serde_json::json;
    let schema = json!({"fields":[{"id":"native","type":"approve_reject"}]});
    let decision = normalize(&schema, json!({"approved":true,"values":{"native":false}}));
    assert_eq!(decision["approved"], false);
}
