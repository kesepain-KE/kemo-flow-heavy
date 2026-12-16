//! 基础注册中心：把已发现的注册包转换为可按引用查找的能力目录。
//!
//! 规则：
//! - 同名包 ID 先到先得（扫描顺序：dev → user → builtin），后续副本告警但不注册；
//! - 清单级错误在发现阶段已拒绝；贡献级错误在这里降级为告警并跳过该贡献；
//! - 注册中心只保存静态事实，不执行任何扩展代码。

mod dependencies;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use kemo_contracts::ids::{PackageId, QualifiedRef, SemVer};
use kemo_contracts::manifest::{
    AgentRuntimeMeta, ApiAdapterMeta, Display, ExecutorMeta, ModelMeta, ModuleMeta,
    PackageManifest, ScriptMeta, UiComponentContribution,
};
use serde_json::{json, Value};

use crate::discovery::{
    discover_packages, ExtensionRoot, ExtensionSource, PackageLoadError, PackageRecord,
};
use crate::error::{Result, RuntimeError};
use crate::gateway_policy::{
    self, GatewayPolicyConfig, GatewayPolicyError, GATEWAY_PACKAGE, GATEWAY_PROTOCOL,
    GATEWAY_WIRE_VERSION,
};
use crate::RuntimePaths;

/// 模块注册项。
#[derive(Debug, Clone)]
pub struct ModuleEntry {
    pub reference: QualifiedRef,
    pub package_id: PackageId,
    pub package_version: SemVer,
    pub display: Display,
    pub meta: ModuleMeta,
    pub root: PathBuf,
    pub source: ExtensionSource,
}

/// 执行器注册项。
#[derive(Debug, Clone)]
pub struct ExecutorEntry {
    pub reference: QualifiedRef,
    pub package_id: PackageId,
    pub package_version: SemVer,
    pub display: Option<Display>,
    pub meta: ExecutorMeta,
    pub root: PathBuf,
    pub source: ExtensionSource,
}

/// 脚本注册项。
#[derive(Debug, Clone)]
pub struct ScriptEntry {
    pub reference: QualifiedRef,
    pub package_id: PackageId,
    pub package_version: SemVer,
    pub display: Option<Display>,
    pub meta: ScriptMeta,
    pub root: PathBuf,
    pub source: ExtensionSource,
}

/// 其余贡献类型的通用注册项。
#[derive(Debug, Clone)]
pub struct GenericEntry<T> {
    pub reference: QualifiedRef,
    pub package_id: PackageId,
    pub package_version: SemVer,
    pub display: Option<Display>,
    pub meta: T,
    pub root: PathBuf,
    pub source: ExtensionSource,
}

pub type AgentRuntimeEntry = GenericEntry<AgentRuntimeMeta>;
pub type ModelEntry = GenericEntry<ModelMeta>;
pub type ApiAdapterEntry = GenericEntry<ApiAdapterMeta>;
pub type UiComponentEntry = GenericEntry<UiComponentContribution>;

/// 模块执行计划：运行时据此拉起正确的外部执行器。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedExecution {
    pub module: QualifiedRef,
    pub executor: QualifiedRef,
    /// 执行器程序绝对路径（`process` 传输有效；`http` 传输为空）。
    pub executor_entry: PathBuf,
    /// 执行器进程工作目录（脚本/模块所在包根）。
    pub working_dir: PathBuf,
    /// 传给执行器的绑定入口（相对 `working_dir`，不得越界）。
    pub binding_entry: String,
    pub args: Vec<String>,
    pub timeout_seconds: Option<u64>,
    /// 执行器是否声明可常驻复用（`capabilities.resident`；`http` 传输不常驻）。
    pub resident: bool,
    /// 执行器传输方式：`process`（本地进程）或 `http`（远程执行服务）。
    pub transport: String,
    /// `http` 传输的执行端点；支持 `env:VAR` 形式（派发时解析）。
    pub endpoint: Option<String>,
}

/// API 适配器执行计划：宿主用于模型探活/列表等平台级调用（不经过工作流引擎）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAdapter {
    pub reference: QualifiedRef,
    pub executor: QualifiedRef,
    pub executor_entry: PathBuf,
    /// 执行器声明的实现语言（宿主据此选择解释器）。
    pub languages: Vec<String>,
    pub working_dir: PathBuf,
    pub binding_entry: String,
    pub args: Vec<String>,
    pub resident: bool,
    /// 适配器声明的协议标识（独占模式下固定为官方协议）。
    pub protocol: String,
    /// 协议线版本（Kemo Protocol 2.0）。
    pub protocol_version: String,
    /// 独占模式下由宿主注入的网关 canonical origin；非独占模式为 `None`。
    pub gateway_origin: Option<String>,
}

/// 注册中心。
#[derive(Debug, Default, Clone)]
pub struct Registry {
    pub packages: Vec<PackageRecord>,
    pub load_errors: Vec<PackageLoadError>,
    pub warnings: Vec<String>,
    /// 生产策略：`enabled=true` 时只注册/解析官方 KEMO Gateway。
    pub policy: GatewayPolicyConfig,
    /// 官方包摘要是否已在本进程内校验通过。
    pub gateway_verified: bool,
    modules: BTreeMap<QualifiedRef, ModuleEntry>,
    executors: BTreeMap<QualifiedRef, ExecutorEntry>,
    scripts: BTreeMap<QualifiedRef, ScriptEntry>,
    agent_runtimes: BTreeMap<QualifiedRef, AgentRuntimeEntry>,
    models: BTreeMap<QualifiedRef, ModelEntry>,
    api_adapters: BTreeMap<QualifiedRef, ApiAdapterEntry>,
    ui_components: BTreeMap<QualifiedRef, UiComponentEntry>,
}

