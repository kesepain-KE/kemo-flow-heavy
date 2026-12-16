//! KEMO Gateway 独占策略。
//!
//! 这里是「生产只允许 KEMO 官方网关 + Kemo Protocol 2.0」的唯一事实源：
//! 配置解析、URL 规范化、官方贡献身份校验、官方包摘要、目录响应校验与
//! 错误码都集中在本模块，而不是散落在 registry / server / 扩展 JS 中。
//!
//! L2 语义：本模块约束的是**注册与发现入口**（官方适配器身份、协议、
//! 执行器绑定）以及宿主主动发起的网络访问（目录与探活固定到
//! canonical origin、禁止重定向/代理）。注册包内进程仍然运行在宿主
//! 机器上，进程内网络访问的强隔离属于 L3（OS 级出口隔离），本模块
//! 不假装已经阻止它。

use crate::config::GatewayConfig;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use kemo_contracts::{
    Contribution, ContributionKind, ManifestPolicy, PackageManifest, QualifiedRef,
    EXCLUSIVE_GATEWAY_ADAPTER, EXCLUSIVE_GATEWAY_PACKAGE, EXCLUSIVE_GATEWAY_PROTOCOL,
    EXCLUSIVE_GATEWAY_WIRE_VERSION,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 官方注册包 ID。
pub const GATEWAY_PACKAGE: &str = EXCLUSIVE_GATEWAY_PACKAGE;
/// 官方 api_adapter 贡献 ID。
pub const GATEWAY_ADAPTER: &str = EXCLUSIVE_GATEWAY_ADAPTER;
/// 官方协议标识（注册包 api_adapter.protocol）。
pub const GATEWAY_PROTOCOL: &str = EXCLUSIVE_GATEWAY_PROTOCOL;
/// Kemo Protocol 线协议版本。
pub const GATEWAY_WIRE_VERSION: &str = EXCLUSIVE_GATEWAY_WIRE_VERSION;
/// 官方执行器贡献 ID。
pub const GATEWAY_EXECUTOR: &str = "gateway-executor";
/// 官方适配器实现入口。
pub const GATEWAY_ADAPTER_ENTRY: &str = "adapters/kemo-gateway.js";
/// 官方包摘要算法版本。
pub const GATEWAY_DIGEST_ALGORITHM: &str = "kemo-gateway-digest-v1";

pub const DEFAULT_BASE_URL: &str = "http://127.0.0.1:8531";
pub const DEFAULT_CATALOG_TTL_SECS: u64 = 30;
pub const DEFAULT_REQUEST_TIMEOUT_SECS: u64 = 10;
pub const DEFAULT_EXEC_TIMEOUT_SECS: u64 = 120;
pub const MIN_CATALOG_TTL_SECS: u64 = 1;
pub const MAX_CATALOG_TTL_SECS: u64 = 300;
pub const MIN_REQUEST_TIMEOUT_SECS: u64 = 1;
pub const MAX_REQUEST_TIMEOUT_SECS: u64 = 60;
pub const MIN_EXEC_TIMEOUT_SECS: u64 = 1;
pub const MAX_EXEC_TIMEOUT_SECS: u64 = 600;
pub const MAX_CATALOG_MODELS: usize = 10_000;

/// 仅收紧本次执行计划，不改注册表、用户连线或旧版单文件契约。
pub(crate) fn resolve_agent_delivery(
    node: &mut crate::workflow::ResolvedNode,
    edges: &[crate::workflow::WorkflowEdge],
) -> Result<(), String> {
    let module = &mut node.module;
    if module.reference.package.as_str() != GATEWAY_PACKAGE
        || module.reference.contribution.as_str() != "gateway_agent"
        || module.contract.output("files").is_none()
    {
        return Ok(());
    }
    let config = &node.definition.config;
    let name = config["output_file"].as_str().unwrap_or_default();
    let mode = match &config["delivery"] {
        Value::Null if name.is_empty() => "text",
        Value::Null => "named",
        Value::String(mode) => mode.as_str(),
        _ => return Err("交付方式无效".into()),
    };
    let enabled = match mode {
        "named" if name.trim().is_empty() => return Err("请填写交付文件名".into()),
        "named" => "file",
        "auto" => "files",
        "text" => "",
        _ => return Err("交付方式无效".into()),
    };
    if config["tools"] == false && mode != "text" {
        return Err("文件交付需要先恢复原生工具".into());
    }
    for port in &mut module.contract.outputs {
        if !matches!(port.id.as_str(), "file" | "files") {
            continue;
        }
        if let Some(edge) = edges
            .iter()
            .find(|e| e.source_port.as_deref() == Some(&port.id))
        {
            if port.id != enabled {
                let hint = if port.id == "file" {
                    "交付文件需选择「指定文件」"
                } else {
                    "交付文件组需选择「自动收集」"
                };
                return Err(format!(
                    "连线 {} 与交付方式不符：{hint}，或移除此连线",
                    edge.id
                ));
            }
            port.required = true;
        }
    }
    Ok(())
}

/// 官方执行器引用。
pub fn official_executor_ref() -> QualifiedRef {
    QualifiedRef {
        package: kemo_contracts::PackageId::parse(GATEWAY_PACKAGE)
            .expect("GATEWAY_PACKAGE 必须是合法包 ID"),
        contribution: kemo_contracts::ContributionId::parse(GATEWAY_EXECUTOR)
            .expect("GATEWAY_EXECUTOR 必须是合法贡献 ID"),
    }
}

/// 官方适配器引用。
pub fn official_adapter_ref() -> QualifiedRef {
    QualifiedRef {
        package: kemo_contracts::PackageId::parse(GATEWAY_PACKAGE)
            .expect("GATEWAY_PACKAGE 是合法的包 ID 常量"),
        contribution: kemo_contracts::ContributionId::parse(GATEWAY_ADAPTER)
            .expect("GATEWAY_ADAPTER 是合法的贡献 ID 常量"),
    }
}

/// 宿主侧解析后的不可变网关策略配置。只在宿主启动时构建一次。
#[derive(Clone)]
pub struct GatewayPolicyConfig {
    /// 独占模式开关；`false` 仅用于显式声明的本地开发/测试模式。
    pub enabled: bool,
    /// 规范化后的网关根地址（scheme://host[:port]，无路径/查询/片段）。
    pub base_url: String,
    /// 与 `base_url` 相同的 canonical origin（单独字段便于审计与比较）。
    pub canonical_origin: String,
    /// 发布流水线注入的官方包摘要（64 位小写十六进制）；`None` 表示未提供。
    pub package_sha256: Option<String>,
    pub catalog_ttl: Duration,
    pub request_timeout: Duration,
    pub exec_timeout: Duration,
}

impl std::fmt::Debug for GatewayPolicyConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayPolicyConfig")
            .field("enabled", &self.enabled)
            .field("base_url", &self.base_url)
            .field("canonical_origin", &self.canonical_origin)
            .field(
                "package_sha256",
                &self.package_sha256.as_deref().map(mask_secret),
            )
            .field("catalog_ttl", &self.catalog_ttl)
            .field("request_timeout", &self.request_timeout)
            .field("exec_timeout", &self.exec_timeout)
            .finish()
    }
}

