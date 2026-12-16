//! 注册包清单契约（镜像 `schemas/v1/manifest.schema.json` + `common.schema.json`）。
//!
//! 一个扩展目录 = 一个包，包内 `contributions` 声明全部可注册能力。
//! 未知的贡献类型/k 枚举值一律**降级为告警**，不阻断加载（契约演进要求）。

use std::collections::{BTreeMap, BTreeSet};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::data::{ControlSignal, Port};
use crate::ids::{ContributionId, PackageId, QualifiedRef, SemVer, VersionRange};
use crate::ui::{MountPoint, UiCapability, UiMount, UiMountKind};
use crate::{
    EXCLUSIVE_GATEWAY_ADAPTER, EXCLUSIVE_GATEWAY_PACKAGE, EXCLUSIVE_GATEWAY_PROTOCOL,
    EXECUTOR_PROTOCOL, MANIFEST_SCHEMA_VERSION, UI_BRIDGE_PROTOCOL,
};

/// 单模块端口上限。
pub const MAX_PORTS_PER_DIRECTION: usize = 64;
/// 单模块配置输入上限。
pub const MAX_CONFIG_INPUTS: usize = 8;
/// 单贡献 UI 挂载上限。
pub const MAX_UI_MOUNTS: usize = 16;

kemo_string_enum!(
    /// 贡献类型。
    ContributionKind {
        Module => "module",
        Executor => "executor",
        Script => "script",
        AgentRuntime => "agent_runtime",
        Model => "model",
        ApiAdapter => "api_adapter",
        UiComponent => "ui_component",
    }
);

kemo_string_enum!(
    /// 基础模块类型（框架原生 9 类）。
    ModuleType {
        Input => "input",
        Agent => "agent",
        Script => "script",
        Prompt => "prompt",
        ApiConfig => "api_config",
        CustomConfig => "custom_config",
        Output => "output",
        Decision => "decision",
        Subworkflow => "subworkflow",
    }
);

kemo_string_enum!(
    /// 声明式权限；宿主按安装来源与运行策略裁决，声明不等于授权。
    Permission {
        WorkspaceRead => "workspace.read",
        WorkspaceWrite => "workspace.write",
        FsRead => "fs.read",
        FsWrite => "fs.write",
        Network => "network",
        ProcessSpawn => "process.spawn",
        SecretsRead => "secrets.read",
        ToolsInvoke => "tools.invoke",
        DeviceAccess => "device.access",
        ControlFlow => "control.flow",
        AssetsWrite => "assets.write",
    }
);

kemo_string_enum!(
    /// 配置积木可接受的模块类型。
    ConfigInputType {
        Prompt => "prompt",
        ApiConfig => "api_config",
        CustomConfig => "custom_config",
    }
);

/// 展示信息。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Display {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
}

impl Display {
    fn validate(&self) -> Vec<String> {
        let mut issues = Vec::new();
        if self.name.trim().is_empty() || self.name.chars().count() > 80 {
            issues.push("display.name 长度必须在 1..=80".to_string());
        }
        if let Some(description) = &self.description {
            if description.chars().count() > 500 {
                issues.push("display.description 超过 500 字符".to_string());
            }
        }
        if let Some(icon) = &self.icon {
            if icon.chars().count() > 120 {
                issues.push("display.icon 超过 120 字符".to_string());
            }
        }
        if let Some(category) = &self.category {
            if category.chars().count() > 60 {
                issues.push("display.category 超过 60 字符".to_string());
            }
        }
        if let Some(tags) = &self.tags {
            if tags.len() > 20 {
                issues.push("display.tags 超过 20 个".to_string());
            }
            for tag in tags {
                if tag.chars().count() > 40 {
                    issues.push(format!("display.tags 项 {tag:?} 超过 40 字符"));
                }
            }
        }
        issues
    }
}

/// 框架兼容范围。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Compat {
    pub kemo: VersionRange,
}

/// 包依赖。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dependency {
    #[serde(rename = "ref")]
    pub reference: QualifiedRef,
    pub version: VersionRange,
    #[serde(default)]
    pub optional: bool,
}

/// GPU 资源声明。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GpuEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vram_mb: Option<u64>,
}

/// 资源信封（声明式上限；由宿主强制）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ResourceEnvelope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_millicores: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gpu: Option<GpuEnvelope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slots: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive: Option<Vec<String>>,
}

/// 模块端口组。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ports {
    pub inputs: Vec<Port>,
    pub outputs: Vec<Port>,
}

/// 配置输入声明（配置积木接入点）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigInput {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub module_type: ConfigInputType,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub multiple: bool,
}

/// 控制契约。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ControlContract {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepts: Option<Vec<ControlSignal>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emits: Option<Vec<ControlSignal>>,
}

