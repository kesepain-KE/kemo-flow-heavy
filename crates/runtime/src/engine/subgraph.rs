use super::*;
impl Engine {
    /// 子工作流节点：加载注册包内的工作流文档并顺序执行，完成外层端口与内层端口绑定。
    ///
    /// 约束（Phase 2）：内层仅支持纯数据工作流（不允许控制边/回环），版本按
    /// `implementation.version` 锁定，嵌套深度与节点规模受 `max_depth`/`max_nodes` 限制。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_subworkflow_node<S>(
        &self,
        run_id: &OpaqueId,
        node_id: &str,
        node: &ResolvedNode,
        execution_id: &OpaqueId,
        operation: &str,
        inputs: BTreeMap<String, Vec<DataValue>>,
        options: &RunOptions,
        emitter: Arc<SharedEmitter<'_, S>>,
        depth: u32,
    ) -> Result<Completion, (ExecutorFailure, bool)>
    where
        S: FnMut(Envelope) + Send,
    {
        let started = Instant::now();
        let Some(implementation) = node.module.implementation.as_ref() else {
            return Err(subworkflow_failure(format!(
                "子工作流模块 {node_id} 缺少 implementation"
            )));
        };
        let Some(workflow_path) = implementation.workflow.as_deref() else {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 缺少 workflow 声明"
            )));
        };
        let Some(expected_version) = implementation.version.as_ref() else {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 缺少 version 声明"
            )));
        };
        let expected_version = expected_version.to_string();
        let max_depth = implementation.max_depth.unwrap_or(4).clamp(1, 8);
        if depth >= max_depth {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 嵌套深度超过上限 {max_depth}"
            )));
        }
        let relative = Path::new(workflow_path);
        if relative.is_absolute()
            || relative.components().any(|component| {
                matches!(
                    component,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 的 workflow 路径必须是包内相对路径：{workflow_path}"
            )));
        }
        let document_path = node.module.package_root.join(relative);
        let raw = std::fs::read_to_string(&document_path).map_err(|error| {
            subworkflow_failure(format!(
                "读取子工作流 {node_id} 文档失败（{}）：{error}",
                document_path.display()
            ))
        })?;
        let document: WorkflowDocument = serde_json::from_str(&raw).map_err(|error| {
            subworkflow_failure(format!("解析子工作流 {node_id} 文档失败：{error}"))
        })?;
        let declared_version = document
            .metadata
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);
        if declared_version.as_deref() != Some(expected_version.as_str()) {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 版本不匹配：注册声明 {expected_version}，文档声明 {declared_version:?}"
            )));
        }
        let max_nodes = implementation.max_nodes.unwrap_or(200);
        if (document.nodes.len() as u64) > max_nodes {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 节点数超过上限 {max_nodes}"
            )));
        }
        let bindings = document
            .metadata
            .get("subworkflow")
            .cloned()
            .unwrap_or(Value::Null);
        let input_bindings = bindings
            .get("inputs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let output_bindings = bindings
            .get("outputs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        let resolved = resolve_with_options(
            document,
            &self.registry,
            ResolveOptions {
                allow_unbound_required_inputs: true,
            },
        )
        .map_err(|error| subworkflow_failure(format!("子工作流 {node_id} 解析失败：{error}")))?;
        if !resolved.control_incoming.is_empty() || !resolved.loop_edges.is_empty() {
            return Err(subworkflow_failure(format!(
                "子工作流 {node_id} 目前仅支持纯数据工作流（不允许控制边或回环）"
            )));
        }

        // 输入绑定：外层端口 → 内层节点端口；内层目标端口不得已有数据入边。
        let mut seeds: BTreeMap<String, BTreeMap<String, Vec<DataValue>>> = BTreeMap::new();
        for port in &node.module.contract.inputs {
            let Some(binding) = input_bindings.get(&port.id) else {
                if port.required {
                    return Err(subworkflow_failure(format!(
                        "子工作流 {node_id} 缺少输入端口 {} 的绑定",
                        port.id
                    )));
                }
                continue;
            };
            let (inner_node_id, inner_port_id) = parse_binding(binding).map_err(|message| {
                subworkflow_failure(format!(
                    "子工作流输入绑定 {}.{} 无效：{message}",
                    node_id, port.id
                ))
            })?;
            let Some(inner_node) = resolved.nodes.get(&inner_node_id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流输入绑定指向不存在的内层节点 {inner_node_id}"
                )));
            };
            if inner_node.module.contract.input(&inner_port_id).is_none() {
                return Err(subworkflow_failure(format!(
                    "子工作流输入绑定指向不存在的内层端口 {inner_node_id}.{inner_port_id}"
                )));
            }
            let has_incoming = resolved
                .incoming
                .get(&inner_node_id)
                .map(|edges| edges.iter().any(|edge| edge.target_port == inner_port_id))
                .unwrap_or(false);
            if has_incoming {
                return Err(subworkflow_failure(format!(
                    "子工作流输入绑定 {inner_node_id}.{inner_port_id} 在内层工作流中已有数据入边"
                )));
            }
            let values = inputs.get(&port.id).cloned().unwrap_or_default();
            seeds
                .entry(inner_node_id)
                .or_default()
                .entry(inner_port_id)
                .or_default()
                .extend(values);
        }

        // 输出绑定校验：每个外层输出端口必须有映射。
        for port in &node.module.contract.outputs {
            let Some(binding) = output_bindings.get(&port.id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流 {node_id} 缺少输出端口 {} 的绑定",
                    port.id
                )));
            };
            let (inner_node_id, inner_port_id) = parse_binding(binding).map_err(|message| {
                subworkflow_failure(format!(
                    "子工作流输出绑定 {}.{} 无效：{message}",
                    node_id, port.id
                ))
            })?;
            let Some(inner_node) = resolved.nodes.get(&inner_node_id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流输出绑定指向不存在的内层节点 {inner_node_id}"
                )));
            };
            if inner_node.module.contract.output(&inner_port_id).is_none() {
                return Err(subworkflow_failure(format!(
                    "子工作流输出绑定指向不存在的内层端口 {inner_node_id}.{inner_port_id}"
                )));
            }
        }

        let mut completed: BTreeMap<String, BTreeMap<String, Vec<DataValue>>> = BTreeMap::new();
        for inner_node_id in &resolved.order {
            if options.cancel.is_cancelled() {
                return Err((
                    ExecutorFailure::new(
                        kemo_contracts::executor::ExecutorErrorCode::Cancelled,
                        "运行已取消",
                    ),
                    true,
                ));
            }
            let Some(inner_node) = resolved.nodes.get(inner_node_id) else {
                return Err(subworkflow_failure(format!(
                    "子工作流 {node_id} 拓扑中的节点 {inner_node_id} 不存在"
                )));
            };
            let mut inner_inputs = self.collect_inputs(inner_node_id, &resolved, &completed);
            if let Some(extra) = seeds.get(inner_node_id) {
                for (target_port, values) in extra {
                    inner_inputs
                        .entry(target_port.clone())
                        .or_default()
                        .extend(values.iter().cloned());
                }
            }
            let prefixed_node_id = format!("{node_id}.{inner_node_id}");
            let inner_execution_id: OpaqueId = format!("{execution_id}.{inner_node_id}")
                .parse()
                .map_err(|_| {
                    subworkflow_failure(format!("子工作流节点标识过长：{inner_node_id}"))
                })?;
            let config_inputs = self.collect_config_inputs(inner_node_id, &resolved);
            if matches!(
                inner_node
                    .module
                    .implementation
                    .as_ref()
                    .map(|implementation| implementation.kind.as_str()),
                Some("subworkflow")
            ) {
                return Err(subworkflow_failure(format!(
                    "子工作流 {node_id} 内暂不支持嵌套子工作流节点 {inner_node_id}"
                )));
            }
            let result = self
                .execute_leaf_node(
                    run_id,
                    &prefixed_node_id,
                    inner_node,
                    &inner_execution_id,
                    &identity::operation(operation, inner_node_id, 1),
                    inner_inputs,
                    config_inputs,
                    options,
                    Arc::clone(&emitter),
                    1,
                    &resolved,
                    1,
                )
                .await?;
            for artifact in &result.value.artifacts {
                emitter.emit(
                    EventType::NodeArtifact,
                    Some(&prefixed_node_id),
                    Some(&inner_execution_id),
                    artifact_payload(artifact),
                );
            }
            if !options.cancel.is_cancelled() {
                result.cache(self);
            }
            completed.insert(inner_node_id.clone(), result.value.outputs);
        }

        let mut outputs: BTreeMap<String, Vec<DataValue>> = BTreeMap::new();
        for port in &node.module.contract.outputs {
            let Some(binding) = output_bindings.get(&port.id) else {
                continue;
            };
            let (inner_node_id, inner_port_id) = parse_binding(binding).map_err(|message| {
                subworkflow_failure(format!(
                    "子工作流输出绑定 {}.{} 无效：{message}",
                    node_id, port.id
                ))
            })?;
            let values = completed
                .get(&inner_node_id)
                .and_then(|ports| ports.get(&inner_port_id))
                .cloned()
                .unwrap_or_default();
            outputs.insert(port.id.clone(), values);
        }
        // 外层文件端口也必须有属于该次调用的交付证明；内层输出已经是 CAS 引用。
        let artifacts = self
            .cas
            .materialize_outputs(&options.workspace_root, &mut outputs)
            .map_err(identity::failure)?;
        Ok(Completion {
            value: CachedNodeOutput {
                outputs,
                control: None,
                artifacts,
            },
            cache_key: None,
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }
}

fn subworkflow_failure(message: String) -> (ExecutorFailure, bool) {
    (
        ExecutorFailure::new(
            kemo_contracts::executor::ExecutorErrorCode::ContractViolation,
            message,
        ),
        false,
    )
}

/// 解析子工作流绑定：`{ "node": "...", "port": "..." }`。
fn parse_binding(value: &Value) -> std::result::Result<(String, String), String> {
    let Some(node) = value.get("node").and_then(Value::as_str) else {
        return Err("缺少 node 字段".to_string());
    };
    let Some(port) = value.get("port").and_then(Value::as_str) else {
        return Err("缺少 port 字段".to_string());
    };
    if node.is_empty() || port.is_empty() {
        return Err("node/port 不能为空".to_string());
    }
    Ok((node.to_string(), port.to_string()))
}