impl Registry {
    pub fn build(paths: &RuntimePaths, policy: &GatewayPolicyConfig) -> Result<Self> {
        let mut registry = Self::load_with_policy(paths, policy.clone());
        if policy.enabled {
            registry
                .verify_gateway()
                .map_err(|error| RuntimeError::Engine(error.to_string()))?;
        }
        Ok(registry)
    }

    /// 按统一配置初始化；所有入口都在官方包校验失败时报告配置位置。
    pub fn from_config(paths: &RuntimePaths, config: &crate::AppConfig) -> Result<Self> {
        let policy = config
            .policy()
            .map_err(|e| RuntimeError::Engine(e.to_string()))?;
        Self::build(paths, &policy).map_err(|e| {
            RuntimeError::Engine(format!(
                "{}: gateway.package_sha256 ({:?})：{e}",
                config.config_file.display(),
                config.sources["gateway.package_sha256"]
            ))
        })
    }

    pub fn from_env(paths: &RuntimePaths) -> Result<Self> {
        let policy = GatewayPolicyConfig::load_from_env()
            .map_err(|error| RuntimeError::Engine(error.to_string()))?;
        Self::build(paths, &policy)
    }

    /// 按运行时目录布局加载（非独占策略：仅供测试、离线工具与显式开发模式）。
    pub fn load(paths: &RuntimePaths) -> Self {
        Self::load_roots(&paths.extension_roots())
    }

    /// 按运行时目录布局加载并应用生产策略。
    pub fn load_with_policy(paths: &RuntimePaths, policy: GatewayPolicyConfig) -> Self {
        Self::load_roots_with_policy(&paths.extension_roots(), policy)
    }

    /// 按显式根目录加载（测试友好）。
    pub fn load_roots(roots: &[ExtensionRoot]) -> Self {
        Self::load_roots_with_policy(roots, GatewayPolicyConfig::disabled())
    }

    /// 按显式根目录加载并应用生产策略。
    pub fn load_roots_with_policy(roots: &[ExtensionRoot], policy: GatewayPolicyConfig) -> Self {
        let (packages, load_errors) = discover_packages(roots);
        Self::from_packages_with_policy(packages, load_errors, policy)
    }

    /// 从已加载的包构建（便于测试注入）。
    pub fn from_packages(packages: Vec<PackageRecord>, load_errors: Vec<PackageLoadError>) -> Self {
        Self::from_packages_with_policy(packages, load_errors, GatewayPolicyConfig::disabled())
    }

    /// 从已加载的包构建，并在注册贡献时应用独占策略。
    pub fn from_packages_with_policy(
        packages: Vec<PackageRecord>,
        load_errors: Vec<PackageLoadError>,
        policy: GatewayPolicyConfig,
    ) -> Self {
        let mut registry = Self {
            packages: Vec::new(),
            load_errors,
            warnings: Vec::new(),
            policy,
            gateway_verified: false,
            ..Default::default()
        };
        let mut seen: BTreeMap<PackageId, ExtensionSource> = BTreeMap::new();
        for record in packages {
            let id = record.manifest.id.clone();
            if let Some(previous) = seen.get(&id) {
                registry.warnings.push(format!(
                    "包 {id} 重复注册：先到先得（{}），忽略 {} 下的副本",
                    previous.as_str(),
                    record.root.display()
                ));
                continue;
            }
            seen.insert(id, record.source);
            registry.warnings.extend(
                record
                    .warnings
                    .iter()
                    .map(|warning| format!("{}: {warning}", record.manifest.id)),
            );
            registry.register_package(&record);
            registry.packages.push(record);
        }
        registry.check_dependencies();
        registry
    }