/// 模块契约。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModuleContract {
    pub ports: Ports,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_inputs: Option<Vec<ConfigInput>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control: Option<ControlContract>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction: Option<Value>,
}

/// 实现声明。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Implementation {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script: Option<QualifiedRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<QualifiedRef>,
    /// 可选运行器只允许通过清单中的名称选择，节点不能自行指定入口。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub runtime_choices: BTreeMap<String, QualifiedRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<QualifiedRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<SemVer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_nodes: Option<u64>,
}

impl Implementation {
    pub fn selected_runtime(&self, config: &Value) -> Result<Option<&QualifiedRef>, &'static str> {
        if !self.runtime_choices.is_empty() {
            if let Some(choice) = config.get("agent") {
                return choice
                    .as_str()
                    .and_then(|id| self.runtime_choices.get(id))
                    .map(Some)
                    .ok_or("请选择已注册的智能体");
            }
        }
        Ok(self.runtime.as_ref())
    }
}

/// 执行限制。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Limits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_input_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_artifacts: Option<u64>,
    /// 可重试错误的最大重试次数（Phase 2 故障恢复）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
    /// 同一模块（QualifiedRef）在宿主内允许的最大并发执行数（Phase 2 资源调度）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrency: Option<u32>,
}

/// 模块贡献的完整字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModuleMeta {
    pub module_type: ModuleType,
    pub contract: ModuleContract,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implementation: Option<Implementation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Vec<UiMount>>,
    /// 节点级缓存开关（默认 false）。
    ///
    /// 开启后内核以「模块包版本 + 节点配置 + 配置输入 + 数据输入」计算
    /// 内容指纹，命中时直接复用上一次成功执行的输出与产物，
    /// 不再启动执行器。
    #[serde(default, skip_serializing_if = "is_false")]
    pub cacheable: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// 执行器贡献字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExecutorMeta {
    pub languages: Vec<String>,
    pub transport: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<Value>,
}

/// 脚本贡献字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScriptMeta {
    pub language: String,
    pub entry: String,
    pub executor: QualifiedRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Vec<UiMount>>,
}

/// Agent Runtime 贡献字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentRuntimeMeta {
    pub execution: ExecutorExecution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Vec<UiMount>>,
}

/// 执行入口。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExecutorExecution {
    pub executor: QualifiedRef,
    pub entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
}

/// 模型贡献字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelMeta {
    pub provider: String,
    pub model: String,
    /// KEMO Gateway 独占模式：官方包内的模型贡献仅为声明性元数据，
    /// 不进入宿主动态目录（目录以网关 `/model/models` 为准）。
    #[serde(default, skip_serializing_if = "is_false")]
    pub declarative_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modalities: Option<Modalities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_refs: Option<Vec<SecretRefDecl>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Vec<UiMount>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Modalities {
    pub input: Vec<String>,
    pub output: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecretRefDecl {
    pub id: String,
    #[serde(default = "default_true")]
    pub required: bool,
}

fn default_true() -> bool {
    true
}

/// API 适配器贡献字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiAdapterMeta {
    pub protocol: String,
    pub execution: ApiAdapterExecution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui: Option<Vec<UiMount>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiAdapterExecution {
    pub executor: QualifiedRef,
    pub entry: String,
}

/// UI 组件贡献字段。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UiComponentContribution {
    pub entry: String,
    pub mounts: Vec<MountPoint>,
    pub bridge: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub props_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<UiCapability>>,
}

/// 清单中的一条贡献。类型专属字段保存在 [`Contribution::extra`]，按需解析为具体 meta。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Contribution {
    pub kind: ContributionKind,
    pub id: ContributionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<Display>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl Contribution {
    /// 取任意扩展字段。
    pub fn field(&self, name: &str) -> Option<&Value> {
        self.extra.get(name)
    }

    fn parse_meta<T: DeserializeOwned>(&self) -> Result<Option<T>, ManifestError> {
        if self.extra.is_empty() {
            return Ok(None);
        }
        let value = Value::Object(self.extra.clone());
        serde_json::from_value(value)
            .map(Some)
            .map_err(|error| ManifestError::InvalidField {
                contribution: self.id.clone(),
                kind: self.kind.as_str().to_string(),
                field: "contribution".to_string(),
                problem: error.to_string(),
            })
    }

    /// 模块贡献字段（仅 `kind=module`）。
    pub fn module_meta(&self) -> Result<Option<ModuleMeta>, ManifestError> {
        self.parse_meta()
    }

    /// 执行器贡献字段。
    pub fn executor_meta(&self) -> Result<Option<ExecutorMeta>, ManifestError> {
        self.parse_meta()
    }

    /// 脚本贡献字段。
    pub fn script_meta(&self) -> Result<Option<ScriptMeta>, ManifestError> {
        self.parse_meta()
    }

    /// Agent Runtime 贡献字段。
    pub fn agent_runtime_meta(&self) -> Result<Option<AgentRuntimeMeta>, ManifestError> {
        self.parse_meta()
    }

    /// 模型贡献字段。
    pub fn model_meta(&self) -> Result<Option<ModelMeta>, ManifestError> {
        self.parse_meta()
    }

    /// API 适配器贡献字段。
    pub fn api_adapter_meta(&self) -> Result<Option<ApiAdapterMeta>, ManifestError> {
        self.parse_meta()
    }

    /// UI 组件贡献字段。
    pub fn ui_component_meta(&self) -> Result<Option<UiComponentContribution>, ManifestError> {
        self.parse_meta()
    }
}