impl Default for GatewayPolicyConfig {
    fn default() -> Self {
        Self::disabled()
    }
}

impl GatewayPolicyConfig {
    /// 非独占模式（契约测试、离线工具、显式开发模式）。
    pub fn disabled() -> Self {
        Self {
            enabled: false,
            base_url: DEFAULT_BASE_URL.to_string(),
            canonical_origin: DEFAULT_BASE_URL.to_string(),
            package_sha256: None,
            catalog_ttl: Duration::from_secs(DEFAULT_CATALOG_TTL_SECS),
            request_timeout: Duration::from_secs(DEFAULT_REQUEST_TIMEOUT_SECS),
            exec_timeout: Duration::from_secs(DEFAULT_EXEC_TIMEOUT_SECS),
        }
    }

    /// 从环境变量构建。宿主启动时调用一次。
    ///
    /// - `KEMO_GATEWAY_ONLY`：默认 `true`；`false/0/off` 进入显式本地开发模式。
    /// - `KEMO_GATEWAY_BASE_URL`：默认 `http://127.0.0.1:8531`。
    /// - `KEMO_GATEWAY_PACKAGE_SHA256`：独占模式下必填（发布产物计算值）。
    /// - `KEMO_GATEWAY_CATALOG_TTL_SECS` / `KEMO_GATEWAY_TIMEOUT_SECS` /
    ///   `KEMO_GATEWAY_EXEC_TIMEOUT_SECS`。
    pub fn load_from_env() -> Result<Self, GatewayPolicyError> {
        Self::from_env_lookup(|key| std::env::var(key).ok())
    }

