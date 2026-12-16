//! 工作流定义与静态解析：把节点/边图解析为可执行计划。
//!
//! Phase 1 支持 `module` 节点、`data` 边与控制边（`kind:"control"`）；配置总线/声明式实现后续接入。
//! 解析阶段一次性完成结构校验、端口契约校验、环检测与模块解析，运行期不再看注册中心。

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use kemo_contracts::data::{BindingKind, ControlSignal, DataType, Dimension, Port};
use kemo_contracts::ids::QualifiedRef;
use kemo_contracts::manifest::{
    ConfigInput, ControlContract, Display, Implementation, Limits, ModuleMeta,
};
use kemo_contracts::ui::UiMount;

use crate::error::{Result, RuntimeError};
use crate::registry::Registry;

/// 工作流文档 schema 版本。
pub const WORKFLOW_SCHEMA_VERSION: u32 = 1;
pub const MAX_NODES: usize = 512;
pub const MAX_EDGES: usize = 4096;
/// 单条回环边的最大迭代次数上限（熔断预算）。
pub const MAX_LOOP_ITERATIONS: u32 = 20;
pub(crate) fn text_tool(module: &QualifiedRef, id: &str) -> bool {
    module.package.as_str() == "kemo.builtin.text-tools" && module.contribution.as_str() == id
}

/// 回环未声明 max_iterations 时的默认预算。
pub const DEFAULT_LOOP_ITERATIONS: u32 = 3;

/// 工作流文档。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowDocument {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub nodes: Vec<WorkflowNode>,
    #[serde(default)]
    pub edges: Vec<WorkflowEdge>,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
    /// 工作流级共享配置：键为配置提供方模块引用，值按“注册默认 → 共享配置 → 节点局部覆写”链合并。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub shared_config: BTreeMap<String, Value>,
}

fn default_schema_version() -> u32 {
    WORKFLOW_SCHEMA_VERSION
}

/// 节点位置。
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct NodePosition {
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
}

/// 工作流节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowNode {
    pub id: String,
    #[serde(rename = "type", default = "default_node_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub position: NodePosition,
    /// 模块配置值（内联配置；配置总线接入前由这里承载）。
    #[serde(default)]
    pub config: Value,
    /// 模块引用；`type=module` 时必填。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<QualifiedRef>,
}

fn default_node_kind() -> String {
    "module".to_string()
}

/// 工作流边。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowEdge {
    pub id: String,
    #[serde(alias = "source")]
    pub source_node: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_port: Option<String>,
    #[serde(alias = "target")]
    pub target_node: String,
    pub target_port: String,
    #[serde(default = "default_binding_kind")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 回环策略：仅 control 边可用；存在时该边是“请求上游重跑”的回环边，而不是普通门控边。
    #[serde(rename = "loop", default, skip_serializing_if = "Option::is_none")]
    pub loop_policy: Option<LoopPolicy>,
}

/// 回环预算（声明在边上，调度器统一熔断）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoopPolicy {
    #[serde(default = "default_loop_iterations")]
    pub max_iterations: u32,
}

fn default_loop_iterations() -> u32 {
    DEFAULT_LOOP_ITERATIONS
}

fn default_binding_kind() -> String {
    BindingKind::Data.as_str().to_string()
}

/// 端口契约（模块声明的输入/输出端口）。
#[derive(Debug, Clone, Serialize)]
pub struct PortContract {
    pub inputs: Vec<Port>,
    pub outputs: Vec<Port>,
}

impl PortContract {
    pub fn input(&self, id: &str) -> Option<&Port> {
        self.inputs.iter().find(|port| port.id == id)
    }

    pub fn output(&self, id: &str) -> Option<&Port> {
        self.outputs.iter().find(|port| port.id == id)
    }
}

/// 已解析模块。
#[derive(Debug, Clone)]
pub struct ResolvedModule {
    pub reference: QualifiedRef,
    pub module_type: String,
    pub display: Display,
    pub contract: PortContract,
    pub config_inputs: Vec<ConfigInput>,
    pub control: ControlContract,
    pub limits: Limits,
    pub ui: Vec<UiMount>,
    /// 注册默认值：输出端口声明的 `default`（配置解析链第一层）。
    pub port_defaults: BTreeMap<String, Value>,
    /// 无 implementation 的配置模块（prompt/api_config/custom_config）：静态提供配置，不进入调度。
    pub is_config_provider: bool,
    /// 模块是否声明可缓存（Phase 2 节点级缓存）。
    pub cacheable: bool,
    /// 模块所属注册包的根目录（子工作流按包根解析内嵌工作流文件）。
    pub package_root: PathBuf,
    /// 模块 implementation（子工作流需要读取 workflow/version/max_depth/max_nodes）。
    pub implementation: Option<Implementation>,
}

/// 只随本次解析结果传递，不进入工作流文档、调试输出或子工作流。
#[derive(Clone)]
pub struct RunGatewayKey {
    pub origin: String,
    pub api_key: String,
}

impl std::fmt::Debug for RunGatewayKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}

/// 已解析节点。
#[derive(Debug, Clone)]
pub struct ResolvedNode {
    pub definition: WorkflowNode,
    pub module: ResolvedModule,
    pub gateway_key: Option<RunGatewayKey>,
}

/// 已解析的控制边：`source_port` 为控制信号名，`label` 为分支键。
#[derive(Debug, Clone)]
pub struct ControlEdge {
    pub edge_id: String,
    pub source_node: String,
    pub target_node: String,
    pub signal: String,
    /// 分支键（例如 route 信号下的 left/right）。
    pub key: Option<String>,
}

/// 已解析的回环边：源节点发出控制信号时，调度器重新执行 `scope` 内节点与源节点。
#[derive(Debug, Clone)]
pub struct LoopEdge {
    pub edge_id: String,
    pub source_node: String,
    pub target_node: String,
    pub signal: String,
    /// 分支键（例如 route 信号下的 retry）。
    pub key: Option<String>,
    pub max_iterations: u32,
    /// 重跑范围：目标节点的 data 后继 ∩ 源节点的 data 前驱（不含源节点），按拓扑序。
    pub scope: Vec<String>,
}