/// 语义校验产生的告警（不阻断加载）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestWarning {
    pub contribution: Option<ContributionId>,
    pub message: String,
}

impl ManifestWarning {
    fn new(contribution: Option<&Contribution>, message: impl Into<String>) -> Self {
        Self {
            contribution: contribution.map(|c| c.id.clone()),
            message: message.into(),
        }
    }
}

/// 清单错误：出现即拒绝加载该包。
#[derive(Debug, thiserror::Error)]
pub enum ManifestError {
    #[error("manifest JSON 解析失败: {0}")]
    Json(#[from] serde_json::Error),
    #[error("manifest schema_version 必须为 {expected}（实际 {actual}）")]
    SchemaVersion { expected: u32, actual: u32 },
    #[error("包 {package} 的 display 不合法: {problems:?}")]
    InvalidDisplay {
        package: PackageId,
        problems: Vec<String>,
    },
    #[error("contributions 不能为空")]
    EmptyContributions,
    #[error("贡献 ID 重复: {0}")]
    DuplicateContribution(ContributionId),
    #[error("贡献 {contribution}（kind={kind}）不合法: {problem}")]
    InvalidField {
        contribution: ContributionId,
        kind: String,
        field: String,
        problem: String,
    },
    #[error("贡献 {contribution} 的端口不合法: {problems:?}")]
    InvalidPorts {
        contribution: ContributionId,
        problems: Vec<String>,
    },
    #[error("贡献 {contribution} 的 UI 挂载不合法: {problems:?}")]
    InvalidUiMount {
        contribution: ContributionId,
        problems: Vec<String>,
    },
}

/// 注册中心加载/校验策略。
///
/// contracts 不读取环境变量；由宿主把策略传入。默认策略关闭独占模式，
/// 以保持既有契约测试与开发工具的行为。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestPolicy {
    /// `true` 时进入 KEMO Gateway 独占模式：唯一允许的 api_adapter 协议为
    /// [`crate::EXCLUSIVE_GATEWAY_PROTOCOL`]，非官方包的 model 贡献被拒绝。
    pub gateway_only: bool,
}

/// 注册包清单。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackageManifest {
    pub schema_version: u32,
    pub id: PackageId,
    pub version: SemVer,
    pub display: Display,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compat: Option<Compat>,
    #[serde(default)]
    pub dependencies: Vec<Dependency>,
    #[serde(default)]
    pub permissions: Vec<Permission>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<ResourceEnvelope>,
    pub contributions: Vec<Contribution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

impl PackageManifest {
    /// 从 JSON 文本解析（不含语义校验）。
    pub fn from_json_str(raw: &str) -> Result<Self, ManifestError> {
        Ok(serde_json::from_str(raw)?)
    }

    /// 语义校验：错误拒绝加载；告警放行并进入注册中心（供 UI/CLI 展示）。
    ///
    /// 等价于 `validate_with_policy(&ManifestPolicy::default())`，仅供测试与
    /// 明确需要非独占语义的工具使用。
    pub fn validate(&self) -> Result<Vec<ManifestWarning>, ManifestError> {
        self.validate_with_policy(&ManifestPolicy::default())
    }