    /// 与 [`Self::load_from_env`] 相同，但通过注入的读取器取环境变量（测试友好）。
    pub fn from_env_lookup<F>(lookup: F) -> Result<Self, GatewayPolicyError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let config = GatewayConfig::from_env_lookup(&lookup)
            .map_err(|e| GatewayPolicyError::InvalidConfig(e.to_string()))?;
        Self::from_config(&config)
    }

    pub fn from_config(config: &GatewayConfig) -> Result<Self, GatewayPolicyError> {
        let base_url = configured_origin(config)?;
        let package_sha256 = if config.package_sha256.is_empty() && !config.only {
            None
        } else {
            Some(normalize_sha256(&config.package_sha256).ok_or_else(|| {
                GatewayPolicyError::InvalidConfig(
                    "需要 64 位十六进制官方包摘要（kemo gateway digest）；本地开发请显式设置 gateway.only=false".into(),
                )
            })?)
        };
        Ok(Self {
            enabled: config.only,
            canonical_origin: base_url.clone(),
            base_url,
            package_sha256,
            catalog_ttl: Duration::from_secs(config.catalog_ttl_seconds),
            request_timeout: Duration::from_secs(config.request_timeout_seconds),
            exec_timeout: Duration::from_secs(config.exec_timeout_seconds),
        })
    }

    /// 转换为 contracts 的清单校验策略。
    pub fn manifest_policy(&self) -> ManifestPolicy {
        ManifestPolicy {
            gateway_only: self.enabled,
        }
    }

    /// 是否为严格独占模式。
    pub fn is_enforced(&self) -> bool {
        self.enabled
    }

    /// 策略快照（用于 `snapshot_json`；不含密钥、base_url 仅展示 origin）。
    pub fn snapshot_json(&self) -> Value {
        serde_json::json!({
            "mode": if self.enabled { "enforced" } else { "development" },
            "protocol": GATEWAY_PROTOCOL,
            "protocol_version": GATEWAY_WIRE_VERSION,
            "source": GATEWAY_PACKAGE,
            "official_package_verified": self.package_sha256.is_some(),
            "canonical_origin": self.canonical_origin,
        })
    }
}

/// 从环境变量读取网关密钥（空值视作未配置）。密钥不进入策略结构、不落盘。
pub fn gateway_api_key_from_env() -> Option<String> {
    std::env::var("KEMO_GATEWAY_API_KEY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// 策略错误。错误码同时用于 HTTP 层与日志，保持稳定。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GatewayPolicyError {
    #[error("KEMO Gateway 未配置（缺少 KEMO_GATEWAY_BASE_URL/密钥）：{0}")]
    NotConfigured(String),
    #[error("KEMO Gateway 策略配置无效：{0}")]
    InvalidConfig(String),
    #[error("官方注册包未注册或身份不符：{0}")]
    PackageNotOfficial(String),
    #[error("非官方贡献被独占策略拒绝：{0}")]
    ContributionNotOfficial(String),
    #[error("协议不匹配：期望 {expected}，实际 {actual}")]
    ProtocolMismatch { expected: String, actual: String },
    #[error("节点不得覆盖网关 origin：{0}")]
    OriginOverrideForbidden(String),
    #[error("节点不得携带网关密钥（api_key）")]
    KeyInNodeForbidden,
    #[error("模型不可用：{0}")]
    ModelUnavailable(String),
    #[error("官方包摘要不匹配：期望 {expected}，实际 {actual}")]
    PackageDigestMismatch { expected: String, actual: String },
    #[error("网关目录不可达：{0}")]
    CatalogUnavailable(String),
    #[error("网关目录协议错误：{0}")]
    CatalogProtocolError(String),
    #[error("网关鉴权失败：{0}")]
    CatalogAuthFailed(String),
    #[error("网关目录为空")]
    CatalogEmpty,
    #[error("I/O 错误：{0}")]
    Io(String),
}

impl GatewayPolicyError {
    /// 稳定错误码（供 HTTP JSON 与前端展示）。
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured(_) => "gateway_not_configured",
            Self::InvalidConfig(_) => "gateway_policy_config_invalid",
            Self::PackageNotOfficial(_) => "gateway_package_not_official",
            Self::ContributionNotOfficial(_) => "gateway_policy_violation",
            Self::ProtocolMismatch { .. } => "gateway_protocol_mismatch",
            Self::OriginOverrideForbidden(_) => "gateway_origin_override_forbidden",
            Self::KeyInNodeForbidden => "gateway_key_in_node_forbidden",
            Self::ModelUnavailable(_) => "gateway_model_unavailable",
            Self::PackageDigestMismatch { .. } => "gateway_package_digest_mismatch",
            Self::CatalogUnavailable(_) => "gateway_unavailable",
            Self::CatalogProtocolError(_) => "gateway_protocol_error",
            Self::CatalogAuthFailed(_) => "gateway_auth_failed",
            Self::CatalogEmpty => "gateway_catalog_empty",
            Self::Io(_) => "gateway_io_error",
        }
    }
}

