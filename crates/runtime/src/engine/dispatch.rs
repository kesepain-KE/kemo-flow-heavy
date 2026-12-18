use super::*;
impl Engine {
    /// 单节点执行（普通执行器/脚本/智能体模块）；子工作流由 `execute_node` 分派。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_leaf_node<S>(
        &self,
        run_id: &OpaqueId,
        node_id: &str,
        node: &ResolvedNode,
        execution_id: &OpaqueId,
        operation: &str,
        inputs: BTreeMap<String, Vec<DataValue>>,
        config_inputs: BTreeMap<String, Value>,
        options: &RunOptions,
        emitter: Arc<SharedEmitter<'_, S>>,
        attempt: u32,
        workflow: &ResolvedWorkflow,
        round: u32,
    ) -> Result<Completion, (ExecutorFailure, bool)>
    where
        S: FnMut(Envelope) + Send,
    {
        let node_started = Instant::now();
        let resolved = self
            .registry
            .resolve_configured_execution(&node.module.reference, &node.definition.config)
            .map_err(|error| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::Unavailable,
                        format!("模块执行计划解析失败：{error}"),
                    ),
                    false,
                )
            })?;

        // 节点级缓存：命中则复用上次成功执行的输出 / 产物 / 控制信号，
        // 不再启动执行器进程。键在“解析执行计划”之后计算，保证模块存在。
        let cache_key = if node.module.cacheable
            && node.gateway_key.is_none()
            && node.module.reference.to_string() != authorization::GATE
        {
            self.cache.as_ref().and_then(|_| {
                self.registry.module(&node.module.reference).map(|entry| {
                    compute_key(
                        &node.module.reference.to_string(),
                        entry.package_id.as_str(),
                        entry.package_version.as_str(),
                        &node.definition.config,
                        &config_inputs,
                        &inputs,
                    )
                })
            })
        } else {
            None
        };
        if let (Some(cache), Some(key)) = (self.cache.as_ref(), cache_key.as_ref()) {
            if let Some(hit) = cache.get(key) {
                emitter.emit(
                    EventType::NodeCacheHit,
                    Some(node_id),
                    Some(execution_id),
                    json!({
                        "cache_key": key,
                        "module_ref": node.module.reference.to_string(),
                    }),
                );
                return Ok(Completion {
                    value: hit,
                    cache_key: None,
                    duration_ms: 0,
                });
            }
        }

        let Some(executor_entry) = self.registry.executor(&resolved.executor) else {
            return Err((
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::Unavailable,
                    format!("执行器 {} 未注册", resolved.executor),
                ),
                false,
            ));
        };

        let run_dir = options.workspace_root.join(run_id.as_str());
        let node_output_dir = run_dir.join("outputs").join(node_id);
        let temp_dir = run_dir.join("temp");
        std::fs::create_dir_all(&node_output_dir).map_err(|error| {
            (
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::InternalError,
                    format!("创建工作目录失败：{error}"),
                ),
                false,
            )
        })?;
        std::fs::create_dir_all(&temp_dir).map_err(|error| {
            (
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::InternalError,
                    format!("创建临时目录失败：{error}"),
                ),
                false,
            )
        })?;

        // 远程执行（transport=http）由 ExecutorManager 按 endpoint 派发，不经过本地进程解释器；
        // 保留空 program/args 仅用于满足 ExecutionSpec 结构。
        let (program, args) = if resolved.transport == "http" {
            (PathBuf::new(), Vec::new())
        } else {
            match self
                .executors
                .interpreter_for(&executor_entry.meta.languages)
            {
                Some(interpreter) => {
                    let mut args = vec![interpreter_entry_path(&resolved.executor_entry)];
                    args.extend(resolved.args.clone());
                    (interpreter, args)
                }
                None => (resolved.executor_entry.clone(), resolved.args.clone()),
            }
        };
        let timeout = resolved
            .timeout_seconds
            .into_iter()
            .chain(node.module.limits.timeout_seconds)
            .min()
            .map(|v| Duration::from_secs(v.min(u32::MAX as u64)))
            .or(options.node_timeout);
        let official_gateway = crate::gateway_policy::official_executor_ref();
        let timeout = if self.registry.policy.is_enforced() && resolved.executor == official_gateway
        {
            Some(
                timeout
                    .unwrap_or(self.registry.policy.exec_timeout)
                    .min(self.registry.policy.exec_timeout),
            )
        } else {
            timeout
        };
        let deadline_epoch_ms = timeout.map(|duration| {
            (std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_millis() as u64)
                .unwrap_or(0))
                + duration.as_millis() as u64
        });
        // 独占模式下，宿主对官方 gateway-executor 注入固定网关地址与密钥；
        // 节点/配置里的同名字段在注册包内被覆盖，避免工作流携带或改写网关凭据。
        let (mut context_env, mut context_secrets) = (options.env.clone(), options.secrets.clone());
        if resolved.executor == official_gateway {
            if !self.registry.policy.is_enforced() {
                if let Some(key) = &node.gateway_key {
                    context_env
                        .get_or_insert_with(Default::default)
                        .insert("KEMO_RUN_GATEWAY_ORIGIN".into(), key.origin.clone());
                    context_secrets
                        .get_or_insert_with(Default::default)
                        .insert("KEMO_GATEWAY_API_KEY".into(), key.api_key.clone());
                }
            }
            if let Some(extra) = options.gateway_env.as_ref() {
                context_env
                    .get_or_insert_with(Default::default)
                    .extend(extra.clone());
            }
            if let Some(extra) = options.gateway_secrets.as_ref() {
                context_secrets
                    .get_or_insert_with(Default::default)
                    .extend(extra.clone());
            }
        }
        // 本机进程只收到已连线文件的独立副本。远程执行器不接收本机路径。
        let can_read = |id| {
            self.registry
                .require_permission(id, "workspace.read")
                .is_ok()
        };
        let mut staged = if resolved.transport == "process"
            && inputs
                .values()
                .flatten()
                .any(|v| v.data_type == kemo_contracts::data::DataType::File)
            && can_read(&executor_entry.package_id)
            && can_read(&node.module.reference.package)
        {
            self.cas.stage_inputs(&inputs, &temp_dir).map_err(|error| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::InternalError,
                        format!("文件输入准备失败：{error}"),
                    ),
                    false,
                )
            })?
        } else {
            Default::default()
        };
        let context = ExecutionContext {
            workspace_path: run_dir.to_string_lossy().to_string(),
            output_dir: node_output_dir.to_string_lossy().to_string(),
            temp_dir: temp_dir.to_string_lossy().to_string(),
            env: context_env,
            secrets: context_secrets,
            run_vars: Some(json!({"operation_id":operation,"round":round})),
            assets: (!staged.assets.is_empty()).then(|| std::mem::take(&mut staged.assets)),
            limits: Some(self.executors.limits.clone()),
            deadline_epoch_ms,
        };

        let mut spec = ExecutionSpec {
            run_id: run_id.clone(),
            node_id: node_id.parse::<OpaqueId>().map_err(|_| {
                (
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::ProtocolError,
                        format!("节点 ID 不合法：{node_id}"),
                    ),
                    false,
                )
            })?,
            execution_id: execution_id.clone(),
            attempt,
            executor: resolved.executor.clone(),
            expected_languages: executor_entry.meta.languages.clone(),
            program,
            binding_entry: resolved.binding_entry.clone(),
            args,
            working_dir: resolved.working_dir.clone(),
            inputs,
            outputs_contract: node.module.contract.outputs.clone(),
            config: node.definition.config.clone(),
            config_inputs,
            context,
            timeout,
            cancel: options.cancel.clone(),
            resident: resolved.resident,
            transport: resolved.transport.clone(),
            endpoint: resolved.endpoint.clone(),
            interactions: options.interactions.clone(),
        };

        let node_id_string = node_id.to_string();
        let execution_id_clone = execution_id.clone();
        let secrets: Vec<String> = spec
            .context
            .secrets
            .iter()
            .flat_map(|env| env.values().cloned())
            .collect();
        let mut authorized = false;
        let mut binding = Value::Null;
        let is_gate = node.module.reference.to_string() == authorization::GATE;
        let inputs = &spec.inputs;
        let text = inputs
            .get("text_in")
            .and_then(|v| v.first())
            .and_then(|v| v.value.as_ref())
            .and_then(Value::as_str)
            .map(|v| ContentStore::digest(v.as_bytes()));
        let input_digest = ContentStore::digest(
            &serde_json::to_vec(&(inputs, &spec.config, &spec.config_inputs))
                .map_err(|e| identity::failure(e.into()))?,
        );
        let approve_scope = || {
            authorization::scope(
                workflow,
                node,
                operation,
                round,
                attempt,
                &input_digest,
                text.as_deref(),
            )
        };
        // 惰性生成交互对象，普通无交互节点不计算整图摘要。
        let mut on_event = |event: ExecutorEvent| match event {
            ExecutorEvent::Log {
                level,
                mut message,
                mut data,
            } => {
                privacy::text(&mut message, &secrets);
                if let Some(value) = data.as_mut() {
                    privacy::mask(value, &secrets);
                }
                let level: LogLevel = level;
                emitter.emit(
                    EventType::NodeLog,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({
                        "level": level.as_str(),
                        "message": message,
                        "channel": "executor",
                        "data": data,
                    }),
                );
            }
            ExecutorEvent::Progress {
                percent,
                mut message,
            } => {
                if let Some(message) = message.as_mut() {
                    privacy::text(message, &secrets);
                }
                emitter.emit(
                    EventType::NodeProgress,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "percent": percent, "message": message }),
                );
            }
            ExecutorEvent::InteractionRequested {
                interaction_id,
                schema,
                timeout_seconds,
                default_decision,
            } => {
                emitter.emit(
                    EventType::NodeStateChanged,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "from": "running", "to": "waiting_interaction" }),
                );
                let mut payload = json!({
                    "interaction_id": interaction_id,
                    "schema": schema,
                });
                if let Some(timeout_seconds) = timeout_seconds {
                    payload["timeout_seconds"] = json!(timeout_seconds);
                }
                if let Some(default_decision) = default_decision {
                    payload["default_decision"] = default_decision;
                }
                binding = approve_scope();
                if is_gate {
                    let names = binding["targets"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|t| {
                            let name = t["file_name"].as_str().unwrap_or("");
                            format!(
                                "{} · {} {name}",
                                t["node"].as_str().unwrap_or_default(),
                                t["module"].as_str().unwrap_or_default()
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("、");
                    let desc = payload["schema"]["description"]
                        .as_str()
                        .unwrap_or_default();
                    payload["schema"]["description"] = json!(format!(
                        "{desc} 第 {round} 轮。下游：{}。",
                        if names.is_empty() { "无" } else { &names }
                    ));
                }
                privacy::mask(&mut payload["schema"], &secrets);
                binding = authorization::bind(binding.take(), &interaction_id, &payload["schema"]);
                payload["scope"] = binding.clone();
                if let Some(default) = payload.get_mut("default_decision") {
                    privacy::mask(default, &secrets);
                }
                emitter.emit(
                    EventType::NodeInteractionRequested,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    payload,
                );
                emitter.emit(
                    EventType::RunStateChanged,
                    None,
                    None,
                    json!({ "from": "running", "to": "waiting_interaction" }),
                );
            }
            ExecutorEvent::InteractionResolved {
                interaction_id,
                decision,
            } => {
                authorized = authorization::approved(&decision) && !options.cancel.is_cancelled();
                emitter.emit(
                    EventType::NodeInteractionResolved,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "interaction_id": interaction_id, "binding":binding["binding"],"operation_id":operation,"decision":{"approved":authorized} }),
                );
                emitter.emit(
                    EventType::NodeStateChanged,
                    Some(&node_id_string),
                    Some(&execution_id_clone),
                    json!({ "from": "waiting_interaction", "to": "running" }),
                );
                if !options.interactions.waiting(run_id.as_str()) {
                    emitter.emit(
                        EventType::RunStateChanged,
                        None,
                        None,
                        json!({"from":"waiting_interaction","to":"running"}),
                    );
                }
            }
        };

        // 模块级并发治理：同一模块引用（跨运行/跨分支）共享配额；许可随本函数结束归还。
        let _governor_permit = match self.governor.as_ref() {
            Some(governor) => tokio::select! {
              permit=governor.acquire(&node.module.reference)=>permit,
              _=options.cancel.cancelled()=>return Err((ExecutorFailure::new(kemo_contracts::executor::ExecutorErrorCode::Cancelled,"等待配额时取消"),true)),
              _=tokio::time::sleep(timeout.unwrap_or(self.executors.default_timeout).saturating_sub(node_started.elapsed()))=>return Err((ExecutorFailure::new(kemo_contracts::executor::ExecutorErrorCode::Timeout,"等待配额超时"),false)),
            },
            None => None,
        };

        if options.cancel.is_cancelled() {
            return Err((
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::Cancelled,
                    "派发前取消",
                ),
                true,
            ));
        }
        let remaining = timeout
            .unwrap_or(self.executors.default_timeout)
            .saturating_sub(node_started.elapsed());
        if remaining.is_zero() {
            return Err((
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::Timeout,
                    "派发前已超时",
                ),
                false,
            ));
        }

        let external = resolved.executor == official_gateway
            || identity::requires_journal(&self.registry, &node.module.reference);
        let journal = options.journal.as_ref().filter(|_| external);
        if let Some(write) = journal {
            write(Operation::Begin {
                id: operation,
                run: run_id.as_str(),
                node: node_id,
                execution: execution_id.as_str(),
                target: &node.module.reference.to_string(),
                input_digest: &input_digest,
            })
            .map_err(identity::failure)?;
        }
        spec.timeout = Some(
            timeout
                .unwrap_or(self.executors.default_timeout)
                .saturating_sub(node_started.elapsed()),
        );
        let result = self.executors.execute(spec, &mut on_event).await;
        if is_gate && node.definition.config["mode"] != "opinion" && result.is_ok() && !authorized {
            return Err((
                ExecutorFailure::new(
                    kemo_contracts::executor::ExecutorErrorCode::InteractionFailed,
                    "未获明确授权，禁止继续",
                ),
                false,
            ));
        }
        if let Some(write) = journal {
            let receipt = result
                .as_ref()
                .ok()
                .and_then(|r| serde_json::to_vec(&r.outputs).ok())
                .map(|v| ContentStore::digest(&v));
            write(Operation::End {
                id: operation,
                receipt,
            })
            .map_err(identity::failure)?;
        }
        match result {
            Ok(result) => {
                let mut node_outputs = result.outputs;
                let artifacts = self
                    .cas
                    .materialize_outputs(&node_output_dir, &mut node_outputs)
                    .map_err(|error| {
                        (
                            ExecutorFailure::new(
                                kemo_contracts::executor::ExecutorErrorCode::InternalError,
                                format!("产物入库失败：{error}"),
                            ),
                            false,
                        )
                    })?;
                Ok(Completion {
                    value: CachedNodeOutput {
                        outputs: node_outputs,
                        artifacts,
                        control: result.control,
                    },
                    cache_key,
                    duration_ms: node_started.elapsed().as_millis() as u64,
                })
            }
            Err(mut failure) => {
                privacy::text(&mut failure.message, &secrets);
                if external {
                    failure.retryable = false;
                }
                let cancelled =
                    failure.code == kemo_contracts::executor::ExecutorErrorCode::Cancelled;
                Err((failure, cancelled))
            }
        }
    }
}