    /// 带策略的语义校验（生产路径使用）。
    pub fn validate_with_policy(
        &self,
        policy: &ManifestPolicy,
    ) -> Result<Vec<ManifestWarning>, ManifestError> {
        if self.schema_version != MANIFEST_SCHEMA_VERSION {
            return Err(ManifestError::SchemaVersion {
                expected: MANIFEST_SCHEMA_VERSION,
                actual: self.schema_version,
            });
        }
        let display_problems = self.display.validate();
        if !display_problems.is_empty() {
            return Err(ManifestError::InvalidDisplay {
                package: self.id.clone(),
                problems: display_problems,
            });
        }
        if self.contributions.is_empty() {
            return Err(ManifestError::EmptyContributions);
        }

        let mut seen: BTreeSet<&str> = BTreeSet::new();
        for contribution in &self.contributions {
            if !seen.insert(contribution.id.as_str()) {
                return Err(ManifestError::DuplicateContribution(
                    contribution.id.clone(),
                ));
            }
        }

        let mut warnings = Vec::new();
        for contribution in &self.contributions {
            match contribution.kind {
                ContributionKind::Module => {
                    let Some(meta) = contribution.module_meta()? else {
                        return Err(ManifestError::InvalidField {
                            contribution: contribution.id.clone(),
                            kind: contribution.kind.as_str().to_string(),
                            field: "contract".to_string(),
                            problem: "模块贡献缺少 contract".to_string(),
                        });
                    };
                    self.validate_module(contribution, &meta, &mut warnings)?;
                }
                ContributionKind::Executor => {
                    let meta = contribution.executor_meta()?.ok_or_else(|| {
                        ManifestError::InvalidField {
                            contribution: contribution.id.clone(),
                            kind: "executor".to_string(),
                            field: "languages".to_string(),
                            problem: "执行器贡献缺少必填字段".to_string(),
                        }
                    })?;
                    self.validate_executor(contribution, &meta, &mut warnings)?;
                }
                ContributionKind::Script => {
                    let meta =
                        contribution
                            .script_meta()?
                            .ok_or_else(|| ManifestError::InvalidField {
                                contribution: contribution.id.clone(),
                                kind: "script".to_string(),
                                field: "language".to_string(),
                                problem: "脚本贡献缺少必填字段".to_string(),
                            })?;
                    validate_script(contribution, &meta)?;
                }
                ContributionKind::AgentRuntime => {
                    let meta = contribution.agent_runtime_meta()?.ok_or_else(|| {
                        ManifestError::InvalidField {
                            contribution: contribution.id.clone(),
                            kind: "agent_runtime".to_string(),
                            field: "execution".to_string(),
                            problem: "Agent Runtime 贡献缺少 execution".to_string(),
                        }
                    })?;
                    validate_agent_runtime(contribution, &meta)?;
                }
                ContributionKind::Model => {
                    let meta =
                        contribution
                            .model_meta()?
                            .ok_or_else(|| ManifestError::InvalidField {
                                contribution: contribution.id.clone(),
                                kind: "model".to_string(),
                                field: "provider".to_string(),
                                problem: "模型贡献缺少 provider/model".to_string(),
                            })?;
                    validate_model(contribution, &meta, &mut warnings, self, policy)?;
                }
                ContributionKind::ApiAdapter => {
                    let meta = contribution.api_adapter_meta()?.ok_or_else(|| {
                        ManifestError::InvalidField {
                            contribution: contribution.id.clone(),
                            kind: "api_adapter".to_string(),
                            field: "protocol".to_string(),
                            problem: "API 适配器贡献缺少 protocol/execution".to_string(),
                        }
                    })?;
                    validate_api_adapter(contribution, &meta, policy)?;
                }
                ContributionKind::UiComponent => {
                    let meta = contribution.ui_component_meta()?.ok_or_else(|| {
                        ManifestError::InvalidField {
                            contribution: contribution.id.clone(),
                            kind: "ui_component".to_string(),
                            field: "entry".to_string(),
                            problem: "UI 组件贡献缺少 entry/mounts/bridge".to_string(),
                        }
                    })?;
                    validate_ui_component(contribution, &meta, &mut warnings)?;
                }
                ContributionKind::Other(_) => warnings.push(ManifestWarning::new(
                    Some(contribution),
                    "未知贡献类型，已降级忽略",
                )),
            }
        }

        for permission in &self.permissions {
            if !permission.is_known() {
                warnings.push(ManifestWarning::new(
                    None,
                    format!("未知权限声明 {:?}，已降级为不支持", permission.as_str()),
                ));
            }
        }

        Ok(warnings)
    }