/// 日志脱敏：保留前 8 位，其余替换。
pub fn mask_secret(secret: &str) -> String {
    let prefix: String = secret.chars().take(8).collect();
    format!("{prefix}…")
}

pub(crate) fn parse_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Some(true),
        "false" | "0" | "no" | "off" => Some(false),
        _ => None,
    }
}

pub(crate) fn configured_origin(config: &GatewayConfig) -> Result<String, GatewayPolicyError> {
    let (_, origin) = canonicalize_base_url(&config.base_url).map_err(|_| {
        GatewayPolicyError::InvalidConfig("网关地址不是有效的 HTTP(S) origin".into())
    })?;
    if config.only
        && origin.starts_with("http://")
        && !base_url_is_loopback(&origin)
        && !config.allow_insecure_http
    {
        return Err(GatewayPolicyError::InvalidConfig(
            "非回环独占网关默认要求 HTTPS".into(),
        ));
    }
    Ok(origin)
}

pub(crate) fn normalize_sha256(raw: &str) -> Option<String> {
    let value = raw.trim().to_ascii_lowercase();
    if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(value)
}

/// 规范化网关根地址，返回 `(base_url, canonical_origin)`。
///
/// 规则（与方案 03 一致）：
/// - 仅 `http`/`https`；
/// - 禁止 userinfo（`user:pass@`）、查询串、片段；
/// - 路径只允许空或 `/`（禁止 `/v1` 之类的子路径）；
/// - scheme/host 小写，去掉默认端口（80/443）与尾部 `/`；
/// - 拒绝通配符、空白、控制字符与反斜杠。
pub fn canonicalize_base_url(raw: &str) -> Result<(String, String), GatewayPolicyError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能为空".to_string(),
        ));
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能包含空白或控制字符".to_string(),
        ));
    }
    if trimmed.contains('\\') {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能包含反斜杠".to_string(),
        ));
    }
    let (scheme, rest) = trimmed.split_once("://").ok_or_else(|| {
        GatewayPolicyError::InvalidConfig(format!("网关地址缺少 scheme：{trimmed:?}"))
    })?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(GatewayPolicyError::InvalidConfig(format!(
            "网关地址只允许 http/https（实际 {scheme:?}）"
        )));
    }
    if rest.contains('?') {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能包含查询串".to_string(),
        ));
    }
    if rest.contains('#') {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能包含片段".to_string(),
        ));
    }
    if rest.contains('@') {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能包含 userinfo".to_string(),
        ));
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if !path.is_empty() && path != "/" {
        return Err(GatewayPolicyError::InvalidConfig(format!(
            "网关地址路径只允许空或 \"/\"（实际 {path:?}）"
        )));
    }
    if authority.is_empty() {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址缺少主机名".to_string(),
        ));
    }
    if authority == "*" || authority.starts_with("*.") {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址不能是通配符主机".to_string(),
        ));
    }

    let (host, port) = split_host_port(authority)?;
    if host.is_empty() {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关地址缺少主机名".to_string(),
        ));
    }
    let host = host.to_ascii_lowercase();
    if host.starts_with('[') || host.ends_with(']') {
        // IPv6 字面量：保留方括号形式，仅做小写。
        if !(host.starts_with('[') && host.ends_with(']')) {
            return Err(GatewayPolicyError::InvalidConfig(
                "IPv6 地址必须使用 [..] 形式".to_string(),
            ));
        }
    }

    let default_port = if scheme == "http" { 80 } else { 443 };
    let authority = match port {
        Some(port) if port != default_port => format!("{host}:{port}"),
        Some(_) => host,
        None => host,
    };
    let origin = format!("{scheme}://{authority}");
    Ok((origin.clone(), origin))
}

