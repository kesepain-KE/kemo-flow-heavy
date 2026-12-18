use super::*;

pub(super) async fn status(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    Ok(Json(json!({"timer": store.timer_status(&id)?})))
}

pub(super) async fn watch(state: SharedState) {
    let mut clock = tokio::time::interval(std::time::Duration::from_secs(1));
    clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        clock.tick().await;
        if state.maintenance.load(std::sync::atomic::Ordering::Acquire) {
            continue;
        }
        let timers = {
            let Ok(store) = state.store.lock() else {
                return;
            };
            match store.due_timers(Utc::now().timestamp_millis()) {
                Ok(timers) => timers,
                Err(error) => {
                    tracing::error!(%error,"读取定时计划失败");
                    continue;
                }
            }
        };
        // 并行预检，不让一个网关的超时挡住其他工作流；执行仍走宿主原有并发配额。
        let mut jobs = tokio::task::JoinSet::new();
        for timer in timers {
            let state = state.clone();
            jobs.spawn(async move {
                if let Err(err) = launch_run(
                    state.clone(),
                    timer.id.clone(),
                    Bytes::new(),
                    Some(&timer),
                    None,
                )
                .await
                {
                    if matches!(err.code, "maintenance" | "queue_full") {
                        return Ok(());
                    }
                    tracing::warn!(workflow=%timer.id, code=err.code,"定时运行预检未通过");
                    let store = state.store.lock().map_err(|_| internal_lock_error())?;
                    if state.maintenance.load(std::sync::atomic::Ordering::Acquire) {
                        return Ok(());
                    }
                    store.advance_timer(
                        &timer,
                        None,
                        Some(&format!("启动失败：{}", err.message)),
                    )?;
                }
                Ok::<_, ApiError>(())
            });
        }
        while let Some(outcome) = jobs.join_next().await {
            if !matches!(outcome, Ok(Ok(()))) {
                tracing::error!(?outcome, "处理定时计划失败");
            }
        }
    }
}
