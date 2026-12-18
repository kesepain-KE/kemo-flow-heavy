use super::*;

pub(super) const QUEUE: usize = 32;
pub(super) fn permit(state: &AppState) -> Result<tokio::sync::OwnedSemaphorePermit, ApiError> {
    if state.maintenance.load(std::sync::atomic::Ordering::Acquire) {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "maintenance",
            "维护期间暂停新运行",
        ));
    }
    state.admitted.clone().try_acquire_owned().map_err(|_| {
        ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "queue_full",
            "运行队列已满，请稍后重试",
        )
    })
}

pub(super) fn key(headers: &HeaderMap) -> Result<Option<String>, ApiError> {
    let invalid =
        || ApiError::bad_request("Idempotency-Key 必须是单个 1 至 128 字符的可见 ASCII 串");
    let mut keys = headers.get_all("idempotency-key").iter();
    let Some(value) = keys.next() else {
        return Ok(None);
    };
    let bytes = value.as_bytes();
    if keys.next().is_some()
        || !(1..=128).contains(&bytes.len())
        || !bytes.iter().all(u8::is_ascii_graphic)
    {
        return Err(invalid());
    }
    Ok(Some(ContentStore::digest(bytes)))
}

pub(super) struct Submission(Option<(String, String)>);
impl Submission {
    pub fn new(
        key: Option<String>,
        doc: &WorkflowDocument,
        body: &Bytes,
    ) -> Result<Self, ApiError> {
        let Some(key) = key else {
            return Ok(Self(None));
        };
        let data: Value = if body.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(body).map_err(|_| ApiError::bad_request("提交参数不是 JSON"))?
        };
        let bytes = serde_json::to_vec(&(doc, data))
            .map_err(|_| ApiError::bad_request("请求无法序列化"))?;
        Ok(Self(Some((key, ContentStore::digest(&bytes)))))
    }
    pub fn lookup(&self, state: &AppState, id: &str) -> Result<Option<Json<Value>>, ApiError> {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        self.check(&store, id)
    }
    pub fn check(&self, store: &Store, id: &str) -> Result<Option<Json<Value>>, ApiError> {
        let Some((key, fingerprint)) = &self.0 else {
            return Ok(None);
        };
        let Some((saved, run)) = store.submission(key)? else {
            return Ok(None);
        };
        if &saved != fingerprint {
            return Err(ApiError::conflict(
                "idempotency_conflict",
                "提交键已绑定另一请求或工作流版本",
            ));
        }
        Ok(Some(Json(
            json!({"run_id":run,"workflow_id":id,"events_url":format!("/api/runs/{run}/events"),"status":"created","replayed":true}),
        )))
    }
    pub fn save(&self, store: &Store, id: &str) -> Result<(), RuntimeError> {
        if let Some((key, value)) = &self.0 {
            store.register_submission(key, value, id)?;
        }
        Ok(())
    }
}
pub(super) fn journal(store: Arc<Mutex<Store>>) -> kemo_runtime::engine::Journal {
    Arc::new(move |op| {
        store
            .lock()
            .map_err(|_| RuntimeError::Engine("操作账本锁失效".into()))?
            .record_operation(op)
    })
}
