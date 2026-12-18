use super::*;
pub(super) fn spawn_run(
    state: SharedState,
    run_id: OpaqueId,
    resolved: ResolvedWorkflow,
    registry: RegistryState,
    permit: tokio::sync::OwnedSemaphorePermit,
    cancel: CancelFlag,
    resume: Option<ResumeSeed>,
) {
    tokio::spawn(async move {
        let _admission = permit;
        // 全局运行队列：超出 KEMO_MAX_CONCURRENT_RUNS 的运行保持 created 状态等待推进。
        let _run_permit = tokio::select! {
            p=state.run_permits.clone().acquire_owned()=>p.ok(),
            _=cancel.cancelled()=>None,
        };
        let governor = Some(registry.governor.clone());
        let _usage = registry.usage;
        let engine = Engine::new(registry.registry, state.cas.clone(), registry.executors)
            .with_cache(Arc::new(DbNodeCache {
                store: state.store.clone(),
            }))
            .with_governor(governor);
        let mut options = RunOptions::for_host(
            state.paths.workspaces_dir(),
            state.max_parallel,
            state.executors.default_timeout,
            &state.gateway_policy,
            state.gateway_api_key.as_deref(),
        );
        options.cancel = cancel.clone();
        options.start_seq = 1;
        options.interactions = state.interactions.clone();
        options.resume = resume;
        if let Err(error) = run_persisted(
            &engine,
            state.store.clone(),
            run_id.clone(),
            &resolved,
            options,
            |_| {},
        )
        .await
        {
            tracing::error!(%run_id,%error,"持久运行中断");
        }
        if let Ok(mut running) = state.running.lock() {
            running.remove(run_id.as_str());
        }
    });
}

// HTTP 和离线 run 共用同一写入策略，只有已提交的事件才允许传给观察者。
pub async fn run_persisted(
    engine: &Engine,
    store: Arc<Mutex<Store>>,
    run_id: OpaqueId,
    workflow: &ResolvedWorkflow,
    mut options: RunOptions,
    mut observe: impl FnMut(&Envelope) + Send,
) -> Result<kemo_runtime::engine::RunReport, RuntimeError> {
    let lock = || {
        store
            .lock()
            .map_err(|_| RuntimeError::Engine("运行库锁失效".into()))
    };
    if options.start_seq == 0 {
        let db = lock()?;
        let snapshot = serde_json::to_value(&workflow.document)?;
        let created = Envelope::new(
            run_id.clone(),
            1,
            "evt_1".parse().expect("事件 ID"),
            now_rfc3339(),
            EventType::RunCreated,
            json!({"trigger":"cli","operation_root":run_id,"checkpoint_version":2,"snapshot_digest":ContentStore::digest(&serde_json::to_vec(&snapshot)?),"workflow_id":workflow.document.id,"revision":workflow.document.revision,
             "restart":{"version":1,"operation_identity":1,"eligible":false,"depth":0}}),
        );
        db.transaction(|| {
            db.create_run(
                &run_id,
                &workflow.document,
                RunState::Created,
                Some(&snapshot),
            )?;
            if !db.append_event(&created)? {
                return Err(RuntimeError::Engine("CLI 事件序号冲突".into()));
            }
            Ok(())
        })?;
        drop(db);
        observe(&created);
    }
    options.start_seq = 1;
    options.journal = Some(admission::journal(store.clone()));
    let failure = Arc::new(Mutex::new(None));
    let latch = failure.clone();
    let db = store.clone();
    let cas = engine.cas.clone();
    options.writer = Some(Arc::new(move |events, outputs| {
        let mut fault = latch.lock().expect("持久化状态锁");
        if fault.is_some() {
            return Err(RuntimeError::Engine("运行已因写入失败终止".into()));
        }
        let result = db
            .lock()
            .map_err(|_| RuntimeError::Engine("运行库锁失效".into()))
            .and_then(|db| projection::commit(&db, &cas, events, outputs));
        if let Err(err) = &result {
            tracing::error!(%err,run=%events[0].run_id,"运行持久化失败，阻断派发");
            *fault = Some(RuntimeError::Engine(err.to_string()));
        }
        result
    }));
    let outcome = engine
        .run(run_id.clone(), workflow, options, &mut |event| {
            observe(&event)
        })
        .await;
    let result = match failure.lock().expect("持久化状态锁").take() {
        Some(err) => Err(err),
        None => outcome,
    };
    if let Err(error) = &result {
        if let Err(err) = lock().and_then(|db| projection::fail(&db, &run_id, &error.to_string())) {
            tracing::error!(%run_id,%err,"无法保存失败终态");
        }
    }
    result
}