    fn validate_module(
        &self,
        contribution: &Contribution,
        meta: &ModuleMeta,
        warnings: &mut Vec<ManifestWarning>,
    ) -> Result<(), ManifestError> {
        if meta.module_type.is_known() {
            // ok
        } else {
            warnings.push(ManifestWarning::new(
                Some(contribution),
                format!("未知模块类型 {:?}，已降级", meta.module_type.as_str()),
            ));
        }

        let mut port_problems = Vec::new();
        if meta.contract.ports.inputs.len() > MAX_PORTS_PER_DIRECTION
            || meta.contract.ports.outputs.len() > MAX_PORTS_PER_DIRECTION
        {
            port_problems.push(format!("单方向端口数不得超过 {MAX_PORTS_PER_DIRECTION}"));
        }
        let mut seen_ports: BTreeSet<&str> = BTreeSet::new();
        for port in meta
            .contract
            .ports
            .inputs
            .iter()
            .chain(meta.contract.ports.outputs.iter())
        {
            if !seen_ports.insert(port.id.as_str()) {
                port_problems.push(format!("端口 ID {:?} 在输入/输出中重复", port.id));
            }
            port_problems.extend(port.validate());
        }
        if let Some(config_inputs) = &meta.contract.config_inputs {
            if config_inputs.len() > MAX_CONFIG_INPUTS {
                port_problems.push(format!("配置输入不得超过 {MAX_CONFIG_INPUTS}"));
            }
            let mut seen_config: BTreeSet<&str> = BTreeSet::new();
            for config_input in config_inputs {
                if !config_input.id.chars().enumerate().all(|(index, ch)| {
                    if index == 0 {
                        ch.is_ascii_lowercase()
                    } else {
                        ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_'
                    }
                }) || config_input.id.is_empty()
                    || config_input.id.len() > 64
                {
                    port_problems.push(format!("配置输入 ID {:?} 不合法", config_input.id));
                }
                if !seen_config.insert(config_input.id.as_str()) {
                    port_problems.push(format!("配置输入 ID {:?} 重复", config_input.id));
                }
            }
        }
        if let Some(control) = &meta.contract.control {
            for signal in control
                .accepts
                .iter()
                .flatten()
                .chain(control.emits.iter().flatten())
            {
                if !signal.is_known() {
                    warnings.push(ManifestWarning::new(
                        Some(contribution),
                        format!("未知控制信号 {:?}，已降级", signal.as_str()),
                    ));
                }
            }
        }
        if !port_problems.is_empty() {
            return Err(ManifestError::InvalidPorts {
                contribution: contribution.id.clone(),
                problems: port_problems,
            });
        }

        if let Some(implementation) = &meta.implementation {
            let choices = &implementation.runtime_choices;
            if !choices.is_empty()
                && (implementation.kind != "agent_runtime"
                    || choices.len() > 64
                    || choices
                        .keys()
                        .any(|id| id.trim().is_empty() || id.len() > 80)
                    || !choices
                        .values()
                        .any(|r| Some(r) == implementation.runtime.as_ref()))
            {
                return Err(invalid_field(
                    contribution,
                    "implementation.runtime_choices",
                    "运行器选项必须包含默认运行器且仅适用于 agent_runtime",
                ));
            }
            match implementation.kind.as_str() {
                "declarative" => {}
                "script" => {
                    if implementation.script.is_none() {
                        return Err(invalid_field(
                            contribution,
                            "implementation.script",
                            "script 实现缺少 script 引用",
                        ));
                    }
                }
                "agent_runtime" => {
                    if implementation.runtime.is_none() {
                        return Err(invalid_field(
                            contribution,
                            "implementation.runtime",
                            "agent_runtime 实现缺少 runtime 引用",
                        ));
                    }
                }
                "executor" => {
                    if implementation.executor.is_none()
                        || implementation.entry.as_deref().is_none_or(str::is_empty)
                    {
                        return Err(invalid_field(
                            contribution,
                            "implementation",
                            "executor 实现需要 executor 与 entry",
                        ));
                    }
                }
                "subworkflow" => {
                    if implementation.workflow.as_deref().is_none_or(str::is_empty)
                        || implementation.version.is_none()
                    {
                        return Err(invalid_field(
                            contribution,
                            "implementation",
                            "subworkflow 实现需要 workflow 与 version",
                        ));
                    }
                }
                other => warnings.push(ManifestWarning::new(
                    Some(contribution),
                    format!("未知实现类型 {other:?}，已降级"),
                )),
            }
        }

        self.validate_ui_mounts(contribution, &meta.ui)?;
        Ok(())
    }

    fn validate_executor(
        &self,
        contribution: &Contribution,
        meta: &ExecutorMeta,
        warnings: &mut Vec<ManifestWarning>,
    ) -> Result<(), ManifestError> {
        if meta.languages.is_empty() {
            return Err(invalid_field(
                contribution,
                "languages",
                "languages 不能为空",
            ));
        }
        const LANGUAGES: &[&str] = &[
            "typescript",
            "javascript",
            "python",
            "shell",
            "powershell",
            "executable",
            "http",
            "container",
            "wasm",
        ];
        for language in &meta.languages {
            if !LANGUAGES.contains(&language.as_str()) {
                warnings.push(ManifestWarning::new(
                    Some(contribution),
                    format!("未知执行器语言 {language:?}，已降级"),
                ));
            }
        }
        const TRANSPORTS: &[&str] = &["process", "http", "builtin"];
        if !TRANSPORTS.contains(&meta.transport.as_str()) {
            return Err(invalid_field(contribution, "transport", "未知 transport"));
        }
        if meta.protocol != EXECUTOR_PROTOCOL {
            return Err(invalid_field(
                contribution,
                "protocol",
                format!("protocol 必须为 {EXECUTOR_PROTOCOL}"),
            ));
        }
        if matches!(meta.transport.as_str(), "process" | "http")
            && meta.entry.as_deref().is_none_or(str::is_empty)
        {
            return Err(invalid_field(
                contribution,
                "entry",
                "process/http 执行器需要 entry",
            ));
        }
        Ok(())
    }
}

