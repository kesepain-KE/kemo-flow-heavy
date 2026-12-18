use super::*;

fn inspect(state: &AppState) -> Result<Value, ApiError> {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let writable = store.writable().is_ok();
    let unknown = store.unknown_count()?;
    let review = if unknown > 0 {
        store
            .operations(None)?
            .into_iter()
            .take(8)
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let deferred = store.recoveries(None)?.len();
    let paths_ok = state.paths.cas_dir().is_dir() && state.paths.workspaces_dir().is_dir();
    let active = state.capacity - state.run_permits.available_permits();
    let total = state.capacity + admission::QUEUE - state.admitted.available_permits();
    let maintenance = state.maintenance.load(std::sync::atomic::Ordering::Acquire);
    let ready = !maintenance
        && writable
        && paths_ok
        && !state.run_permits.is_closed()
        && total < state.capacity + admission::QUEUE;
    Ok(
        json!({"ready":ready,"maintenance":maintenance,"database_writable":writable,"directories_present":paths_ok,
 "active":active,"max_active":state.capacity,"queued":total.saturating_sub(active),"max_queued":admission::QUEUE,
 "waiting":state.interactions.pending_count(),"outcome_unknown":unknown,"deferred":deferred,"review":review,
 "asset_bytes":store.asset_total_size()?,"quota_bytes":state.asset_quota_bytes}),
    )
}
pub(super) async fn status(State(state): State<SharedState>) -> ApiResult {
    Ok(Json(inspect(&state)?))
}
pub(super) async fn ready(State(state): State<SharedState>) -> (StatusCode, Json<Value>) {
    let ok = inspect(&state).is_ok_and(|v| v["ready"] == true);
    (
        if ok {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(json!({"ready":ok})),
    )
}
pub(super) async fn operations(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    if store.run(&id)?.is_none() {
        return Err(ApiError::not_found("运行不存在"));
    }
    Ok(Json(json!({"operations":store.operations(Some(&id))?})))
}

#[derive(Deserialize)]
pub(super) struct Maintenance {
    enabled: bool,
}
pub(super) async fn maintenance(
    State(state): State<SharedState>,
    Json(body): Json<Maintenance>,
) -> ApiResult {
    // 同接单事务串行化，保证切换成功后不会再创建排队任务。
    let _store = state.store.lock().map_err(|_| internal_lock_error())?;
    state
        .maintenance
        .store(body.enabled, std::sync::atomic::Ordering::Release);
    Ok(Json(json!({"maintenance":body.enabled})))
}