fn split_host_port(authority: &str) -> Result<(String, Option<u16>), GatewayPolicyError> {
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, tail) = rest
            .split_once(']')
            .ok_or_else(|| GatewayPolicyError::InvalidConfig("IPv6 地址缺少 ]".to_string()))?;
        let port = match tail {
            "" => None,
            _ => Some(tail.strip_prefix(':').ok_or_else(|| {
                GatewayPolicyError::InvalidConfig("IPv6 地址端口格式无效".to_string())
            })?),
        };
        let port = match port {
            Some(raw) => Some(parse_port(raw)?),
            None => None,
        };
        return Ok((format!("[{host}]"), port));
    }
    match authority.rsplit_once(':') {
        Some((host, raw_port)) => Ok((host.to_string(), Some(parse_port(raw_port)?))),
        None => Ok((authority.to_string(), None)),
    }
}

fn parse_port(raw: &str) -> Result<u16, GatewayPolicyError> {
    let port: u16 = raw
        .parse()
        .map_err(|_| GatewayPolicyError::InvalidConfig(format!("网关端口无效：{raw:?}")))?;
    if port == 0 {
        return Err(GatewayPolicyError::InvalidConfig(
            "网关端口不能为 0".to_string(),
        ));
    }
    Ok(port)
}

/// 判断规范化 origin 是否为本机回环（独占模式下 http 的本地开发豁免）。
fn base_url_is_loopback(canonical_origin: &str) -> bool {
    let Some(rest) = canonical_origin.strip_prefix("http://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    let host = match split_host_port(authority) {
        Ok((host, _)) => host,
        Err(_) => return false,
    };
    host == "localhost"
        || host == "127.0.0.1"
        || host.starts_with("127.")
        || host == "[::1]"
        || host == "::1"
}

/// 校验一个贡献是否符合独占策略。由 `Registry::register_package` 调用。
pub fn validate_contribution(
    manifest: &PackageManifest,
    contribution: &Contribution,
    policy: &GatewayPolicyConfig,
) -> Result<(), GatewayPolicyError> {
    if !policy.enabled {
        return Ok(());
    }
    match contribution.kind {
        ContributionKind::ApiAdapter => {
            let meta = contribution
                .api_adapter_meta()
                .map_err(|error| GatewayPolicyError::ContributionNotOfficial(error.to_string()))?
                .ok_or_else(|| {
                    GatewayPolicyError::ContributionNotOfficial(format!(
                        "api_adapter 贡献 {:?} 缺少字段",
                        contribution.id
                    ))
                })?;
            if manifest.id.as_str() != GATEWAY_PACKAGE {
                return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                    "包 {} 声明了 api_adapter，独占模式下只有官方包 {GATEWAY_PACKAGE} 可以注册适配器",
                    manifest.id
                )));
            }
            if contribution.id.as_str() != GATEWAY_ADAPTER {
                return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                    "官方包中的 api_adapter 必须为 {GATEWAY_ADAPTER}（实际 {:?}）",
                    contribution.id
                )));
            }
            if meta.protocol != GATEWAY_PROTOCOL {
                return Err(GatewayPolicyError::ProtocolMismatch {
                    expected: GATEWAY_PROTOCOL.to_string(),
                    actual: meta.protocol.clone(),
                });
            }
            let expected_executor = QualifiedRef {
                package: kemo_contracts::PackageId::parse(GATEWAY_PACKAGE)
                    .expect("GATEWAY_PACKAGE 是合法的包 ID 常量"),
                contribution: kemo_contracts::ContributionId::parse(GATEWAY_EXECUTOR)
                    .expect("GATEWAY_EXECUTOR 是合法的贡献 ID 常量"),
            };
            if meta.execution.executor != expected_executor {
                return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                    "官方适配器必须绑定执行器 {}/{}（实际 {}/{}）",
                    expected_executor.package,
                    expected_executor.contribution,
                    meta.execution.executor.package,
                    meta.execution.executor.contribution
                )));
            }
            if meta.execution.entry != GATEWAY_ADAPTER_ENTRY {
                return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                    "官方适配器入口必须是 {GATEWAY_ADAPTER_ENTRY}（实际 {:?}）",
                    meta.execution.entry
                )));
            }
        }
        ContributionKind::Model => {
            if manifest.id.as_str() != GATEWAY_PACKAGE {
                return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                    "独占模式下禁止非官方包 {} 贡献 model {:?}",
                    manifest.id, contribution.id
                )));
            }
            let meta = contribution
                .model_meta()
                .map_err(|error| GatewayPolicyError::ContributionNotOfficial(error.to_string()))?
                .ok_or_else(|| {
                    GatewayPolicyError::ContributionNotOfficial(format!(
                        "官方包内 model 贡献 {:?} 缺少字段",
                        contribution.id
                    ))
                })?;
            if !meta.declarative_only {
                return Err(GatewayPolicyError::ContributionNotOfficial(format!(
                    "官方包内 model {:?} 必须标记 declarative_only=true（仅声明性元数据）",
                    contribution.id
                )));
            }
        }
        _ => {}
    }
    Ok(())
}