fn invalid_field(
    contribution: &Contribution,
    field: &str,
    problem: impl Into<String>,
) -> ManifestError {
    ManifestError::InvalidField {
        contribution: contribution.id.clone(),
        kind: contribution.kind.as_str().to_string(),
        field: field.to_string(),
        problem: problem.into(),
    }
}

fn validate_script(contribution: &Contribution, meta: &ScriptMeta) -> Result<(), ManifestError> {
    const LANGUAGES: &[&str] = &["typescript", "javascript", "python", "shell", "powershell"];
    if !LANGUAGES.contains(&meta.language.as_str()) {
        return Err(invalid_field(contribution, "language", "未知脚本语言"));
    }
    if meta.entry.is_empty() || meta.entry.chars().count() > 300 {
        return Err(invalid_field(
            contribution,
            "entry",
            "entry 长度必须在 1..=300",
        ));
    }
    Ok(())
}

fn validate_agent_runtime(
    contribution: &Contribution,
    meta: &AgentRuntimeMeta,
) -> Result<(), ManifestError> {
    if meta.execution.entry.is_empty() || meta.execution.entry.chars().count() > 300 {
        return Err(invalid_field(
            contribution,
            "execution.entry",
            "entry 长度必须在 1..=300",
        ));
    }
    Ok(())
}

fn validate_model(
    contribution: &Contribution,
    meta: &ModelMeta,
    warnings: &mut Vec<ManifestWarning>,
    manifest: &PackageManifest,
    policy: &ManifestPolicy,
) -> Result<(), ManifestError> {
    if policy.gateway_only {
        if manifest.id.as_str() != EXCLUSIVE_GATEWAY_PACKAGE {
            return Err(invalid_field(
                contribution,
                "model",
                "KEMO Gateway 独占模式下禁止非官方包贡献模型（模型目录只能来自网关 /model/models）",
            ));
        }
        if !meta.declarative_only {
            return Err(invalid_field(
                contribution,
                "declarative_only",
                "官方包内的模型贡献必须标记 declarative_only=true（仅作声明性元数据，不进入动态目录）",
            ));
        }
    }
    if meta.provider.trim().is_empty() || meta.provider.chars().count() > 60 {
        return Err(invalid_field(
            contribution,
            "provider",
            "provider 长度必须在 1..=60",
        ));
    }
    if meta.model.trim().is_empty() || meta.model.chars().count() > 120 {
        return Err(invalid_field(
            contribution,
            "model",
            "model 长度必须在 1..=120",
        ));
    }
    const MODALITIES: &[&str] = &["text", "image", "video", "audio", "file", "structured"];
    if let Some(modalities) = &meta.modalities {
        for modality in modalities.input.iter().chain(modalities.output.iter()) {
            if !MODALITIES.contains(&modality.as_str()) {
                warnings.push(ManifestWarning::new(
                    Some(contribution),
                    format!("未知模态 {modality:?}，已降级"),
                ));
            }
        }
        if modalities.input.is_empty() || modalities.output.is_empty() {
            return Err(invalid_field(
                contribution,
                "modalities",
                "input/output 模态不能为空",
            ));
        }
    }
    if let Some(secret_refs) = &meta.secret_refs {
        for secret_ref in secret_refs {
            if secret_ref.id.is_empty() {
                return Err(invalid_field(
                    contribution,
                    "secret_refs.id",
                    "secret_refs.id 不能为空",
                ));
            }
        }
    }
    Ok(())
}

fn validate_api_adapter(
    contribution: &Contribution,
    meta: &ApiAdapterMeta,
    policy: &ManifestPolicy,
) -> Result<(), ManifestError> {
    if meta.protocol.trim().is_empty() || meta.protocol.chars().count() > 60 {
        return Err(invalid_field(
            contribution,
            "protocol",
            "protocol 长度必须在 1..=60",
        ));
    }
    if policy.gateway_only && meta.protocol != EXCLUSIVE_GATEWAY_PROTOCOL {
        return Err(invalid_field(
            contribution,
            "protocol",
            format!(
                "KEMO Gateway 独占模式下 api_adapter.protocol 必须精确为 {EXCLUSIVE_GATEWAY_PROTOCOL}（实际 {:?}；官方适配器贡献 ID 必须为 {EXCLUSIVE_GATEWAY_ADAPTER}）",
                meta.protocol
            ),
        ));
    }
    if meta.execution.entry.is_empty() {
        return Err(invalid_field(
            contribution,
            "execution.entry",
            "entry 不能为空",
        ));
    }
    Ok(())
}