impl LoopEdge {
    /// 控制信号（含可选 route）是否触发本回环边。
    pub fn matches(&self, signal: &str, route: Option<&str>) -> bool {
        if self.signal != signal {
            return false;
        }
        match (&self.key, route) {
            (None, _) => true,
            (Some(key), Some(route)) => key == route,
            (Some(_), None) => false,
        }
    }
}

/// 已解析的配置边：配置模块（无 implementation）→ 使用方 config input。
#[derive(Debug, Clone)]
pub struct ConfigBinding {
    pub edge_id: String,
    pub provider_node: String,
    pub config_input_id: String,
    pub source_port: String,
}

/// 已解析工作流。
#[derive(Debug, Clone)]
pub struct ResolvedWorkflow {
    pub document: WorkflowDocument,
    pub nodes: BTreeMap<String, ResolvedNode>,
    /// 拓扑顺序（满足所有 data 与 control 边依赖；不含静态配置模块）。
    pub order: Vec<String>,
    pub incoming: BTreeMap<String, Vec<WorkflowEdge>>,
    pub outgoing: BTreeMap<String, Vec<WorkflowEdge>>,
    /// 控制边：目标节点只有在其全部控制门激活后才会执行。
    pub control_incoming: BTreeMap<String, Vec<ControlEdge>>,
    pub control_outgoing: BTreeMap<String, Vec<ControlEdge>>,
    /// 配置边：节点 config input id → 提供方绑定（静态，进入运行期配置总线）。
    pub config_incoming: BTreeMap<String, Vec<ConfigBinding>>,
    /// 回环边（不参与门控与拓扑依赖，由调度器在运行期熔断）。
    pub loop_edges: Vec<LoopEdge>,
    /// 工作流声明的节点并发上限（`metadata.limits.max_parallel`，1–16）。
    pub max_parallel: Option<usize>,
    pub warnings: Vec<String>,
}

impl ResolvedWorkflow {
    pub fn node(&self, id: &str) -> Option<&ResolvedNode> {
        self.nodes.get(id)
    }

    /// 入口节点：没有任何入边。
    pub fn entry_nodes(&self) -> Vec<String> {
        self.nodes
            .keys()
            .filter(|id| self.incoming.get(*id).is_none_or(|edges| edges.is_empty()))
            .cloned()
            .collect()
    }

    pub fn incoming_edges(&self, node_id: &str) -> &[WorkflowEdge] {
        self.incoming.get(node_id).map(Vec::as_slice).unwrap_or(&[])
    }

    pub fn outgoing_edges(&self, node_id: &str) -> &[WorkflowEdge] {
        self.outgoing.get(node_id).map(Vec::as_slice).unwrap_or(&[])
    }
}

/// 解析选项。
#[derive(Debug, Clone, Copy, Default)]
pub struct ResolveOptions {
    /// 子工作流：允许必填数据输入暂无入边（运行期由外层绑定注入）。
    pub allow_unbound_required_inputs: bool,
}

/// 解析工作流：结构校验 + 模块解析 + 拓扑排序。
pub fn resolve(document: WorkflowDocument, registry: &Registry) -> Result<ResolvedWorkflow> {
    resolve_with_options(document, registry, ResolveOptions::default())
}