/// 计算官方包规范摘要（`kemo-gateway-digest-v1`）。
///
/// 参与文件：`kemo.manifest.json`、`runner.js`、`adapters/**`、`agent/**`、
/// `lib/**`、`modules/**`。路径使用 `/`，每个文件先计算
/// `sha256(path + "\0" + bytes)`，按路径排序后拼接，再整体 sha256。
/// 排除 `ui/**`、测试目录、`node_modules` 与日志文件。
pub fn compute_package_digest(root: &Path) -> Result<String, GatewayPolicyError> {
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    collect_digest_files(root, root, &mut files)?;
    files.sort_by(|left, right| left.0.cmp(&right.0));

    let mut outer = Sha256::new();
    outer.update(GATEWAY_DIGEST_ALGORITHM.as_bytes());
    outer.update([0u8]);
    for (relative, absolute) in files {
        let bytes = std::fs::read(&absolute).map_err(|error| {
            GatewayPolicyError::Io(format!("读取 {} 失败：{error}", absolute.display()))
        })?;
        let mut inner = Sha256::new();
        inner.update(relative.as_bytes());
        inner.update([0u8]);
        inner.update(&bytes);
        outer.update(inner.finalize());
    }
    Ok(hex_lower(outer.finalize().as_slice()))
}

fn collect_digest_files(
    root: &Path,
    directory: &Path,
    out: &mut Vec<(String, PathBuf)>,
) -> Result<(), GatewayPolicyError> {
    let entries = std::fs::read_dir(directory).map_err(|error| {
        GatewayPolicyError::Io(format!("读取目录 {} 失败：{error}", directory.display()))
    })?;
    for entry in entries {
        let entry = entry.map_err(|error| {
            GatewayPolicyError::Io(format!("遍历目录 {} 失败：{error}", directory.display()))
        })?;
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .map_err(|error| GatewayPolicyError::Io(error.to_string()))?;
        let relative = relative
            .components()
            .map(|component| component.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        if is_excluded_digest_path(&relative) {
            continue;
        }
        let file_type = entry.file_type().map_err(|error| {
            GatewayPolicyError::Io(format!("读取 {} 类型失败：{error}", path.display()))
        })?;
        if file_type.is_dir() {
            collect_digest_files(root, &path, out)?;
        } else if file_type.is_file() || file_type.is_symlink() {
            if !is_included_digest_path(&relative) {
                continue;
            }
            out.push((relative, path));
        }
    }
    Ok(())
}

fn is_included_digest_path(relative: &str) -> bool {
    if relative == "kemo.manifest.json" || relative == "runner.js" {
        return true;
    }
    ["adapters/", "agent/", "lib/", "modules/"]
        .iter()
        .any(|prefix| relative.starts_with(prefix))
}

fn is_excluded_digest_path(relative: &str) -> bool {
    if relative == "ui" || relative.starts_with("ui/") {
        return true;
    }
    if relative == "node_modules" || relative.starts_with("node_modules/") {
        return true;
    }
    let lowered = relative.to_ascii_lowercase();
    if lowered.ends_with(".log") {
        return true;
    }
    lowered
        .split('/')
        .any(|segment| matches!(segment, "test" | "tests" | "__tests__" | "node_modules"))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 动态目录中的一个模型条目（只保留展示与执行所需的稳定字段）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct GatewayCatalogModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
}

/// 校验并规范化 `/model/models` 响应。
pub fn parse_catalog_response(
    value: &Value,
) -> Result<Vec<GatewayCatalogModel>, GatewayPolicyError> {
    let object = value.as_object().ok_or_else(|| {
        GatewayPolicyError::CatalogProtocolError("目录响应必须是 JSON 对象".to_string())
    })?;

    match object.get("protocol_version") {
        Some(Value::String(version)) if version == GATEWAY_WIRE_VERSION => {}
        Some(Value::String(version)) => {
            return Err(GatewayPolicyError::ProtocolMismatch {
                expected: GATEWAY_WIRE_VERSION.to_string(),
                actual: version.clone(),
            });
        }
        _ => {
            return Err(GatewayPolicyError::CatalogProtocolError(
                "目录响应缺少 protocol_version=\"2.0\"".to_string(),
            ));
        }
    }
    match object.get("object") {
        Some(Value::String(kind)) if kind == "kemo.model_list" => {}
        _ => {
            return Err(GatewayPolicyError::CatalogProtocolError(
                "目录响应 object 必须为 kemo.model_list".to_string(),
            ));
        }
    }

    let data = object
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            GatewayPolicyError::CatalogProtocolError("目录响应缺少 data 数组".to_string())
        })?;
    if data.is_empty() {
        return Err(GatewayPolicyError::CatalogEmpty);
    }
    if data.len() > MAX_CATALOG_MODELS {
        return Err(GatewayPolicyError::CatalogProtocolError(format!(
            "目录模型数量超过上限 {MAX_CATALOG_MODELS}"
        )));
    }

    let mut seen = BTreeSet::new();
    let mut models: Vec<GatewayCatalogModel> = Vec::with_capacity(data.len());
    for item in data {
        let board = item.as_object().ok_or_else(|| {
            GatewayPolicyError::CatalogProtocolError("data[] 元素必须是对象".to_string())
        })?;
        let id = board
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty() && id.chars().count() <= 200)
            .ok_or_else(|| {
                GatewayPolicyError::CatalogProtocolError("data[].id 缺失或长度非法".to_string())
            })?
            .to_string();
        if !seen.insert(id.clone()) {
            return Err(GatewayPolicyError::CatalogProtocolError(format!(
                "目录模型 ID 重复：{id}"
            )));
        }
        let provider_id = board
            .get("provider_id")
            .and_then(Value::as_str)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let task = board
            .get("task")
            .and_then(Value::as_str)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        models.push(GatewayCatalogModel {
            id,
            provider_id,
            task,
        });
    }
    models.sort_by(|left, right| left.id.cmp(&right.id));
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn env_lookup<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |key| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| (*value).to_string())
        }
    }

    #[test]
    fn canonicalize_url_normalizes_default_port_and_trailing_slash() {
        let (url, origin) = canonicalize_base_url("HTTP://127.0.0.1:80/").unwrap();
        assert_eq!(url, "http://127.0.0.1");
        assert_eq!(origin, "http://127.0.0.1");
        assert_eq!(
            canonicalize_base_url("https://GW.Example.COM/").unwrap(),
            (
                "https://gw.example.com".to_string(),
                "https://gw.example.com".to_string()
            )
        );
        // 路径只允许空或 "/"：/gateway 之类拒绝。
        assert!(canonicalize_base_url("https://gateway.example.com/gateway/").is_err());
    }

    #[test]
    fn canonicalize_url_rejects_origin_override_attempts() {
        for raw in [
            "http://host/a/b",
            "http://user:pass@host:7531",
            "http://host:7531/?x=1",
            "http://host:7531/#fragment",
            "ftp://host:7531",
            "http://*.example.com:7531",
        ] {
            assert!(canonicalize_base_url(raw).is_err(), "应当拒绝 {raw}");
        }
    }

    #[test]
    fn policy_default_enabled_but_requires_digest_and_dev_mode_disables() {
        // 默认启用独占策略：缺少 base_url/sha 等前置配置直接拒绝启动。
        let missing = GatewayPolicyConfig::from_env_lookup(env_lookup(&[]));
        assert!(matches!(missing, Err(GatewayPolicyError::InvalidConfig(_))));
        let dev =
            GatewayPolicyConfig::from_env_lookup(env_lookup(&[("KEMO_GATEWAY_ONLY", "false")]))
                .unwrap();
        assert!(!dev.enabled);
        assert!(GatewayPolicyConfig::from_env_lookup(env_lookup(&[(
            "KEMO_GATEWAY_ONLY",
            "maybe"
        )]))
        .is_err());
    }

    #[test]
    fn policy_requires_https_by_default_but_loopback_http_allowed() {
        let https = GatewayPolicyConfig::from_env_lookup(env_lookup(&[
            ("KEMO_GATEWAY_BASE_URL", "https://gateway.example.com"),
            ("KEMO_GATEWAY_PACKAGE_SHA256", &"a".repeat(64)),
        ]))
        .unwrap();
        assert_eq!(https.canonical_origin, "https://gateway.example.com");
        // 本机回环 http 无需额外开关。
        let local = GatewayPolicyConfig::from_env_lookup(env_lookup(&[
            ("KEMO_GATEWAY_BASE_URL", "http://127.0.0.1:8531"),
            ("KEMO_GATEWAY_PACKAGE_SHA256", &"b".repeat(64)),
        ]))
        .unwrap();
        assert_eq!(local.base_url, "http://127.0.0.1:8531");
        // 非回环 http 默认拒绝，需显式 KEMO_GATEWAY_ALLOW_INSECURE_HTTP=true。
        let rejected = GatewayPolicyConfig::from_env_lookup(env_lookup(&[
            ("KEMO_GATEWAY_BASE_URL", "http://gateway.example.com"),
            ("KEMO_GATEWAY_PACKAGE_SHA256", &"c".repeat(64)),
        ]));
        assert!(rejected.is_err());
        let insecure = GatewayPolicyConfig::from_env_lookup(env_lookup(&[
            ("KEMO_GATEWAY_BASE_URL", "http://gateway.example.com"),
            ("KEMO_GATEWAY_PACKAGE_SHA256", &"d".repeat(64)),
            ("KEMO_GATEWAY_ALLOW_INSECURE_HTTP", "true"),
        ]))
        .unwrap();
        assert_eq!(insecure.base_url, "http://gateway.example.com");
    }

    #[test]
    fn parse_catalog_response_validates_protocol_and_orders_models() {
        let value = json!({
            "protocol_version": "2.0",
            "object": "kemo.model_list",
            "count": 2,
            "data": [
                { "id": "b-model", "provider_id": "p2", "task": "llm" },
                { "id": "a-model", "provider_id": "p1" }
            ]
        });
        let models = parse_catalog_response(&value).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "a-model");
        assert_eq!(models[1].id, "b-model");

        assert!(matches!(
            parse_catalog_response(
                &json!({ "protocol_version": "1.0", "object": "kemo.model_list", "data": [] })
            ),
            Err(GatewayPolicyError::ProtocolMismatch { .. })
        ));
        assert!(matches!(
            parse_catalog_response(
                &json!({ "protocol_version": "2.0", "object": "kemo.model_list", "data": [] })
            ),
            Err(GatewayPolicyError::CatalogEmpty)
        ));
        assert!(matches!(
            parse_catalog_response(
                &json!({ "protocol_version": "2.0", "object": "other", "data": [] })
            ),
            Err(GatewayPolicyError::CatalogProtocolError(_))
        ));
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(
            GatewayPolicyError::NotConfigured(String::new()).code(),
            "gateway_not_configured"
        );
        assert_eq!(
            GatewayPolicyError::OriginOverrideForbidden(String::new()).code(),
            "gateway_origin_override_forbidden"
        );
        assert_eq!(
            GatewayPolicyError::KeyInNodeForbidden.code(),
            "gateway_key_in_node_forbidden"
        );
        assert_eq!(
            GatewayPolicyError::ModelUnavailable("m".into()).code(),
            "gateway_model_unavailable"
        );
        assert_eq!(
            GatewayPolicyError::CatalogAuthFailed(String::new()).code(),
            "gateway_auth_failed"
        );
        assert_eq!(
            GatewayPolicyError::CatalogEmpty.code(),
            "gateway_catalog_empty"
        );
        assert!(mask_secret("abcdefghijk").starts_with("abcd"));
        assert!(!mask_secret("abcdefghijk").contains("efghijk"));
    }

    #[test]
    fn digest_is_stable_and_sensitive_to_file_changes() {
        let root = std::env::temp_dir().join(format!("kemo-digest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("adapters")).unwrap();
        std::fs::write(root.join("kemo.manifest.json"), "{}").unwrap();
        std::fs::write(root.join("runner.js"), "module.exports = {};").unwrap();
        std::fs::write(
            root.join("adapters/kemo-gateway.js"),
            "module.exports = {};",
        )
        .unwrap();
        let first = compute_package_digest(&root).unwrap();
        let second = compute_package_digest(&root).unwrap();
        assert_eq!(first, second);
        assert_eq!(first.len(), 64);
        std::fs::write(root.join("runner.js"), "module.exports = {x:1};").unwrap();
        assert_ne!(compute_package_digest(&root).unwrap(), first);
        let _ = std::fs::remove_dir_all(&root);
    }
}