    /// 独占模式启动校验（宿主启动时调用）：
    ///
    /// 1. 官方包已注册；
    /// 2. 官方包摘要与 `KEMO_GATEWAY_PACKAGE_SHA256` 匹配；
    /// 3. 官方适配器已注册且协议/入口正确；
    /// 4. 不存在其它 api_adapter。
    pub fn verify_gateway(&mut self) -> std::result::Result<(), GatewayPolicyError> {
        if !self.policy.enabled {
            self.gateway_verified = true;
            return Ok(());
        }
        let record = self
            .packages
            .iter()
            .find(|record| record.manifest.id.as_str() == GATEWAY_PACKAGE)
            .ok_or_else(|| {
                GatewayPolicyError::PackageNotOfficial(format!("官方包 {GATEWAY_PACKAGE} 未注册"))
            })?;
        if let Some(error) = self
            .load_errors
            .iter()
            .find(|e| e.manifest_path == record.manifest_path)
        {
            return Err(GatewayPolicyError::ContributionNotOfficial(
                error.message.clone(),
            ));
        }
        let record_root = record.root.clone();
        let expected = self.policy.package_sha256.clone().ok_or_else(|| {
            GatewayPolicyError::NotConfigured(
                "缺少 KEMO_GATEWAY_PACKAGE_SHA256，无法校验官方包".to_string(),
            )
        })?;
        let actual = gateway_policy::compute_package_digest(&record_root)?;
        if actual != expected {
            return Err(GatewayPolicyError::PackageDigestMismatch { expected, actual });
        }
        let adapter_ref = gateway_policy::official_adapter_ref();
        let adapter = self.api_adapter(&adapter_ref).ok_or_else(|| {
            GatewayPolicyError::PackageNotOfficial(format!("官方适配器 {adapter_ref} 未注册"))
        })?;
        if adapter.meta.protocol != GATEWAY_PROTOCOL {
            return Err(GatewayPolicyError::ProtocolMismatch {
                expected: GATEWAY_PROTOCOL.to_string(),
                actual: adapter.meta.protocol.clone(),
            });
        }
        if self.api_adapters.len() != 1 {
            return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                "独占模式下只允许官方适配器，当前注册了 {} 个 api_adapter",
                self.api_adapters.len()
            )));
        }
        self.gateway_verified = true;
        Ok(())
    }

    fn register_package(&mut self, record: &PackageRecord) {
        let manifest = &record.manifest;
        for contribution in &manifest.contributions {
            let reference = QualifiedRef {
                package: manifest.id.clone(),
                contribution: contribution.id.clone(),
            };
            if let Err(error) =
                gateway_policy::validate_contribution(manifest, contribution, &self.policy)
            {
                let message = format!(
                    "贡献 {}/{} 未通过 KEMO Gateway 独占策略：{error}",
                    manifest.id, contribution.id
                );
                self.load_errors.push(PackageLoadError {
                    manifest_path: record.manifest_path.clone(),
                    message: message.clone(),
                });
                if manifest.id.as_str() == GATEWAY_PACKAGE {
                    // 官方包任何贡献失败都必须在启动校验阶段显式失败；
                    // 这里记录错误，宿主启动时由 verify_gateway() 拒绝启动。
                    self.warnings.push(format!(
                        "官方包 {GATEWAY_PACKAGE} 未通过独占策略，宿主将拒绝启动：{message}"
                    ));
                } else {
                    self.warnings.push(message);
                }
                continue;
            }
            match contribution.kind.as_str() {
                "module" => match contribution.module_meta() {
                    Ok(Some(meta)) => {
                        self.modules.insert(
                            reference.clone(),
                            ModuleEntry {
                                reference,
                                package_id: manifest.id.clone(),
                                package_version: manifest.version.clone(),
                                display: contribution
                                    .display
                                    .clone()
                                    .unwrap_or_else(|| fallback_display(&contribution.id)),
                                meta,
                                root: record.root.clone(),
                                source: record.source,
                            },
                        );
                    }
                    Ok(None) => self.warn(
                        &record.manifest,
                        contribution.id.as_str(),
                        "模块缺少 contract，已跳过",
                    ),
                    Err(error) => self.warn(
                        &record.manifest,
                        contribution.id.as_str(),
                        &error.to_string(),
                    ),
                },
                "executor" => match contribution.executor_meta() {
                    Ok(Some(meta)) => {
                        self.executors.insert(
                            reference.clone(),
                            ExecutorEntry {
                                reference,
                                package_id: manifest.id.clone(),
                                package_version: manifest.version.clone(),
                                display: contribution.display.clone(),
                                meta,
                                root: record.root.clone(),
                                source: record.source,
                            },
                        );
                    }
                    Ok(None) => self.warn(
                        &record.manifest,
                        contribution.id.as_str(),
                        "执行器缺少字段，已跳过",
                    ),
                    Err(error) => self.warn(
                        &record.manifest,
                        contribution.id.as_str(),
                        &error.to_string(),
                    ),
                },
                "script" => match contribution.script_meta() {
                    Ok(Some(meta)) => {
                        self.scripts.insert(
                            reference.clone(),
                            ScriptEntry {
                                reference,
                                package_id: manifest.id.clone(),
                                package_version: manifest.version.clone(),
                                display: contribution.display.clone(),
                                meta,
                                root: record.root.clone(),
                                source: record.source,
                            },
                        );
                    }
                    Ok(None) => self.warn(
                        &record.manifest,
                        contribution.id.as_str(),
                        "脚本缺少字段，已跳过",
                    ),
                    Err(error) => self.warn(
                        &record.manifest,
                        contribution.id.as_str(),
                        &error.to_string(),
                    ),
                },
                "agent_runtime" => {
                    if let Some(meta) = self.generic_meta::<AgentRuntimeMeta>(record, contribution)
                    {
                        let reference = reference.clone();
                        self.agent_runtimes
                            .insert(reference.clone(), generic_entry(record, &reference, meta));
                    }
                }
                "model" => {
                    if let Some(meta) = self.generic_meta::<ModelMeta>(record, contribution) {
                        let reference = reference.clone();
                        self.models
                            .insert(reference.clone(), generic_entry(record, &reference, meta));
                    }
                }
                "api_adapter" => {
                    if let Some(meta) = self.generic_meta::<ApiAdapterMeta>(record, contribution) {
                        let reference = reference.clone();
                        self.api_adapters
                            .insert(reference.clone(), generic_entry(record, &reference, meta));
                    }
                }
                "ui_component" => {
                    if let Some(meta) =
                        self.generic_meta::<UiComponentContribution>(record, contribution)
                    {
                        let reference = reference.clone();
                        self.ui_components
                            .insert(reference.clone(), generic_entry(record, &reference, meta));
                    }
                }
                other => self.warn(
                    &record.manifest,
                    contribution.id.as_str(),
                    &format!("未知贡献类型 {other:?}，已降级忽略"),
                ),
            }
        }
    }

    fn generic_meta<T: serde::de::DeserializeOwned>(
        &mut self,
        record: &PackageRecord,
        contribution: &kemo_contracts::manifest::Contribution,
    ) -> Option<T> {
        match serde_json::from_value::<T>(Value::Object(contribution.extra.clone())) {
            Ok(meta) => Some(meta),
            Err(error) => {
                self.warn(
                    &record.manifest,
                    contribution.id.as_str(),
                    &error.to_string(),
                );
                None
            }
        }
    }

    fn warn(&mut self, manifest: &PackageManifest, contribution: &str, message: &str) {
        self.warnings
            .push(format!("{}/{}: {message}", manifest.id, contribution));
    }

    // ---- 查询 -------------------------------------------------------------

    pub fn module(&self, reference: &QualifiedRef) -> Option<&ModuleEntry> {
        self.modules.get(reference)
    }

    pub fn modules(&self) -> impl Iterator<Item = &ModuleEntry> {
        self.modules.values()
    }

    pub fn module_count(&self) -> usize {
        self.modules.len()
    }

    pub fn executor(&self, reference: &QualifiedRef) -> Option<&ExecutorEntry> {
        self.executors.get(reference)
    }

    /// 按包 ID 查找已注册包（用于 UI 资源服务等）。
    pub fn package(&self, id: &PackageId) -> Option<&PackageRecord> {
        self.packages
            .iter()
            .find(|record| &record.manifest.id == id)
    }

    pub fn executors(&self) -> impl Iterator<Item = &ExecutorEntry> {
        self.executors.values()
    }

    pub fn script(&self, reference: &QualifiedRef) -> Option<&ScriptEntry> {
        self.scripts.get(reference)
    }

    pub fn ui_components(&self) -> impl Iterator<Item = &UiComponentEntry> {
        self.ui_components.values()
    }

    pub fn agent_runtimes(&self) -> impl Iterator<Item = &AgentRuntimeEntry> {
        self.agent_runtimes.values()
    }

    pub fn agent_runtime(&self, reference: &QualifiedRef) -> Option<&AgentRuntimeEntry> {
        self.agent_runtimes.get(reference)
    }

    pub fn models(&self) -> impl Iterator<Item = &ModelEntry> {
        self.models.values()
    }

    pub fn api_adapters(&self) -> impl Iterator<Item = &ApiAdapterEntry> {
        self.api_adapters.values()
    }

    pub fn api_adapter(&self, reference: &QualifiedRef) -> Option<&ApiAdapterEntry> {
        self.api_adapters.get(reference)
    }

    /// 将模块解析为可执行的执行器计划。
    pub fn resolve_execution(&self, module_ref: &QualifiedRef) -> Result<ResolvedExecution> {
        self.resolve_configured_execution(module_ref, &Value::Null)
    }

    pub(crate) fn resolve_configured_execution(
        &self,
        module_ref: &QualifiedRef,
        config: &Value,
    ) -> Result<ResolvedExecution> {
        let module = self
            .module(module_ref)
            .ok_or_else(|| RuntimeError::not_found(format!("模块 {module_ref}")))?;
        let implementation = module.meta.implementation.as_ref().ok_or_else(|| {
            RuntimeError::Executor(format!(
                "模块 {module_ref} 未声明 implementation（Phase 0 暂不支持 declarative 实现）"
            ))
        })?;
        match implementation.kind.as_str() {
            "executor" => {
                let executor_ref = implementation.executor.as_ref().ok_or_else(|| {
                    RuntimeError::Executor(format!("模块 {module_ref} 的 executor 实现缺少 executor 引用"))
                })?;
                let entry = implementation.entry.clone().ok_or_else(|| {
                    RuntimeError::Executor(format!("模块 {module_ref} 的 executor 实现缺少 entry"))
                })?;
                ensure_safe_relative(&entry)?;
                let executor = self.executor(executor_ref).ok_or_else(|| {
                    RuntimeError::not_found(format!("执行器 {executor_ref}"))
                })?;
                // 远程执行资源适配：`http` 传输把执行派发到远程执行服务；
                // `process` 仍是默认的本地进程传输。
                let transport = executor.meta.transport.clone();
                let (executor_entry, endpoint, resident) = match transport.as_str() {
                    "process" => {
                        self.require_permission(&executor.package_id, "process.spawn")?;
                        (
                            resolve_executor_program(executor)?,
                            None,
                            executor_is_resident(&executor.meta),
                        )
                    }
                    "http" => {
                        if self.policy.enabled {
                            return Err(RuntimeError::Executor(format!(
                                "KEMO Gateway 独占模式下禁用通用 http 传输执行器（执行器 {executor_ref}）；远程模型调用只能经官方网关适配器"
                            )));
                        }
                        self.require_permission(&executor.package_id, "network")?;
                        let endpoint = executor
                            .meta
                            .entry
                            .clone()
                            .filter(|value| !value.trim().is_empty())
                            .ok_or_else(|| {
                                RuntimeError::Executor(format!(
                                    "远程执行器 {executor_ref} 缺少 endpoint（entry）"
                                ))
                            })?;
                        (PathBuf::new(), Some(endpoint), false)
                    }
                    other => {
                        return Err(RuntimeError::Executor(format!(
                            "执行器 {executor_ref} 的 transport={other} 暂不支持"
                        )))
                    }
                };
                Ok(ResolvedExecution {
                    module: module_ref.clone(),
                    executor: executor_ref.clone(),
                    executor_entry,
                    working_dir: module.root.clone(),
                    binding_entry: entry,
                    args: implementation.args.clone().unwrap_or_default(),
                    timeout_seconds: implementation.timeout_seconds,
                    resident,
                    transport,
                    endpoint,
                })
            }
            "script" => {
                let script_ref = implementation.script.as_ref().ok_or_else(|| {
                    RuntimeError::Executor(format!("模块 {module_ref} 的 script 实现缺少 script 引用"))
                })?;
                let script = self
                    .script(script_ref)
                    .ok_or_else(|| RuntimeError::not_found(format!("脚本 {script_ref}")))?;
                ensure_safe_relative(&script.meta.entry)?;
                let executor = self
                    .executor(&script.meta.executor)
                    .ok_or_else(|| RuntimeError::not_found(format!("执行器 {}", script.meta.executor)))?;
                // 脚本/Agent 实现依赖本地进程内的模块加载，只支持 process 传输；
                // http 传输只用于 executor 实现（远程计算资源）。
                if executor.meta.transport != "process" {
                    return Err(RuntimeError::Executor(format!(
                        "模块 {module_ref} 的脚本实现要求执行器使用 process 传输，但 {} 使用 transport={}",
                        script.meta.executor, executor.meta.transport
                    )));
                }
                self.require_permission(&executor.package_id, "process.spawn")?;
                Ok(ResolvedExecution {
                    module: module_ref.clone(),
                    executor: script.meta.executor.clone(),
                    executor_entry: resolve_executor_program(executor)?,
                    working_dir: script.root.clone(),
                    binding_entry: script.meta.entry.clone(),
                    args: script
                        .meta
                        .args
                        .clone()
                        .or_else(|| implementation.args.clone())
                        .unwrap_or_default(),
                    timeout_seconds: implementation.timeout_seconds,
                    resident: executor_is_resident(&executor.meta),
                    transport: "process".to_string(),
                    endpoint: None,
                })
            }
            "agent_runtime" => {
                let runtime_ref = implementation.selected_runtime(config)
                    .map_err(|msg| RuntimeError::Executor(msg.into()))?.ok_or_else(|| {
                    RuntimeError::Executor(format!(
                        "模块 {module_ref} 的 agent_runtime 实现缺少 runtime 引用"
                    ))
                })?;
                let runtime = self.agent_runtime(runtime_ref).ok_or_else(|| {
                    RuntimeError::not_found(format!("Agent 运行器 {runtime_ref}"))
                })?;
                let execution = &runtime.meta.execution;
                ensure_safe_relative(&execution.entry)?;
                let executor = self
                    .executor(&execution.executor)
                    .ok_or_else(|| RuntimeError::not_found(format!("执行器 {}", execution.executor)))?;
                if executor.meta.transport != "process" {
                    return Err(RuntimeError::Executor(format!(
                        "模块 {module_ref} 的 agent_runtime 实现要求执行器使用 process 传输，但 {} 使用 transport={}",
                        execution.executor, executor.meta.transport
                    )));
                }
                self.require_permission(&executor.package_id, "process.spawn")?;
                let mut args = execution.args.clone().unwrap_or_default();
                if let Some(extra) = &implementation.args {
                    args.extend(extra.clone());
                }
                Ok(ResolvedExecution {
                    module: module_ref.clone(),
                    executor: execution.executor.clone(),
                    executor_entry: resolve_executor_program(executor)?,
                    working_dir: runtime.root.clone(),
                    binding_entry: execution.entry.clone(),
                    args,
                    timeout_seconds: implementation.timeout_seconds,
                    resident: executor_is_resident(&executor.meta),
                    transport: "process".to_string(),
                    endpoint: None,
                })
            }
            "declarative" => Err(RuntimeError::Executor(format!(
                "模块 {module_ref} 使用 declarative 实现；Phase 0 只支持 executor/script/agent_runtime 实现"
            ))),
            other => Err(RuntimeError::Executor(format!(
                "模块 {module_ref} 的实现类型 {other} 暂不支持"
            ))),
        }
    }

    /// 将 API 适配器解析为可执行计划（模型探活/列表）。
    ///
    /// 与工作流模块不同，适配器没有端口契约：宿主按固定约定传入
    /// `{ inputs: {}, config: {...}, action: "list_models" | "probe" }`，
    /// 要求入口返回 `{ result: {...} }`（result 为 object 端口）。
    pub fn resolve_api_adapter(&self, adapter_ref: &QualifiedRef) -> Result<ResolvedAdapter> {
        if self.policy.enabled {
            let official = gateway_policy::official_adapter_ref();
            if adapter_ref != &official {
                return Err(RuntimeError::Executor(format!(
                    "KEMO Gateway 独占模式下只允许官方适配器 {official}（请求 {adapter_ref}）"
                )));
            }
            if !self.gateway_verified {
                return Err(RuntimeError::Executor(
                    "官方 KEMO Gateway 注册包尚未通过启动校验（摘要/身份）".to_string(),
                ));
            }
            let adapter = self
                .api_adapter(adapter_ref)
                .ok_or_else(|| RuntimeError::not_found(format!("API 适配器 {adapter_ref}")))?;
            if adapter.meta.protocol != GATEWAY_PROTOCOL {
                return Err(RuntimeError::Executor(format!(
                    "官方适配器协议必须为 {GATEWAY_PROTOCOL}（实际 {}）",
                    adapter.meta.protocol
                )));
            }
            let expected_executor = QualifiedRef {
                package: kemo_contracts::PackageId::parse(GATEWAY_PACKAGE)
                    .expect("GATEWAY_PACKAGE 是合法包 ID"),
                contribution: kemo_contracts::ContributionId::parse(
                    gateway_policy::GATEWAY_EXECUTOR,
                )
                .expect("GATEWAY_EXECUTOR 是合法贡献 ID"),
            };
            if adapter.meta.execution.executor != expected_executor
                || adapter.meta.execution.entry != gateway_policy::GATEWAY_ADAPTER_ENTRY
            {
                return Err(RuntimeError::Executor(format!(
                    "官方适配器必须绑定 {expected_executor} + {}（实际 {}/{}）",
                    gateway_policy::GATEWAY_ADAPTER_ENTRY,
                    adapter.meta.execution.executor,
                    adapter.meta.execution.entry
                )));
            }
        }
        let adapter = self
            .api_adapter(adapter_ref)
            .ok_or_else(|| RuntimeError::not_found(format!("API 适配器 {adapter_ref}")))?;
        ensure_safe_relative(&adapter.meta.execution.entry)?;
        let executor = self
            .executor(&adapter.meta.execution.executor)
            .ok_or_else(|| {
                RuntimeError::not_found(format!("执行器 {}", adapter.meta.execution.executor))
            })?;
        // API 适配器探活/列表依赖能加载模块的本地执行器，仅支持 process 传输。
        if executor.meta.transport != "process" {
            return Err(RuntimeError::Executor(format!(
                "API 适配器 {adapter_ref} 要求执行器使用 process 传输，但 {} 使用 transport={}",
                adapter.meta.execution.executor, executor.meta.transport
            )));
        }
        self.require_permission(&executor.package_id, "process.spawn")?;
        Ok(ResolvedAdapter {
            reference: adapter_ref.clone(),
            executor: adapter.meta.execution.executor.clone(),
            executor_entry: resolve_executor_program(executor)?,
            languages: executor.meta.languages.clone(),
            working_dir: adapter.root.clone(),
            binding_entry: adapter.meta.execution.entry.clone(),
            args: Vec::new(),
            resident: executor_is_resident(&executor.meta),
            protocol: adapter.meta.protocol.clone(),
            protocol_version: if self.policy.enabled {
                GATEWAY_WIRE_VERSION.to_string()
            } else {
                String::new()
            },
            gateway_origin: if self.policy.enabled {
                Some(self.policy.canonical_origin.clone())
            } else {
                None
            },
        })
    }

    /// Phase 0 权限裁决：执行器所在包必须显式声明所需权限。
    ///
    /// 声明只是前置条件，宿主仍可在后续阶段叠加信任策略（来源、安装确认等）。
    pub(crate) fn require_permission(
        &self,
        package_id: &PackageId,
        permission: &str,
    ) -> Result<()> {
        let package = self
            .packages
            .iter()
            .find(|record| &record.manifest.id == package_id)
            .ok_or_else(|| RuntimeError::not_found(format!("注册包 {package_id}")))?;
        let declared = package
            .manifest
            .permissions
            .iter()
            .any(|declared| declared.is_known() && declared.as_str() == permission);
        if declared {
            Ok(())
        } else {
            Err(RuntimeError::PermissionDenied {
                package: package_id.to_string(),
                permission: permission.to_string(),
            })
        }
    }

    /// 面向 API/CLI 的注册快照。
    pub fn snapshot_json(&self) -> Value {
        let packages: Vec<Value> = self
            .packages
            .iter()
            .map(|record| {
                let manifest = &record.manifest;
                json!({
                    "id": manifest.id,
                    "version": manifest.version,
                    "source": record.source.as_str(),
                    "trust": record.source.trust_level(),
                    "root": record.root.display().to_string(),
                    "display": manifest.display,
                    "warnings": record.warnings,
                    "dependencies": manifest.dependencies,
                    "contributions": manifest.contributions.iter().map(|contribution| json!({
                        "kind": contribution.kind.as_str(),
                        "id": contribution.id,
                        "display": contribution.display,
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();

        let modules: Vec<Value> = self
            .modules
            .values()
            .map(|module| {
                json!({
                    "ref": module.reference.to_string(),
                    "package": module.package_id,
                    "version": module.package_version,
                    "source": module.source.as_str(),
                    "display": module.display,
                    "module_type": module.meta.module_type,
                    "inputs": module.meta.contract.ports.inputs,
                    "outputs": module.meta.contract.ports.outputs,
                    "config_inputs": module.meta.contract.config_inputs,
                    "control": module.meta.contract.control,
                    "interaction": module.meta.contract.interaction,
                    "implementation": module.meta.implementation,
                    "limits": module.meta.limits,
                    "ui": self.resolved_ui(&module.package_id, module.meta.ui.as_deref()),
                })
            })
            .collect();

        let executors: Vec<Value> = self
            .executors
            .values()
            .map(|executor| {
                json!({
                    "ref": executor.reference.to_string(),
                    "package": executor.package_id,
                    "version": executor.package_version,
                    "source": executor.source.as_str(),
                    "languages": executor.meta.languages,
                    "transport": executor.meta.transport,
                    "protocol": executor.meta.protocol,
                    "entry": executor.meta.entry,
                    "capabilities": executor.meta.capabilities,
                })
            })
            .collect();

        let agent_runtimes: Vec<Value> = self
            .agent_runtimes
            .values()
            .map(|runtime| {
                json!({
                    "ref": runtime.reference.to_string(),
                    "package": runtime.package_id,
                    "version": runtime.package_version,
                    "source": runtime.source.as_str(),
                    "execution": runtime.meta.execution,
                    "capabilities": runtime.meta.capabilities,
                    "config_schema": runtime.meta.config_schema,
                })
            })
            .collect();

        let models: Vec<Value> = self
            .models
            .values()
            .map(|model| {
                json!({
                    "ref": model.reference.to_string(),
                    "package": model.package_id,
                    "version": model.package_version,
                    "source": model.source.as_str(),
                    "display": model.display,
                    "provider": model.meta.provider,
                    "model": model.meta.model,
                    "modalities": model.meta.modalities,
                    "context_window": model.meta.context_window,
                    "max_output_tokens": model.meta.max_output_tokens,
                    "capabilities": model.meta.capabilities,
                    "params_schema": model.meta.params_schema,
                    "secret_refs": model.meta.secret_refs,
                    "ui": self.resolved_ui(&model.package_id, model.meta.ui.as_deref()),
                })
            })
            .collect();

        let api_adapters: Vec<Value> = self
            .api_adapters
            .values()
            .map(|adapter| {
                json!({
                    "ref": adapter.reference.to_string(),
                    "package": adapter.package_id,
                    "version": adapter.package_version,
                    "source": adapter.source.as_str(),
                    "display": adapter.display,
                    "protocol": adapter.meta.protocol,
                    "execution": adapter.meta.execution,
                    "config_schema": adapter.meta.config_schema,
                    "ui": self.resolved_ui(&adapter.package_id, adapter.meta.ui.as_deref()),
                })
            })
            .collect();

        json!({
            "framework_version": crate::FRAMEWORK_VERSION,
            "gateway_policy": {
                "mode": if self.policy.enabled { "enforced" } else { "development" },
                "protocol": GATEWAY_PROTOCOL,
                "protocol_version": GATEWAY_WIRE_VERSION,
                "source": GATEWAY_PACKAGE,
                "official_package_verified": self.gateway_verified,
                "canonical_origin": self.policy.canonical_origin,
            },
            "packages": packages,
            "modules": modules,
            "ui_components": self.ui_components().map(|ui| json!({
                "ref": ui.reference, "package": ui.package_id, "version": ui.package_version,
                "entry": ui.meta.entry, "bridge": ui.meta.bridge, "mounts": ui.meta.mounts,
                "capabilities": ui.meta.capabilities, "props_schema": ui.meta.props_schema,
            })).collect::<Vec<_>>(),
            "executors": executors,
            "agent_runtimes": agent_runtimes,
            "models": models,
            "api_adapters": api_adapters,
            "warnings": self.warnings,
            "errors": self.load_errors.iter().map(|error| json!({
                "manifest": error.manifest_path.display().to_string(),
                "message": error.message,
            })).collect::<Vec<_>>(),
        })
    }
}

fn fallback_display(id: &kemo_contracts::ids::ContributionId) -> Display {
    Display {
        name: id.to_string(),
        description: None,
        icon: None,
        category: None,
        tags: None,
        homepage: None,
    }
}

/// 执行器是否声明常驻复用能力（清单 `capabilities.resident`）。
fn executor_is_resident(meta: &ExecutorMeta) -> bool {
    meta.capabilities
        .as_ref()
        .and_then(|capabilities| capabilities.get("resident"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn resolve_executor_program(executor: &ExecutorEntry) -> Result<PathBuf> {
    if executor.meta.transport != "process" {
        return Err(RuntimeError::Executor(format!(
            "执行器 {} 的 transport={} 暂不支持（Phase 0 只支持 process）",
            executor.reference, executor.meta.transport
        )));
    }
    let entry = executor.meta.entry.as_deref().ok_or_else(|| {
        RuntimeError::Executor(format!("执行器 {} 缺少 entry", executor.reference))
    })?;
    ensure_safe_relative(entry)?;
    Ok(executor.root.join(entry))
}

/// 拒绝绝对路径、盘符、`..` 与空路径，防止扩展把入口指到包目录之外。
pub fn ensure_safe_relative(path: &str) -> Result<()> {
    if path.is_empty() {
        return Err(RuntimeError::Executor("入口路径不能为空".to_string()));
    }
    let candidate = Path::new(path);
    if candidate.is_absolute() {
        return Err(RuntimeError::Executor(format!(
            "入口路径不能是绝对路径：{path}"
        )));
    }
    for component in candidate.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => {
                return Err(RuntimeError::Executor(format!(
                    "入口路径不能包含 `..`：{path}"
                )))
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(RuntimeError::Executor(format!(
                    "入口路径不能越出包目录：{path}"
                )))
            }
        }
    }
    Ok(())
}

fn generic_entry<T>(record: &PackageRecord, reference: &QualifiedRef, meta: T) -> GenericEntry<T> {
    let contribution = record
        .manifest
        .contributions
        .iter()
        .find(|candidate| candidate.id == reference.contribution);
    GenericEntry {
        reference: reference.clone(),
        package_id: record.manifest.id.clone(),
        package_version: record.manifest.version.clone(),
        display: contribution.and_then(|value| value.display.clone()),
        meta,
        root: record.root.clone(),
        source: record.source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_package(permissions: &str) -> PackageRecord {
        let raw = format!(
            r#"{{
              "schema_version": 1,
              "id": "test.permission",
              "version": "0.1.0",
              "display": {{ "name": "权限测试包" }},
              "permissions": [{permissions}],
              "contributions": [
                {{
                  "kind": "executor",
                  "id": "echo-exec",
                  "languages": ["javascript"],
                  "transport": "process",
                  "protocol": "kemo.contracts/executor/v1",
                  "entry": "runner.js"
                }},
                {{
                  "kind": "module",
                  "id": "echo",
                  "module_type": "script",
                  "contract": {{ "ports": {{ "inputs": [], "outputs": [] }} }},
                  "implementation": {{
                    "type": "executor",
                    "executor": "test.permission/echo-exec",
                    "entry": "hit.js"
                  }}
                }}
              ]
            }}"#
        );
        let manifest = PackageManifest::from_json_str(&raw).expect("manifest");
        PackageRecord {
            manifest,
            manifest_path: PathBuf::from("test.permission/kemo.manifest.json"),
            root: PathBuf::from("test.permission"),
            source: ExtensionSource::Dev,
            warnings: Vec::new(),
        }
    }

    #[test]
    fn executor_without_process_spawn_permission_is_denied() {
        let registry =
            Registry::from_packages(vec![synthetic_package("\"workspace.read\"")], Vec::new());
        let module_ref = QualifiedRef::parse("test.permission/echo").expect("ref");
        let error = registry
            .resolve_execution(&module_ref)
            .expect_err("should be denied");
        assert!(
            matches!(error, RuntimeError::PermissionDenied { ref permission, .. } if permission == "process.spawn"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn executor_with_process_spawn_permission_resolves() {
        let registry = Registry::from_packages(
            vec![synthetic_package("\"workspace.read\", \"process.spawn\"")],
            Vec::new(),
        );
        let module_ref = QualifiedRef::parse("test.permission/echo").expect("ref");
        let resolved = registry.resolve_execution(&module_ref).expect("resolved");
        assert_eq!(resolved.binding_entry, "hit.js");
        assert_eq!(resolved.executor.to_string(), "test.permission/echo-exec");
    }

    #[test]
    fn rejects_escaping_entries() {
        assert!(ensure_safe_relative("executor.js").is_ok());
        assert!(ensure_safe_relative("./executor.js").is_ok());
        assert!(ensure_safe_relative("scripts/run.js").is_ok());
        assert!(ensure_safe_relative("../outside.js").is_err());
        assert!(ensure_safe_relative("C:/windows/system32/cmd.exe").is_err());
        assert!(ensure_safe_relative("/etc/passwd").is_err());
    }

    fn synthetic_agent_package() -> PackageRecord {
        let raw = r#"{
          "schema_version": 1,
          "id": "test.agent",
          "version": "0.1.0",
          "display": { "name": "Agent 运行器测试包" },
          "permissions": ["process.spawn"],
          "contributions": [
            {
              "kind": "executor",
              "id": "echo-exec",
              "languages": ["javascript"],
              "transport": "process",
              "protocol": "kemo.contracts/executor/v1",
              "entry": "runner.js"
            },
            {
              "kind": "agent_runtime",
              "id": "echo-runtime",
              "execution": {
                "executor": "test.agent/echo-exec",
                "entry": "runtime/run.js",
                "args": ["--runtime", "echo"]
              }
            },
            {
              "kind": "module",
              "id": "agent-node",
              "module_type": "agent",
              "contract": { "ports": { "inputs": [], "outputs": [] } },
              "implementation": {
                "type": "agent_runtime",
                "runtime": "test.agent/echo-runtime",
                "args": ["--module"]
              }
            }
          ]
        }"#;
        let manifest = PackageManifest::from_json_str(raw).expect("manifest");
        PackageRecord {
            manifest,
            manifest_path: PathBuf::from("test.agent/kemo.manifest.json"),
            root: PathBuf::from("test.agent"),
            source: ExtensionSource::Dev,
            warnings: Vec::new(),
        }
    }

    #[test]
    fn agent_runtime_module_resolves_to_runtime_execution() {
        let registry = Registry::from_packages(vec![synthetic_agent_package()], Vec::new());
        let module_ref = QualifiedRef::parse("test.agent/agent-node").expect("ref");
        let resolved = registry.resolve_execution(&module_ref).expect("resolved");
        assert_eq!(resolved.executor.to_string(), "test.agent/echo-exec");
        assert_eq!(resolved.binding_entry, "runtime/run.js");
        assert_eq!(resolved.working_dir, PathBuf::from("test.agent"));
        assert_eq!(resolved.args, vec!["--runtime", "echo", "--module"]);
        assert!(registry
            .agent_runtime(&QualifiedRef::parse("test.agent/echo-runtime").expect("runtime ref"))
            .is_some());
    }

    #[test]
    fn only_registered_agent_choices_can_override_the_default() {
        let mut package = synthetic_agent_package();
        let mut doc = serde_json::to_value(&package.manifest).unwrap();
        let mut other = doc["contributions"][1].clone();
        other["id"] = json!("other");
        other["execution"]["entry"] = json!("runtime/other.js");
        doc["contributions"].as_array_mut().unwrap().push(other);
        doc["contributions"][2]["implementation"]["runtime_choices"] =
            json!({"Echo": "test.agent/echo-runtime", "Other": "test.agent/other"});
        package.manifest = PackageManifest::from_json_str(&doc.to_string()).unwrap();
        let registry = Registry::from_packages(vec![package], Vec::new());
        let name = QualifiedRef::parse("test.agent/agent-node").unwrap();
        assert_eq!(
            registry.resolve_execution(&name).unwrap().binding_entry,
            "runtime/run.js"
        );
        assert_eq!(
            registry
                .resolve_configured_execution(&name, &json!({"agent":"Other"}))
                .unwrap()
                .binding_entry,
            "runtime/other.js"
        );
        for value in [json!("test.agent/other"), json!("../run.js"), Value::Null] {
            assert!(registry
                .resolve_configured_execution(&name, &json!({"agent":value}))
                .is_err());
        }
    }

    fn synthetic_http_package(permissions: &str) -> PackageRecord {
        let raw = format!(
            r#"{{
              "schema_version": 1,
              "id": "test.remote",
              "version": "0.1.0",
              "display": {{ "name": "远程执行测试包" }},
              "permissions": [{permissions}],
              "contributions": [
                {{
                  "kind": "executor",
                  "id": "remote-exec",
                  "languages": ["http"],
                  "transport": "http",
                  "protocol": "kemo.contracts/executor/v1",
                  "entry": "http://127.0.0.1:8099/kemo/executor/execute"
                }},
                {{
                  "kind": "module",
                  "id": "transform",
                  "module_type": "script",
                  "contract": {{ "ports": {{ "inputs": [], "outputs": [] }} }},
                  "implementation": {{
                    "type": "executor",
                    "executor": "test.remote/remote-exec",
                    "entry": "tasks/transform"
                  }}
                }}
              ]
            }}"#
        );
        let manifest = PackageManifest::from_json_str(&raw).expect("manifest");
        PackageRecord {
            manifest,
            manifest_path: PathBuf::from("test.remote/kemo.manifest.json"),
            root: PathBuf::from("test.remote"),
            source: ExtensionSource::Dev,
            warnings: Vec::new(),
        }
    }

    #[test]
    fn http_executor_resolves_with_network_permission() {
        let registry = Registry::from_packages(
            vec![synthetic_http_package("\"workspace.read\", \"network\"")],
            Vec::new(),
        );
        let module_ref = QualifiedRef::parse("test.remote/transform").expect("ref");
        let resolved = registry.resolve_execution(&module_ref).expect("resolved");
        assert_eq!(resolved.transport, "http");
        assert_eq!(
            resolved.endpoint.as_deref(),
            Some("http://127.0.0.1:8099/kemo/executor/execute")
        );
        assert_eq!(resolved.binding_entry, "tasks/transform");
        assert!(!resolved.resident);
        assert_eq!(resolved.executor_entry, PathBuf::new());
    }

    #[test]
    fn http_executor_requires_network_permission() {
        let registry = Registry::from_packages(
            vec![synthetic_http_package("\"process.spawn\"")],
            Vec::new(),
        );
        let module_ref = QualifiedRef::parse("test.remote/transform").expect("ref");
        let error = registry
            .resolve_execution(&module_ref)
            .expect_err("should be denied");
        assert!(
            matches!(error, RuntimeError::PermissionDenied { ref permission, .. } if permission == "network"),
            "unexpected error: {error}"
        );
    }
}