fn validate_ui_component(
    contribution: &Contribution,
    meta: &UiComponentContribution,
    warnings: &mut Vec<ManifestWarning>,
) -> Result<(), ManifestError> {
    if meta.entry.is_empty() || meta.entry.chars().count() > 300 {
        return Err(invalid_field(
            contribution,
            "entry",
            "entry 长度必须在 1..=300",
        ));
    }
    if meta.mounts.is_empty() {
        return Err(invalid_field(contribution, "mounts", "mounts 不能为空"));
    }
    for mount in &meta.mounts {
        if !mount.is_known() {
            warnings.push(ManifestWarning::new(
                Some(contribution),
                format!("未知挂载点 {:?}，已降级", mount.as_str()),
            ));
        }
    }
    if meta.bridge != UI_BRIDGE_PROTOCOL {
        return Err(invalid_field(
            contribution,
            "bridge",
            format!("bridge 必须为 {UI_BRIDGE_PROTOCOL}"),
        ));
    }
    Ok(())
}

impl PackageManifest {
    fn validate_ui_mounts(
        &self,
        contribution: &Contribution,
        mounts: &Option<Vec<UiMount>>,
    ) -> Result<(), ManifestError> {
        let Some(mounts) = mounts else {
            return Ok(());
        };
        if mounts.len() > MAX_UI_MOUNTS {
            return Err(ManifestError::InvalidUiMount {
                contribution: contribution.id.clone(),
                problems: vec![format!("UI 挂载不得超过 {MAX_UI_MOUNTS} 个")],
            });
        }
        let mut problems = Vec::new();
        for mount in mounts {
            if !mount.mount.is_known() {
                problems.push(format!("未知挂载点 {:?}", mount.mount.as_str()));
            }
            if !matches!(
                mount.kind,
                UiMountKind::Declarative | UiMountKind::Component
            ) {
                problems.push(format!("未知挂载方式 {:?}", mount.kind.as_str()));
            }
            problems.extend(mount.validate());
        }
        if problems.is_empty() {
            Ok(())
        } else {
            Err(ManifestError::InvalidUiMount {
                contribution: contribution.id.clone(),
                problems,
            })
        }
    }
}