/// 带选项的工作流解析（`resolve` 的严格模式封装）。
pub fn resolve_with_options(
    document: WorkflowDocument,
    registry: &Registry,
    options: ResolveOptions,
) -> Result<ResolvedWorkflow> {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    if document.schema_version != WORKFLOW_SCHEMA_VERSION {
        errors.push(format!(
            "schema_version 必须是 {WORKFLOW_SCHEMA_VERSION}，实际为 {}",
            document.schema_version
        ));
    }
    if document.name.trim().is_empty() {
        errors.push("工作流名称不能为空".to_string());
    }
    if document.nodes.is_empty() {
        errors.push("工作流至少需要一个节点".to_string());
    }
    if document.nodes.len() > MAX_NODES {
        errors.push(format!("节点数超过上限 {MAX_NODES}"));
    }
    if document.edges.len() > MAX_EDGES {
        errors.push(format!("边数超过上限 {MAX_EDGES}"));
    }

    // 0) 工作流级资源限制：metadata.limits.max_parallel（1–16，覆盖宿主的 KEMO_MAX_PARALLEL）。
    let max_parallel = match document
        .metadata
        .get("limits")
        .and_then(|limits| limits.get("max_parallel"))
    {
        None => None,
        Some(value) => match value.as_u64() {
            Some(limit) if (1..=16).contains(&limit) => Some(limit as usize),
            _ => {
                errors.push("metadata.limits.max_parallel 必须是 1–16 的整数".to_string());
                None
            }
        },
    };

    // 1) 节点唯一性与模块解析。
    let mut nodes: BTreeMap<String, ResolvedNode> = BTreeMap::new();
    for node in &document.nodes {
        if node.id.trim().is_empty() {
            errors.push("节点 ID 不能为空".to_string());
            continue;
        }
        if nodes.contains_key(&node.id) {
            errors.push(format!("节点 ID 重复：{}", node.id));
            continue;
        }
        if node.kind != "module" && node.kind != "input" && node.kind != "output" {
            errors.push(format!(
                "节点 {} 的类型 {:?} 在 Phase 0 不支持（仅 module/input/output）",
                node.id, node.kind
            ));
            continue;
        }
        let module_ref = match &node.module {
            Some(reference) => reference.clone(),
            None => {
                errors.push(format!("节点 {} 缺少 module 引用", node.id));
                continue;
            }
        };
        let entry = match registry.module(&module_ref) {
            Some(entry) => entry,
            None => {
                errors.push(format!("节点 {} 引用的模块 {module_ref} 未注册", node.id));
                continue;
            }
        };
        if node.config.is_null() {
            // null 视为空配置，运行期按 {} 传递。
        } else if !node.config.is_object() {
            errors.push(format!("节点 {} 的 config 必须是 JSON object", node.id));
            continue;
        }
        if text_tool(&module_ref, "loop_counter") {
            let bound =
                |key: &str, default| node.config.get(key).map_or(Some(default), Value::as_u64);
            if !matches!((bound("start",3), bound("end",5)), (Some(a),Some(b)) if a>=1 && a<=b && b<=u64::from(MAX_LOOP_ITERATIONS))
            {
                errors.push(format!(
                    "节点 {}：循环分流要求 1 ≤ 起始轮次 ≤ 截止轮次 ≤ {MAX_LOOP_ITERATIONS}",
                    node.id
                ));
            }
        }
        if let Some(imp) = &entry.meta.implementation {
            if let Err(message) = imp.selected_runtime(&node.config) {
                errors.push(format!("节点 {}：{message}", node.id));
                continue;
            }
        }
        nodes.insert(
            node.id.clone(),
            ResolvedNode {
                definition: node.clone(),
                module: resolve_module(entry),
                gateway_key: None,
            },
        );
    }

    // 1.5) 共享配置校验：键必须是工作流中配置提供方模块的引用，值必须是 JSON object。
    let provider_refs: BTreeSet<String> = nodes
        .values()
        .filter(|node| node.module.is_config_provider)
        .map(|node| node.module.reference.to_string())
        .collect();
    for (key, value) in &document.shared_config {
        if !value.is_object() {
            errors.push(format!("shared_config[{key}] 必须是 JSON object"));
            continue;
        }
        if QualifiedRef::parse(key).is_err() || !provider_refs.contains(key) {
            warnings.push(format!(
                "shared_config 键 {key} 未匹配到工作流中的配置模块，已忽略"
            ));
        }
    }

    // 2) 边校验（data 与 control 两类）。
    let mut edge_ids: BTreeSet<String> = BTreeSet::new();
    let mut occupied_targets: BTreeSet<(String, String)> = BTreeSet::new();
    let mut incoming: BTreeMap<String, Vec<WorkflowEdge>> = BTreeMap::new();
    let mut outgoing: BTreeMap<String, Vec<WorkflowEdge>> = BTreeMap::new();
    let mut control_incoming: BTreeMap<String, Vec<ControlEdge>> = BTreeMap::new();
    let mut control_outgoing: BTreeMap<String, Vec<ControlEdge>> = BTreeMap::new();
    // 回环边：先收集，拓扑排序后再按 data 图计算作用域。
    let mut loop_edges: Vec<LoopEdge> = Vec::new();
    // 配置边：静态绑定，不进入数据/控制调度。
    let mut config_incoming: BTreeMap<String, Vec<ConfigBinding>> = BTreeMap::new();
    let mut config_counts: BTreeMap<(String, String), usize> = BTreeMap::new();
    // data 邻接表（只含 data 边；用于回环作用域计算）。
    let mut data_successors: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut data_predecessors: BTreeMap<String, Vec<String>> = BTreeMap::new();
    // 拓扑排序使用的后继表（data + 非回环 control 合并）。
    let mut successors: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for edge in &document.edges {
        if edge.id.trim().is_empty() || !edge_ids.insert(edge.id.clone()) {
            errors.push(format!("边 ID 为空或重复：{}", edge.id));
            continue;
        }
        let Some(source) = nodes.get(&edge.source_node) else {
            errors.push(format!(
                "边 {} 的源节点 {} 不存在",
                edge.id, edge.source_node
            ));
            continue;
        };
        let Some(target) = nodes.get(&edge.target_node) else {
            errors.push(format!(
                "边 {} 的目标节点 {} 不存在",
                edge.id, edge.target_node
            ));
            continue;
        };
        let Some(source_port) = edge.source_port.as_deref() else {
            errors.push(format!("边 {} 缺少 source_port", edge.id));
            continue;
        };
        if edge.loop_policy.is_some() && edge.kind != BindingKind::Control.as_str() {
            errors.push(format!(
                "回环边 {} 必须是 control 边（声明 loop 时 kind 不能是 data）",
                edge.id
            ));
            continue;
        }

        if edge.kind == BindingKind::Config.as_str() {
            if edge.loop_policy.is_some() {
                errors.push(format!("配置边 {} 不能声明 loop", edge.id));
                continue;
            }
            let Some(config_input) = target
                .module
                .config_inputs
                .iter()
                .find(|input| input.id == edge.target_port)
            else {
                errors.push(format!(
                    "配置边 {} 引用了目标模块 {} 未声明的 config input {}",
                    edge.id, target.module.reference, edge.target_port
                ));
                continue;
            };
            if !source.module.is_config_provider {
                errors.push(format!(
                    "配置边 {} 的源模块 {} 不是配置模块（配置提供方必须无 implementation）",
                    edge.id, source.module.reference
                ));
                continue;
            }
            let Some(output) = source.module.contract.output(source_port) else {
                errors.push(format!(
                    "配置边 {} 引用了源模块 {} 未声明的输出端口 {}",
                    edge.id, source.module.reference, source_port
                ));
                continue;
            };
            if output.data_type != DataType::Object {
                errors.push(format!(
                    "配置边 {} 的源端口 {} 类型必须是 object（配置负载），实际为 {}",
                    edge.id,
                    output.id,
                    output.data_type.as_str()
                ));
                continue;
            }
            if config_input.module_type.as_str() != source.module.module_type {
                errors.push(format!(
                    "配置边 {} 的类型不匹配：config input {} 需要 {} 模块，提供方是 {}",
                    edge.id,
                    config_input.id,
                    config_input.module_type.as_str(),
                    source.module.module_type
                ));
                continue;
            }
            let key = (edge.target_node.clone(), edge.target_port.clone());
            let count = config_counts.entry(key).or_insert(0);
            *count += 1;
            if *count > 1 && !config_input.multiple {
                errors.push(format!(
                    "config input {} 只允许绑定一个配置模块，实际绑定了 {} 个",
                    edge.target_port, count
                ));
                continue;
            }
            config_incoming
                .entry(edge.target_node.clone())
                .or_default()
                .push(ConfigBinding {
                    edge_id: edge.id.clone(),
                    provider_node: edge.source_node.clone(),
                    config_input_id: edge.target_port.clone(),
                    source_port: source_port.to_string(),
                });
            continue;
        }

        if edge.kind == BindingKind::Control.as_str() {
            let Some(signal) = ControlSignal::from_known(source_port) else {
                errors.push(format!(
                    "边 {} 引用了未定义的控制信号 {:?}",
                    edge.id, source_port
                ));
                continue;
            };
            if edge.target_port != "control" {
                errors.push(format!(
                    "控制边 {} 的 target_port 必须是 \"control\"，实际为 {:?}",
                    edge.id, edge.target_port
                ));
                continue;
            }
            let emitted = source.module.control.emits.as_deref().unwrap_or(&[]);
            if !emitted.contains(&signal) {
                errors.push(format!(
                    "边 {} 的控制信号 {} 未在源模块 {} 的 control.emits 中声明",
                    edge.id, signal, source.module.reference
                ));
                continue;
            }
            if text_tool(&source.module.reference, "loop_counter") {
                let branch = edge.label.as_deref();
                if !matches!(branch, Some("A" | "B" | "C"))
                    || (branch == Some("C") && edge.loop_policy.is_some())
                {
                    errors.push(format!(
                        "边 {}：循环分流需指定 A、B 或 C，C 只能作为出口",
                        edge.id
                    ));
                    continue;
                }
                if document.edges.iter().any(|other| {
                    other.id != edge.id
                        && other.kind == "control"
                        && other.source_node == edge.source_node
                        && other.label == edge.label
                        && (other.loop_policy.is_some() || edge.loop_policy.is_some())
                }) {
                    errors.push(format!("边 {}：同一分支回环时只能有一个目标", edge.id));
                    continue;
                }
            }
            if let Some(policy) = &edge.loop_policy {
                if !(1..=MAX_LOOP_ITERATIONS).contains(&policy.max_iterations) {
                    errors.push(format!(
                        "回环边 {} 的 max_iterations 必须在 1..={} 之间，实际为 {}",
                        edge.id, MAX_LOOP_ITERATIONS, policy.max_iterations
                    ));
                    continue;
                }
                loop_edges.push(LoopEdge {
                    edge_id: edge.id.clone(),
                    source_node: edge.source_node.clone(),
                    target_node: edge.target_node.clone(),
                    signal: signal.as_str().to_string(),
                    key: edge.label.clone(),
                    max_iterations: policy.max_iterations,
                    scope: Vec::new(),
                });
                // 回环边不参与门控与拓扑依赖：它只会被调度器在运行期识别为“重跑请求”。
                continue;
            }
            if let Some(accepted) = target.module.control.accepts.as_deref() {
                if !accepted.is_empty() && !accepted.contains(&signal) {
                    errors.push(format!(
                        "边 {} 的控制信号 {} 未被目标模块 {} 接受",
                        edge.id, signal, target.module.reference
                    ));
                    continue;
                }
            }
            let gate = ControlEdge {
                edge_id: edge.id.clone(),
                source_node: edge.source_node.clone(),
                target_node: edge.target_node.clone(),
                signal: signal.as_str().to_string(),
                key: edge.label.clone(),
            };
            control_incoming
                .entry(edge.target_node.clone())
                .or_default()
                .push(gate.clone());
            control_outgoing
                .entry(edge.source_node.clone())
                .or_default()
                .push(gate);
            successors
                .entry(edge.source_node.clone())
                .or_default()
                .push(edge.target_node.clone());
            continue;
        }

        if edge.kind != BindingKind::Data.as_str() {
            errors.push(format!(
                "边 {} 的类型 {:?} 在 Phase 1 不支持（仅 data/control/config）",
                edge.id, edge.kind
            ));
            continue;
        }
        if source.module.is_config_provider || target.module.is_config_provider {
            errors.push(format!(
                "data 边 {} 不能连接配置模块（配置模块仅通过 config 边提供配置）",
                edge.id
            ));
            continue;
        }
        let Some(output) = source.module.contract.output(source_port) else {
            errors.push(format!(
                "边 {} 引用了源模块 {} 未声明的输出端口 {}",
                edge.id, source.module.reference, source_port
            ));
            continue;
        };
        let Some(input) = target.module.contract.input(&edge.target_port) else {
            errors.push(format!(
                "边 {} 引用了目标模块 {} 未声明的输入端口 {}",
                edge.id, target.module.reference, edge.target_port
            ));
            continue;
        };
        if !types_compatible(output, input) {
            errors.push(format!(
                "边 {} 的端口类型不兼容：{}:{} → {}:{}",
                edge.id,
                output.id,
                output.data_type.as_str(),
                input.id,
                input.data_type.as_str()
            ));
            continue;
        }
        if !occupied_targets.insert((edge.target_node.clone(), edge.target_port.clone())) {
            errors.push(format!(
                "每个输入端口只允许一条 data 边；节点 {} 的端口 {} 重复绑定",
                edge.target_node, edge.target_port
            ));
            continue;
        }
        incoming
            .entry(edge.target_node.clone())
            .or_default()
            .push(edge.clone());
        outgoing
            .entry(edge.source_node.clone())
            .or_default()
            .push(edge.clone());
        data_successors
            .entry(edge.source_node.clone())
            .or_default()
            .push(edge.target_node.clone());
        data_predecessors
            .entry(edge.target_node.clone())
            .or_default()
            .push(edge.source_node.clone());
        successors
            .entry(edge.source_node.clone())
            .or_default()
            .push(edge.target_node.clone());
    }

    for (id, node) in &mut nodes {
        let edges = outgoing.get(id).map(Vec::as_slice).unwrap_or_default();
        if let Err(message) = crate::gateway_policy::resolve_agent_delivery(node, edges) {
            errors.push(format!("节点 {id}：{message}"));
        }
    }

    // 3) 必填输入检查（Phase 0 无字面量绑定，必须有入边）；配置输入按 config 边检查。
    for (node_id, node) in &nodes {
        for port in &node.module.contract.inputs {
            if port.required
                && !options.allow_unbound_required_inputs
                && !occupied_targets.contains(&(node_id.clone(), port.id.clone()))
            {
                errors.push(format!(
                    "节点 {node_id} 的必填输入端口 {} 没有连接",
                    port.id
                ));
            }
        }
        for config_input in &node.module.config_inputs {
            if config_input.required
                && !config_incoming.get(node_id).is_some_and(|bindings| {
                    bindings
                        .iter()
                        .any(|binding| binding.config_input_id == config_input.id)
                })
            {
                errors.push(format!(
                    "节点 {node_id} 的必填 config input {} 没有绑定配置模块",
                    config_input.id
                ));
            }
        }
    }

    // 4) 环检测（Kahn，data + control 边一同参与，保证控制信号先于分支执行）。
    // 静态配置模块不进入调度，也不参与调度拓扑。
    let executable: BTreeSet<String> = nodes
        .iter()
        .filter(|(_, node)| !node.module.is_config_provider)
        .map(|(id, _)| id.clone())
        .collect();
    let mut indegree: BTreeMap<String, usize> = executable
        .iter()
        .map(|id| {
            (
                id.clone(),
                incoming.get(id).map(Vec::len).unwrap_or(0)
                    + control_incoming.get(id).map(Vec::len).unwrap_or(0),
            )
        })
        .collect();
    let mut queue: VecDeque<String> = indegree
        .iter()
        .filter(|(_, degree)| **degree == 0)
        .map(|(id, _)| id.clone())
        .collect();
    let mut order: Vec<String> = Vec::new();
    while let Some(id) = queue.pop_front() {
        order.push(id.clone());
        for target in successors.get(&id).into_iter().flatten() {
            if let Some(degree) = indegree.get_mut(target) {
                *degree -= 1;
                if *degree == 0 {
                    queue.push_back(target.clone());
                }
            }
        }
    }
    if order.len() != executable.len() {
        let remaining: Vec<&String> = indegree
            .iter()
            .filter(|(_, degree)| **degree > 0)
            .map(|(id, _)| id)
            .collect();
        errors.push(format!(
            "工作流存在环（或环上的节点无法排序）：{}",
            remaining
                .iter()
                .map(|id| id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    // 5) 回环作用域：目标节点的 data 后继 ∩ 源节点的 data 前驱（不含源节点），按拓扑序。
    if order.len() == executable.len() {
        let order_index: BTreeMap<&str, usize> = order
            .iter()
            .enumerate()
            .map(|(index, id)| (id.as_str(), index))
            .collect();
        for loop_edge in &mut loop_edges {
            let descendants = reachable(&data_successors, &loop_edge.target_node);
            let ancestors = reachable(&data_predecessors, &loop_edge.source_node);
            let mut scope: Vec<String> = descendants
                .intersection(&ancestors)
                .filter(|id| *id != &loop_edge.source_node)
                .cloned()
                .collect();
            scope.sort_by_key(|id| order_index.get(id.as_str()).copied().unwrap_or(usize::MAX));
            if scope.is_empty() {
                errors.push(format!(
                    "回环边 {} 的作用域为空：目标节点 {} 必须是源节点 {} 的 data 上游",
                    loop_edge.edge_id, loop_edge.target_node, loop_edge.source_node
                ));
            }
            loop_edge.scope = scope;
        }
    }

    if !errors.is_empty() {
        return Err(RuntimeError::InvalidWorkflow(errors.join("\n")));
    }

    Ok(ResolvedWorkflow {
        document,
        nodes,
        order,
        incoming,
        outgoing,
        control_incoming,
        control_outgoing,
        config_incoming,
        loop_edges,
        max_parallel,
        warnings,
    })
}

/// 从 `start` 出发沿邻接表可达的节点集合（包含 start）。
fn reachable(adjacency: &BTreeMap<String, Vec<String>>, start: &str) -> BTreeSet<String> {
    let mut visited: BTreeSet<String> = BTreeSet::new();
    let mut stack: Vec<String> = vec![start.to_string()];
    while let Some(current) = stack.pop() {
        if !visited.insert(current.clone()) {
            continue;
        }
        if let Some(next) = adjacency.get(&current) {
            for target in next {
                if !visited.contains(target) {
                    stack.push(target.clone());
                }
            }
        }
    }
    visited
}

fn resolve_module(entry: &crate::registry::ModuleEntry) -> ResolvedModule {
    let meta: &ModuleMeta = &entry.meta;
    ResolvedModule {
        reference: entry.reference.clone(),
        module_type: meta.module_type.as_str().to_string(),
        display: entry.display.clone(),
        contract: PortContract {
            inputs: meta.contract.ports.inputs.clone(),
            outputs: meta.contract.ports.outputs.clone(),
        },
        config_inputs: meta.contract.config_inputs.clone().unwrap_or_default(),
        control: meta.contract.control.clone().unwrap_or_default(),
        limits: meta.limits.clone().unwrap_or_default(),
        ui: meta.ui.clone().unwrap_or_default(),
        port_defaults: {
            // 注册默认值：单输出端口 `config` 的对象默认值视为配置字段集合，
            // 其余输出端口按端口 ID 作为字段名。
            let mut defaults = BTreeMap::new();
            for port in &meta.contract.ports.outputs {
                let Some(value) = port.default_value.clone() else {
                    continue;
                };
                if port.id == "config" {
                    if let Value::Object(fields) = value {
                        defaults.extend(fields);
                        continue;
                    }
                }
                defaults.insert(port.id.clone(), value);
            }
            defaults
        },
        is_config_provider: meta.implementation.is_none(),
        cacheable: meta.cacheable,
        package_root: entry.root.clone(),
        implementation: meta.implementation.clone(),
    }
}

/// 配置解析链：注册默认（端口 `default`）→ 工作流共享配置 → 节点局部覆写。
/// 返回提供给下游 config input 的最终 JSON 对象。
pub fn effective_provider_config(
    module: &ResolvedModule,
    node_config: &Value,
    shared: &BTreeMap<String, Value>,
) -> Value {
    let mut effective = module.port_defaults.clone();
    if let Some(shared) = shared
        .get(&module.reference.to_string())
        .and_then(Value::as_object)
    {
        for (key, value) in shared {
            effective.insert(key.clone(), value.clone());
        }
    }
    if let Some(local) = node_config.as_object() {
        for (key, value) in local {
            effective.insert(key.clone(), value.clone());
        }
    }
    Value::Object(effective.into_iter().collect())
}

/// 端口类型兼容：Phase 0 要求类型一致；integer → float 允许隐式提升。
fn types_compatible(source: &Port, target: &Port) -> bool {
    if source.dimension != target.dimension {
        return false;
    }
    if source.custom_type.is_some() || target.custom_type.is_some() {
        return source.custom_type.is_some() && source.custom_type == target.custom_type;
    }
    if source.data_type == DataType::Custom || target.data_type == DataType::Custom {
        return false;
    }
    if source.data_type == target.data_type {
        return true;
    }
    matches!(
        (&source.data_type, &target.data_type),
        (DataType::Integer, DataType::Float)
    )
}

/// 维度是否单值（运行期输出数量校验用）。
pub fn is_single(dimension: Dimension) -> bool {
    dimension == Dimension::Single
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::{ExtensionSource, PackageRecord};
    use std::path::PathBuf;

    fn registry() -> Registry {
        let manifest =
            kemo_contracts::manifest::PackageManifest::from_json_str(MANIFEST).expect("manifest");
        let record = PackageRecord {
            manifest,
            manifest_path: PathBuf::from("C:/tmp/kemo.manifest.json"),
            root: PathBuf::from("C:/tmp"),
            source: ExtensionSource::Builtin,
            warnings: Vec::new(),
        };
        Registry::from_packages(vec![record], Vec::new())
    }

    const MANIFEST: &str = r#"{
      "schema_version": 1,
      "id": "kemo.test.text",
      "version": "1.0.0",
      "display": { "name": "测试文本包" },
      "compat": { "kemo": ">=0.1.0" },
      "contributions": [
        {
          "kind": "executor", "id": "js",
          "languages": ["javascript"],
          "transport": "process",
          "entry": "executor.js",
          "protocol": "kemo.contracts/executor/v1"
        },
        {
          "kind": "module", "id": "source", "module_type": "text_source",
          "contract": {
            "ports": {
              "inputs": [],
              "outputs": [{ "id": "text", "data_type": "string", "dimension": "single" }]
            }
          },
          "implementation": { "type": "executor", "executor": "kemo.test.text/js", "entry": "source.js" }
        },
        {
          "kind": "module", "id": "upper", "module_type": "text_transform",
          "contract": {
            "ports": {
              "inputs": [{ "id": "text", "data_type": "string", "dimension": "single", "required": true }],
              "outputs": [{ "id": "text", "data_type": "string", "dimension": "single" }]
            }
          },
          "implementation": { "type": "executor", "executor": "kemo.test.text/js", "entry": "run.js" }
        },
        {
          "kind": "module", "id": "router", "module_type": "decision",
          "contract": {
            "ports": { "inputs": [], "outputs": [] },
            "control": { "emits": ["route"] }
          },
          "implementation": { "type": "executor", "executor": "kemo.test.text/js", "entry": "router.js" }
        },
        {
          "kind": "module", "id": "gate", "module_type": "decision",
          "contract": {
            "ports": {
              "inputs": [{ "id": "text", "data_type": "string", "dimension": "single", "required": true }],
              "outputs": []
            },
            "control": { "emits": ["route"] }
          },
          "implementation": { "type": "executor", "executor": "kemo.test.text/js", "entry": "gate.js" }
        },
        {
          "kind": "module", "id": "prompt", "module_type": "prompt",
          "contract": {
            "ports": {
              "inputs": [],
              "outputs": [
                { "id": "system_prompt", "data_type": "string", "dimension": "single", "default": "默认提示" },
                { "id": "temperature", "data_type": "float", "dimension": "single", "default": 0.7 }
              ]
            }
          }
        }
      ]
    }"#;

    fn node_with(id: &str, module_ref: &str) -> WorkflowNode {
        WorkflowNode {
            id: id.to_string(),
            kind: "module".to_string(),
            label: None,
            position: NodePosition::default(),
            config: Value::Object(Default::default()),
            module: Some(module_ref.parse().unwrap()),
        }
    }

    fn node(id: &str) -> WorkflowNode {
        node_with(id, "kemo.test.text/upper")
    }

    fn doc(nodes: Vec<WorkflowNode>, edges: Vec<WorkflowEdge>) -> WorkflowDocument {
        WorkflowDocument {
            schema_version: 1,
            id: "wf_test".to_string(),
            name: "测试".to_string(),
            description: None,
            revision: 1,
            created_at: None,
            updated_at: None,
            nodes,
            edges,
            metadata: BTreeMap::new(),
            shared_config: BTreeMap::new(),
        }
    }

    #[test]
    fn parses_workflow_max_parallel_from_metadata() {
        let mut workflow = doc(vec![node_with("n0", "kemo.test.text/source")], vec![]);
        workflow.metadata.insert(
            "limits".to_string(),
            serde_json::json!({ "max_parallel": 2 }),
        );
        let resolved = resolve(workflow, &registry()).expect("resolve");
        assert_eq!(resolved.max_parallel, Some(2));

        let mut invalid = doc(vec![node_with("n0", "kemo.test.text/source")], vec![]);
        invalid.metadata.insert(
            "limits".to_string(),
            serde_json::json!({ "max_parallel": 0 }),
        );
        let error = resolve(invalid, &registry()).expect_err("max_parallel 越界必须报错");
        assert!(
            format!("{error}").contains("max_parallel"),
            "意外错误：{error}"
        );
    }

    #[test]
    fn agent_delivery_checks_legacy_and_explicit_modes_without_mutating_the_registry() {
        let registry = Registry::load_roots(&[crate::discovery::ExtensionRoot {
            path: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../extensions/builtin"),
            source: ExtensionSource::Builtin,
        }]);
        let agent = "kemo.builtin.kemo-gateway/gateway_agent";
        let graph = |config: Value, port: &str| {
            let mut producer = node_with("producer", agent);
            producer.config = config;
            let mut edges = vec![];
            if !port.is_empty() {
                edges.push(serde_json::from_value(serde_json::json!({
                    "id": "delivery", "source": "producer", "source_port": port,
                    "target": "consumer", "target_port": if port == "files" { "sources" } else { "source" }
                })).unwrap());
            }
            resolve_with_options(
                doc(vec![producer, node_with("consumer", agent)], edges),
                &registry,
                ResolveOptions {
                    allow_unbound_required_inputs: true,
                },
            )
        };
        let named = graph(serde_json::json!({"output_file":"调研"}), "file").unwrap();
        assert!(
            named.nodes["producer"]
                .module
                .contract
                .output("file")
                .unwrap()
                .required
        );
        let auto = serde_json::json!({"delivery":"auto","output_file":"旧名称"});
        assert!(graph(auto.clone(), "file").is_err());
        assert!(graph(serde_json::json!({"delivery":"text"}), "files").is_err());
        assert!(graph(serde_json::json!({}), "file").is_err());
        assert!(graph(serde_json::json!({"delivery":"named"}), "").is_err());
        for port in ["files", ""] {
            let run = graph(auto.clone(), port).unwrap();
            let contract = &run.nodes["producer"].module.contract;
            assert_eq!(contract.output("files").unwrap().required, !port.is_empty());
            assert!(!contract.output("file").unwrap().required);
        }
    }

    #[test]
    fn resolves_linear_workflow() {
        let edge = WorkflowEdge {
            id: "e1".to_string(),
            source_node: "n0".to_string(),
            source_port: Some("text".to_string()),
            target_node: "n1".to_string(),
            target_port: "text".to_string(),
            kind: "data".to_string(),
            label: None,
            loop_policy: None,
        };
        let resolved = resolve(
            doc(
                vec![node_with("n0", "kemo.test.text/source"), node("n1")],
                vec![edge],
            ),
            &registry(),
        )
        .expect("resolve");
        assert_eq!(resolved.order, vec!["n0".to_string(), "n1".to_string()]);
        assert_eq!(resolved.entry_nodes(), vec!["n0".to_string()]);
        let module = &resolved.nodes["n1"].module;
        assert_eq!(module.module_type, "text_transform");
        assert_eq!(
            module.contract.input("text").unwrap().data_type.as_str(),
            "string"
        );
    }

    #[test]
    fn resolves_control_edges_and_enforces_topology() {
        let data_edge = WorkflowEdge {
            id: "e1".to_string(),
            source_node: "n0".to_string(),
            source_port: Some("text".to_string()),
            target_node: "n2".to_string(),
            target_port: "text".to_string(),
            kind: "data".to_string(),
            label: None,
            loop_policy: None,
        };
        let control_edge = WorkflowEdge {
            id: "c1".to_string(),
            source_node: "n1".to_string(),
            source_port: Some("route".to_string()),
            target_node: "n2".to_string(),
            target_port: "control".to_string(),
            kind: "control".to_string(),
            label: Some("left".to_string()),
            loop_policy: None,
        };
        let resolved = resolve(
            doc(
                vec![
                    node_with("n0", "kemo.test.text/source"),
                    node_with("n1", "kemo.test.text/router"),
                    node("n2"),
                ],
                vec![data_edge, control_edge],
            ),
            &registry(),
        )
        .expect("resolve");
        // 控制边参与拓扑：路由节点必须先于被门控节点执行。
        let n1_index = resolved.order.iter().position(|id| id == "n1").unwrap();
        let n2_index = resolved.order.iter().position(|id| id == "n2").unwrap();
        assert!(n1_index < n2_index);
        let gates = &resolved.control_incoming["n2"];
        assert_eq!(gates.len(), 1);
        assert_eq!(gates[0].signal, "route");
        assert_eq!(gates[0].key.as_deref(), Some("left"));
    }

    #[test]
    fn rejects_control_edge_with_undeclared_signal() {
        let bad_edge = WorkflowEdge {
            id: "c1".to_string(),
            source_node: "n0".to_string(),
            source_port: Some("route".to_string()),
            target_node: "n1".to_string(),
            target_port: "control".to_string(),
            kind: "control".to_string(),
            label: None,
            loop_policy: None,
        };
        let error = resolve(
            doc(
                vec![node_with("n0", "kemo.test.text/source"), node("n1")],
                vec![bad_edge],
            ),
            &registry(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("control.emits"), "{error}");
    }

    #[test]
    fn rejects_missing_required_input() {
        let error = resolve(doc(vec![node("n1")], vec![]), &registry()).unwrap_err();
        let message = error.to_string();
        assert!(message.contains("必填输入端口 text 没有连接"), "{message}");
    }

    #[test]
    fn rejects_cycles() {
        let make = |id: &str, source: &str, target: &str| WorkflowEdge {
            id: id.to_string(),
            source_node: source.to_string(),
            source_port: Some("text".to_string()),
            target_node: target.to_string(),
            target_port: "text".to_string(),
            kind: "data".to_string(),
            label: None,
            loop_policy: None,
        };
        let document = doc(
            vec![node("a"), node("b")],
            vec![make("e1", "a", "b"), make("e2", "b", "a")],
        );
        let error = resolve(document, &registry()).unwrap_err().to_string();
        assert!(error.contains("存在环"), "{error}");
    }

    #[test]
    fn rejects_unknown_module() {
        let mut unknown = node("n1");
        unknown.module = Some("kemo.test.text/nope".parse().unwrap());
        let error = resolve(doc(vec![unknown], vec![]), &registry())
            .unwrap_err()
            .to_string();
        assert!(error.contains("未注册"), "{error}");
    }

    #[test]
    fn port_compatibility_rules() {
        let source = Port {
            id: "value".into(),
            data_type: DataType::Integer,
            dimension: Dimension::Single,
            ..Port::default()
        };
        let text = Port {
            id: "text".into(),
            data_type: DataType::String,
            dimension: Dimension::Single,
            required: true,
            ..Port::default()
        };
        assert!(!types_compatible(&source, &text));
        let promoted = Port {
            data_type: DataType::Float,
            ..source.clone()
        };
        assert!(types_compatible(&source, &promoted));
        let list = Port {
            dimension: Dimension::List,
            ..text.clone()
        };
        assert!(!types_compatible(&text, &list));
    }

    fn edge(
        id: &str,
        source: (&str, &str),
        target: (&str, &str),
        kind: &str,
        label: Option<&str>,
        loop_policy: Option<LoopPolicy>,
    ) -> WorkflowEdge {
        WorkflowEdge {
            id: id.to_string(),
            source_node: source.0.to_string(),
            source_port: Some(source.1.to_string()),
            target_node: target.0.to_string(),
            target_port: target.1.to_string(),
            kind: kind.to_string(),
            label: label.map(str::to_string),
            loop_policy,
        }
    }

    #[test]
    fn resolves_loop_edge_and_computes_scope() {
        let data = edge("e1", ("n0", "text"), ("n1", "text"), "data", None, None);
        let data2 = edge("e2", ("n1", "text"), ("n2", "text"), "data", None, None);
        let control = edge(
            "c1",
            ("n2", "route"),
            ("n1", "control"),
            "control",
            Some("retry"),
            Some(LoopPolicy { max_iterations: 3 }),
        );
        let resolved = resolve(
            doc(
                vec![
                    node_with("n0", "kemo.test.text/source"),
                    node("n1"),
                    node_with("n2", "kemo.test.text/gate"),
                ],
                vec![data, data2, control],
            ),
            &registry(),
        )
        .expect("resolve");
        assert_eq!(resolved.loop_edges.len(), 1);
        let loop_edge = &resolved.loop_edges[0];
        assert_eq!(loop_edge.edge_id, "c1");
        assert_eq!(loop_edge.source_node, "n2");
        assert_eq!(loop_edge.target_node, "n1");
        assert_eq!(loop_edge.signal, "route");
        assert_eq!(loop_edge.key.as_deref(), Some("retry"));
        assert_eq!(loop_edge.max_iterations, 3);
        assert_eq!(loop_edge.scope, vec!["n1".to_string()]);
        // 回环边不是门控边，不进入 control_incoming。
        assert!(!resolved.control_incoming.contains_key("n1"));
    }

    #[test]
    fn rejects_loop_on_data_edge() {
        let bad = edge(
            "e1",
            ("n0", "text"),
            ("n1", "text"),
            "data",
            None,
            Some(LoopPolicy { max_iterations: 2 }),
        );
        let error = resolve(
            doc(
                vec![node_with("n0", "kemo.test.text/source"), node("n1")],
                vec![bad],
            ),
            &registry(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("必须是 control 边"), "{error}");
    }

    #[test]
    fn rejects_loop_budget_out_of_range() {
        let bad = edge(
            "c1",
            ("n1", "route"),
            ("n0", "control"),
            "control",
            None,
            Some(LoopPolicy { max_iterations: 0 }),
        );
        let error = resolve(
            doc(
                vec![
                    node_with("n0", "kemo.test.text/source"),
                    node_with("n1", "kemo.test.text/router"),
                ],
                vec![bad],
            ),
            &registry(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("max_iterations"), "{error}");
    }

    #[test]
    fn rejects_loop_with_empty_scope() {
        let bad = edge(
            "c1",
            ("n1", "route"),
            ("n1", "control"),
            "control",
            None,
            Some(LoopPolicy { max_iterations: 2 }),
        );
        let error = resolve(
            doc(
                vec![
                    node_with("n0", "kemo.test.text/source"),
                    node_with("n1", "kemo.test.text/router"),
                ],
                vec![bad],
            ),
            &registry(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("作用域为空"), "{error}");
    }

    #[test]
    fn loop_scope_is_checked_when_config_provider_is_present() {
        let data = edge("e1", ("n0", "text"), ("n1", "text"), "data", None, None);
        let data2 = edge("e2", ("n1", "text"), ("n2", "text"), "data", None, None);
        let control = edge(
            "c1",
            ("n2", "route"),
            ("n1", "control"),
            "control",
            Some("retry"),
            Some(LoopPolicy { max_iterations: 3 }),
        );
        let resolved = resolve(
            doc(
                vec![
                    node_with("n0", "kemo.test.text/source"),
                    node("n1"),
                    node_with("n2", "kemo.test.text/gate"),
                    node_with("p", "kemo.test.text/prompt"),
                ],
                vec![data, data2, control],
            ),
            &registry(),
        )
        .expect("配置模块不应跳过回环作用域计算");
        assert_eq!(resolved.loop_edges[0].scope, vec!["n1".to_string()]);
    }

    #[test]
    fn rejects_empty_loop_scope_when_config_provider_is_present() {
        let bad = edge(
            "c1",
            ("n1", "route"),
            ("n1", "control"),
            "control",
            None,
            Some(LoopPolicy { max_iterations: 2 }),
        );
        let error = resolve(
            doc(
                vec![
                    node_with("n0", "kemo.test.text/source"),
                    node_with("n1", "kemo.test.text/gate"),
                    node_with("p", "kemo.test.text/prompt"),
                ],
                vec![bad],
            ),
            &registry(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("作用域为空"), "{error}");
    }

    #[test]
    fn resolves_shared_config_chain() {
        use serde_json::json;
        let mut document = doc(vec![node_with("p", "kemo.test.text/prompt")], vec![]);
        document.shared_config.insert(
            "kemo.test.text/prompt".to_string(),
            json!({ "temperature": 0.2 }),
        );
        let resolved = resolve(document, &registry()).expect("resolve");
        let provider = &resolved.nodes["p"];
        assert!(provider.module.is_config_provider);
        assert_eq!(
            provider.module.port_defaults["system_prompt"],
            json!("默认提示")
        );
        let effective = effective_provider_config(
            &provider.module,
            &provider.definition.config,
            &resolved.document.shared_config,
        );
        // 注册默认被共享配置覆盖，节点局部覆写优先于共享配置。
        assert_eq!(effective["system_prompt"], json!("默认提示"));
        assert_eq!(effective["temperature"], json!(0.2));

        let mut overridden = provider.definition.clone();
        overridden.config = json!({ "temperature": 0.9 });
        let effective = effective_provider_config(
            &provider.module,
            &overridden.config,
            &resolved.document.shared_config,
        );
        assert_eq!(effective["temperature"], json!(0.9));
    }

    #[test]
    fn rejects_non_object_shared_config_and_warns_unknown_keys() {
        use serde_json::json;
        let mut document = doc(vec![node_with("p", "kemo.test.text/prompt")], vec![]);
        document
            .shared_config
            .insert("kemo.test.text/prompt".to_string(), json!("坏值"));
        let error = resolve(document, &registry()).unwrap_err().to_string();
        assert!(error.contains("必须是 JSON object"), "{error}");

        let mut document = doc(vec![node_with("p", "kemo.test.text/prompt")], vec![]);
        document
            .shared_config
            .insert("kemo.test.text/nope".to_string(), json!({}));
        let resolved = resolve(document, &registry()).expect("resolve");
        assert!(resolved
            .warnings
            .iter()
            .any(|warning| warning.contains("未匹配到工作流中的配置模块")));
    }
}