/// 便捷校验：直接解析 + 校验一份 manifest 文本。
pub fn validate_manifest_json(
    raw: &str,
) -> Result<(PackageManifest, Vec<ManifestWarning>), ManifestError> {
    let manifest = PackageManifest::from_json_str(raw)?;
    let warnings = manifest.validate()?;
    Ok((manifest, warnings))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const VALID: &str = r#"{
      "schema_version": 1,
      "id": "kemo.builtin.text-tools",
      "version": "0.1.0",
      "display": { "name": "文本工具" },
      "compat": { "kemo": ">=0.1.0 <1.0.0" },
      "permissions": ["workspace.read", "network"],
      "contributions": [
        {
          "kind": "module",
          "id": "text-transform",
          "display": { "name": "文本转换" },
          "module_type": "script",
          "contract": {
            "ports": {
              "inputs": [{ "id": "text", "data_type": "string", "dimension": "single" }],
              "outputs": [{ "id": "result", "data_type": "string", "dimension": "single" }]
            }
          }
        }
      ]
    }"#;

    #[test]
    fn valid_manifest_parses_and_validates() {
        let (manifest, warnings) = validate_manifest_json(VALID).unwrap();
        assert_eq!(manifest.id.as_str(), "kemo.builtin.text-tools");
        assert!(warnings.is_empty());
        assert_eq!(manifest.contributions.len(), 1);
    }

    #[test]
    fn rejects_wrong_schema_version() {
        let raw = VALID.replace("\"schema_version\": 1", "\"schema_version\": 2");
        let manifest = PackageManifest::from_json_str(&raw).unwrap();
        assert!(matches!(
            manifest.validate(),
            Err(ManifestError::SchemaVersion { actual: 2, .. })
        ));
    }

    #[test]
    fn rejects_duplicate_contribution_ids() {
        let value = json!({
          "schema_version": 1,
          "id": "kemo.test.dup",
          "version": "0.1.0",
          "display": { "name": "dup" },
          "contributions": [
            { "kind": "executor", "id": "same", "languages": ["typescript"], "transport": "builtin", "protocol": "kemo.contracts/executor/v1" },
            { "kind": "executor", "id": "same", "languages": ["typescript"], "transport": "builtin", "protocol": "kemo.contracts/executor/v1" }
          ]
        });
        let manifest: PackageManifest = serde_json::from_value(value).unwrap();
        assert!(matches!(
            manifest.validate(),
            Err(ManifestError::DuplicateContribution(_))
        ));
    }

    #[test]
    fn unknown_contribution_kind_is_warning() {
        let value = json!({
          "schema_version": 1,
          "id": "kemo.test.future",
          "version": "0.1.0",
          "display": { "name": "future" },
          "contributions": [
            { "kind": "quantum_thing", "id": "q1" }
          ]
        });
        let manifest: PackageManifest = serde_json::from_value(value).unwrap();
        let warnings = manifest.validate().unwrap();
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].message.contains("未知贡献类型"));
    }

    #[test]
    fn unknown_permission_is_warning() {
        let raw = VALID.replace(
            "\"workspace.read\", \"network\"",
            "\"workspace.read\", \"telepathy\"",
        );
        let (_, warnings) = validate_manifest_json(&raw).unwrap();
        assert!(warnings.iter().any(|w| w.message.contains("未知权限")));
    }

    fn official_adapter_manifest(protocol: &str) -> PackageManifest {
        let value = json!({
            "schema_version": 1,
            "id": crate::EXCLUSIVE_GATEWAY_PACKAGE,
            "version": "0.1.0",
            "display": { "name": "KEMO Gateway" },
            "contributions": [
                {
                    "kind": "api_adapter",
                    "id": crate::EXCLUSIVE_GATEWAY_ADAPTER,
                    "protocol": protocol,
                    "execution": {
                        "executor": format!("{}/gateway-executor", crate::EXCLUSIVE_GATEWAY_PACKAGE),
                        "entry": "adapters/kemo-gateway.js"
                    }
                }
            ]
        });
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn gateway_policy_rejects_non_official_adapter_protocol() {
        let manifest = official_adapter_manifest("openai-chat-completions");
        let policy = ManifestPolicy { gateway_only: true };
        let error = manifest.validate_with_policy(&policy).unwrap_err();
        assert!(matches!(error, ManifestError::InvalidField { field, .. } if field == "protocol"));
    }

    #[test]
    fn gateway_policy_allows_official_adapter() {
        let manifest = official_adapter_manifest(crate::EXCLUSIVE_GATEWAY_PROTOCOL);
        let policy = ManifestPolicy { gateway_only: true };
        manifest.validate_with_policy(&policy).unwrap();
        // 默认策略下同样合法（非独占模式向后兼容）。
        manifest.validate().unwrap();
    }

    #[test]
    fn gateway_policy_rejects_non_official_model_contribution() {
        let value = json!({
            "schema_version": 1,
            "id": "kemo.thirdparty.models",
            "version": "0.1.0",
            "display": { "name": "thirdparty" },
            "contributions": [
                { "kind": "model", "id": "m", "provider": "demo", "model": "demo-model" }
            ]
        });
        let manifest: PackageManifest = serde_json::from_value(value).unwrap();
        let policy = ManifestPolicy { gateway_only: true };
        let error = manifest.validate_with_policy(&policy).unwrap_err();
        assert!(matches!(error, ManifestError::InvalidField { field, .. } if field == "model"));
        // 非独占模式仍然接受外部模型声明（回归旧行为）。
        manifest.validate().unwrap();
    }

    #[test]
    fn gateway_policy_requires_declarative_only_on_official_models() {
        let base = json!({
            "schema_version": 1,
            "id": crate::EXCLUSIVE_GATEWAY_PACKAGE,
            "version": "0.1.0",
            "display": { "name": "KEMO Gateway" }
        });
        let mut without = base.clone();
        without["contributions"] = json!([
            { "kind": "model", "id": "m", "provider": "demo", "model": "demo-model" }
        ]);
        let manifest: PackageManifest = serde_json::from_value(without).unwrap();
        let policy = ManifestPolicy { gateway_only: true };
        let error = manifest.validate_with_policy(&policy).unwrap_err();
        assert!(
            matches!(error, ManifestError::InvalidField { field, .. } if field == "declarative_only")
        );

        let mut with = base;
        with["contributions"] = json!([
            {
                "kind": "model",
                "id": "m",
                "provider": "demo",
                "model": "demo-model",
                "declarative_only": true
            }
        ]);
        let manifest: PackageManifest = serde_json::from_value(with).unwrap();
        manifest.validate_with_policy(&policy).unwrap();
    }
}
