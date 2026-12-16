//! HTTP 层：路由、状态、错误映射与后台运行任务。

mod auth;
mod recovery;
mod timers;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio::sync::Semaphore;
use tokio::time::sleep;
use tokio_util::io::ReaderStream;
use tower_http::services::{ServeDir, ServeFile};

use crate::packages::{self, PackageError, PackageErrorKind};
use kemo_contracts::data::{DataType, DataValue, Dimension, Port};
use kemo_contracts::events::{Envelope, EventType, NodeState, RunState};
use kemo_contracts::executor::ExecutionContext;
use kemo_contracts::ids::{OpaqueId, PackageId, QualifiedRef};
use kemo_contracts::{EVENTS_PROTOCOL, EXECUTOR_PROTOCOL, UI_BRIDGE_PROTOCOL};
use kemo_runtime::cache::{CachedNodeOutput, NodeCacheStore};
use kemo_runtime::cas::ContentStore;
use kemo_runtime::engine::{Engine, ResumeSeed, RunOptions};
use kemo_runtime::error::RuntimeError;
use kemo_runtime::executor::{
    CancelFlag, ExecutionSpec, ExecutorEvent, ExecutorManager, PendingInteractions,
};
use kemo_runtime::gateway_catalog::GatewayCatalogService;
use kemo_runtime::gateway_policy::{
    GatewayPolicyConfig, GatewayPolicyError, GATEWAY_PACKAGE, GATEWAY_PROTOCOL,
    GATEWAY_WIRE_VERSION,
};
use kemo_runtime::persistence::resources::{Content, ResourceEdit};
use kemo_runtime::persistence::{
    now_rfc3339, ArtifactTarget, AssetRecord, NodeRunRecord, RunSummary, Store,
};
use kemo_runtime::registry::Registry;
use kemo_runtime::scheduler::ModuleGovernor;
use kemo_runtime::workflow::{resolve, ResolvedWorkflow, WorkflowDocument};
use kemo_runtime::{AppConfig, RuntimePaths, FRAMEWORK_VERSION};

#[derive(Clone)]
struct RegistryState {
    registry: Arc<Registry>,
    governor: Arc<ModuleGovernor>,
    // 与注册表一起发布。旧任务只能归还到旧池，最后一个快照释放时回收进程。
    executors: ExecutorManager,
    // 跨代共享，所有旧快照释放之前不允许移动包文件或改变并发上限。
    usage: Arc<()>,
}

impl std::ops::Deref for RegistryState {
    type Target = Registry;
    fn deref(&self) -> &Registry {
        &self.registry
    }
}

impl RegistryState {
    fn publish(&mut self, next: Registry) -> Result<Value, PackageError> {
        let busy = Arc::strong_count(&self.usage) > 1;
        let governor = if busy {
            for record in &self.packages {
                if next.package(&record.manifest.id).is_none_or(|p| {
                    p.root != record.root || p.manifest.version != record.manifest.version
                }) {
                    return Err(PackageError::new(
                        PackageErrorKind::Conflict,
                        "任务运行期间不能更换包来源或版本",
                    ));
                }
            }
            for module in self.modules() {
                let changed = next.module(&module.reference).is_none_or(|new| {
                    new.meta.limits.as_ref().and_then(|l| l.max_concurrency)
                        != module.meta.limits.as_ref().and_then(|l| l.max_concurrency)
                });
                if changed {
                    return Err(PackageError::new(
                        PackageErrorKind::Conflict,
                        "任务运行期间不能移除模块或修改并发上限",
                    ));
                }
            }
            Arc::new(ModuleGovernor::reusing(&next, &self.governor))
        } else {
            Arc::new(ModuleGovernor::from_registry(&next))
        };
        let result = json!({"extensions":next.snapshot_json(),"governor":{"limited_modules":governor.limited_modules()}});
        self.registry = Arc::new(next);
        self.governor = governor;
        self.executors = self.executors.with_fresh_pool();
        Ok(result)
    }
}

/// 服务共享状态。
pub struct AppState {
    pub paths: RuntimePaths,
    registry: RwLock<RegistryState>,
    _lease: std::fs::File,
    changes: Mutex<()>,
    pub store: Arc<Mutex<Store>>,
    pub cas: Arc<ContentStore>,
    pub executors: ExecutorManager,
    pub schemas_dir: PathBuf,
    static_dir: PathBuf,
    auth: auth::WebAuth,
    auto_resume: bool,
    max_parallel: usize,
    /// 正在运行的任务（run_id → 取消旗标）。
    pub running: Mutex<HashMap<String, CancelFlag>>,
    /// 交互应答表（interaction_id → 决策通道）。
    pub interactions: PendingInteractions,
    /// 资产库配额（字节，`KEMO_ASSET_QUOTA_BYTES` 覆盖，默认 512 MiB）。
    pub asset_quota_bytes: u64,
    /// 全局运行并发上限（`KEMO_MAX_CONCURRENT_RUNS` 覆盖，默认 4）；超出时运行保持 created 排队。
    pub run_permits: Arc<Semaphore>,
    /// 独占策略（KEMO Gateway 官方通道；`KEMO_GATEWAY_ONLY=false` 为显式开发模式）。
    pub gateway_policy: Arc<GatewayPolicyConfig>,
    /// 宿主注入的网关密钥（独占模式启动时读取；绝不会下发到 API 响应）。
    pub gateway_api_key: Option<String>,
    /// 官方模型目录服务（TTL 缓存 + single-flight；独占模式下工作流运行前校验模型）。
    pub gateway_catalog: Arc<GatewayCatalogService>,
}

/// 基于 SQLite 的节点级缓存后端（Phase 2）。
struct DbNodeCache {
    store: Arc<Mutex<Store>>,
}

impl NodeCacheStore for DbNodeCache {
    fn get(&self, key: &str) -> Option<CachedNodeOutput> {
        let store = self.store.lock().ok()?;
        store.cache_get(key).ok()?
    }

    fn put(&self, key: &str, value: &CachedNodeOutput) {
        if let Ok(store) = self.store.lock() {
            let _ = store.cache_put(key, value);
        }
    }
}

pub type SharedState = Arc<AppState>;

impl AppState {
    pub fn new(paths: RuntimePaths) -> Result<Self, RuntimeError> {
        let config = AppConfig::load(&paths.repo_root, None, Default::default())
            .map_err(|e| RuntimeError::Engine(e.to_string()))?;
        Self::with_config(paths, &config)
    }

    pub fn with_config(paths: RuntimePaths, config: &AppConfig) -> Result<Self, RuntimeError> {
        config
            .validate_web()
            .map_err(|e| RuntimeError::Engine(e.to_string()))?;
        let gateway_policy = Arc::new(
            config
                .validate_host()
                .map_err(|e| RuntimeError::Engine(e.to_string()))?,
        );
        let gateway_api_key = config.gateway_key().map(str::to_owned);
        for dir in [
            paths.data_dir.clone(),
            paths.workflows_dir(),
            paths.workspaces_dir(),
            paths.cas_dir(),
            paths.user_extensions_dir(),
        ] {
            std::fs::create_dir_all(&dir).map_err(|error| RuntimeError::io(&dir, error))?;
        }
        let lease = packages::lease(&paths, true).map_err(|e| RuntimeError::Engine(e.message))?;
        let registry = Registry::from_config(&paths, config)?;
        let store = Store::open(&paths.database_path())?;
        let governor = Arc::new(ModuleGovernor::from_registry(&registry));
        let executors = ExecutorManager::from_config(config);
        let cas = Arc::new(ContentStore::new(paths.cas_dir()));
        let schemas_dir = paths.repo_root.join("schemas").join("v1");
        let gateway_catalog = Arc::new(GatewayCatalogService::new(
            gateway_policy.clone(),
            gateway_api_key.clone(),
        ));
        Ok(Self {
            paths,
            registry: RwLock::new(RegistryState {
                registry: Arc::new(registry),
                governor,
                executors: executors.with_fresh_pool(),
                usage: Arc::new(()),
            }),
            _lease: lease,
            changes: Mutex::new(()),
            store: Arc::new(Mutex::new(store)),
            cas,
            executors,
            static_dir: config.server.static_dir.clone(),
            auth: auth::WebAuth::new(config),
            auto_resume: config.runtime.auto_resume,
            max_parallel: config.runtime.max_parallel,
            schemas_dir,
            running: Mutex::new(HashMap::new()),
            interactions: PendingInteractions::new(),
            asset_quota_bytes: config.runtime.asset_quota_bytes,
            run_permits: Arc::new(Semaphore::new(config.runtime.max_concurrent_runs)),

            gateway_policy,
            gateway_api_key,
            gateway_catalog,
        })
    }
}

fn asset_quota_exceeded(used: u64, incoming: u64, quota: u64) -> bool {
    used.saturating_add(incoming) > quota
}

/// 统一 API 错误。
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
    details: Option<Value>,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for ApiError {}

impl ApiError {
    fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
            details: None,
        }
    }

    fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message)
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalid_request", message)
    }

    fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }
}

impl From<RuntimeError> for ApiError {
    fn from(error: RuntimeError) -> Self {
        match error {
            RuntimeError::Resource(message) => Self::conflict("resource_conflict", message),
            RuntimeError::NotFound(message) => Self::not_found(message),
            RuntimeError::InvalidWorkflow(problems) => Self::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "graph_invalid",
                "工作流图校验失败",
            )
            .with_details(json!({ "problems": problems })),
            RuntimeError::Manifest(manifest_error) => Self::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "manifest_invalid",
                manifest_error.to_string(),
            ),
            RuntimeError::Cancelled => Self::conflict("run_cancelled", "运行已取消"),
            other => {
                tracing::error!(error = %other, "内部错误");
                Self::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    other.to_string(),
                )
            }
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut error = json!({
            "code": self.code,
            "message": self.message,
        });
        if let Some(details) = self.details {
            error["details"] = details;
        }
        (self.status, Json(json!({ "error": error }))).into_response()
    }
}

impl From<GatewayPolicyError> for ApiError {
    fn from(error: GatewayPolicyError) -> Self {
        let status = match &error {
            GatewayPolicyError::NotConfigured(_) => StatusCode::SERVICE_UNAVAILABLE,
            GatewayPolicyError::InvalidConfig(_) => StatusCode::INTERNAL_SERVER_ERROR,
            GatewayPolicyError::PackageNotOfficial(_) => StatusCode::SERVICE_UNAVAILABLE,
            GatewayPolicyError::ContributionNotOfficial(_)
            | GatewayPolicyError::ProtocolMismatch { .. }
            | GatewayPolicyError::PackageDigestMismatch { .. } => StatusCode::UNPROCESSABLE_ENTITY,
            GatewayPolicyError::OriginOverrideForbidden(_)
            | GatewayPolicyError::KeyInNodeForbidden => StatusCode::FORBIDDEN,
            GatewayPolicyError::ModelUnavailable(_) => StatusCode::NOT_FOUND,
            GatewayPolicyError::CatalogUnavailable(_) | GatewayPolicyError::CatalogEmpty => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            GatewayPolicyError::CatalogProtocolError(_)
            | GatewayPolicyError::CatalogAuthFailed(_) => StatusCode::BAD_GATEWAY,
            GatewayPolicyError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self::new(status, error.code(), error.to_string())
    }
}

type ApiResult<T = Json<Value>> = Result<T, ApiError>;

#[cfg(windows)]
mod local_export;

/// 构建路由。
pub fn router(state: SharedState) -> Router {
    let api = Router::new()
        .route("/api/contracts/versions", get(contract_versions))
        .route("/api/schemas/{name}", get(get_schema))
        .route("/api/extensions", get(list_extensions))
        .route("/api/extensions/reload", post(reload_extensions))
        .route("/api/models", get(list_models))
        .route("/api/models/probe", post(probe_model))
        .route("/api/packages/plan", post(plan_packages))
        .route("/api/packages/install", post(install_packages))
        .route("/api/packages/uninstall", post(uninstall_package))
        .route(
            "/api/packages/{package_id}/ui/{*path}",
            get(serve_package_ui),
        )
        .route("/api/resources", get(list_resources).post(edit_resources))
        .route("/api/resources/export", post(export_resources))
        .route("/api/workflows", get(list_workflows).post(create_workflow))
        .route(
            "/api/workflows/{id}",
            get(get_workflow)
                .put(update_workflow)
                .delete(delete_workflow),
        )
        .route("/api/workflows/{id}/validate", post(validate_workflow))
        .route("/api/workflows/{id}/artifacts", get(workflow_artifacts))
        .route("/api/artifacts/trash", post(set_artifact_trash))
        .route("/api/workflows/{id}/timer", get(timers::status))
        .route("/api/workflows/{id}/runs", post(create_run))
        .route("/api/workflows/{id}/invoke", post(invoke_workflow))
        .route("/api/runs", get(list_runs))
        .route("/api/runs/active", get(active_runs))
        .route("/api/runs/{id}", get(get_run))
        .route("/api/runs/{id}/nodes", get(get_run_nodes))
        .route("/api/runs/{id}/events", get(get_run_events))
        .route("/api/runs/{id}/cancel", post(cancel_run))
        .route("/api/runs/{id}/resume", post(resume_run))
        .route(
            "/api/runs/{id}/interactions/{interaction_id}",
            post(respond_interaction),
        )
        .route("/api/assets", get(list_assets).post(upload_asset))
        .route("/api/assets/gc", post(gc_assets))
        .route("/api/assets/{id}", get(get_asset).delete(delete_asset))
        .route("/api/assets/{id}/content", get(get_asset_content))
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(state.clone());
    let api = auth::protect(api, &state)
        .merge(auth::routes(&state))
        .route("/api/health", get(health));

    // 已构建前端时提供静态托管（Web 形态）。
    // 默认托管 `apps/studio/dist`；可用 KEMO_STATIC_DIR 指向其他构建产物。
    let dist = &state.static_dir;
    let app = if dist.join("index.html").is_file() {
        let index = dist.join("index.html");
        tracing::info!(dir = %dist.display(), "serving studio static bundle");
        api.fallback_service(ServeDir::new(dist).not_found_service(ServeFile::new(index)))
    } else {
        tracing::warn!(dir = %dist.display(), "studio static bundle not found; API only");
        api
    };
    app.layer(axum::middleware::map_response(
        |mut response: Response| async move {
            response.headers_mut().insert(
                header::X_FRAME_OPTIONS,
                HeaderValue::from_static("SAMEORIGIN"),
            );
            response
        },
    ))
}

// ---------------------------------------------------------------------------
// 模型服务发现与探活（Phase 3「本地模型服务」）
// ---------------------------------------------------------------------------

/// 已注册模型与 API 适配器（含来源、能力与配置 schema）。
async fn list_models(State(state): State<SharedState>) -> ApiResult {
    let policy = state.gateway_policy.clone();
    let (registry_models, adapters, gateway_verified) = {
        let registry = state.registry.read().map_err(|_| internal_lock_error())?;
        let snapshot = registry.snapshot_json();
        let models = if policy.is_enforced() {
            Vec::new()
        } else {
            snapshot
                .get("models")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        let adapters = snapshot
            .get("api_adapters")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        (models, adapters, registry.gateway_verified)
    };

    let (models, catalog, catalog_metrics) = if policy.is_enforced() {
        let view = state.gateway_catalog.catalog().await?;
        let models = view
            .models
            .iter()
            .map(|model| {
                json!({
                    "id": model.id,
                    "provider_id": model.provider_id,
                    "task": model.task,
                })
            })
            .collect::<Vec<_>>();
        let metrics = state.gateway_catalog.metrics().snapshot_json();
        (models, view.snapshot_json(), metrics)
    } else {
        (
            registry_models,
            json!({
                "reachable": false,
                "reason": "KEMO_GATEWAY_ONLY=false（显式本地开发模式）",
            }),
            state.gateway_catalog.metrics().snapshot_json(),
        )
    };
    let model_count = models.len();
    let reachable = policy.is_enforced();
    Ok(Json(json!({
        "protocol": GATEWAY_PROTOCOL,
        "protocol_version": GATEWAY_WIRE_VERSION,
        "source": "kemo-gateway",
        "reachable": reachable,
        "models": models,
        "api_adapters": adapters,
        "count": model_count,
        "gateway": {
            "mode": if policy.is_enforced() { "enforced" } else { "development" },
            "protocol": GATEWAY_PROTOCOL,
            "protocol_version": GATEWAY_WIRE_VERSION,
            "package": GATEWAY_PACKAGE,
            "official_package_verified": gateway_verified,
            "supports_run_keys": !policy.is_enforced(),
            "catalog": catalog,
            "catalog_metrics": catalog_metrics,
            "policy": policy.snapshot_json(),
        },
    })))
}

/// 模型探活请求。
#[derive(Debug, Default, Deserialize)]
struct ProbeModelRequest {
    /// API 适配器引用；缺省时使用第一个已注册适配器。
    #[serde(default)]
    adapter: Option<String>,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    api_key: Option<String>,
    /// 适配器自定义配置（原样透传给适配器处理器）。
    #[serde(default)]
    provider_config: Option<Value>,
    #[serde(default)]
    timeout_seconds: Option<u64>,
}

/// 通过已注册 API 适配器探活模型端点并列出模型。
///
/// 宿主只做三件事：解析适配器、构造执行上下文、把适配器返回的 `result` 原样透传。
/// HTTP 协议、鉴权头与错误语义属于适配器（注册包）职责，因此接入新供应商不需要改核心。
async fn probe_model(
    State(state): State<SharedState>,
    Json(request): Json<ProbeModelRequest>,
) -> ApiResult {
    let enforced = state.gateway_policy.is_enforced();
    let (adapter_json, resolved, _usage) = {
        let registry = state.registry.read().map_err(|_| internal_lock_error())?;
        let adapter_ref = if enforced {
            // 独占模式只允许官方 KEMO Gateway 适配器，忽略客户端指定的 adapter。
            if request
                .adapter
                .as_deref()
                .map(|value| !value.trim().is_empty())
                .unwrap_or(false)
            {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "gateway_policy_violation",
                    "独占模式只允许官方 KEMO Gateway 适配器，探活请求不能指定 adapter",
                ));
            }
            kemo_runtime::gateway_policy::official_adapter_ref()
        } else {
            match request.adapter.as_deref() {
                Some(raw) => QualifiedRef::parse(raw).map_err(|_| {
                    ApiError::new(
                        StatusCode::BAD_REQUEST,
                        "invalid_adapter",
                        format!("API 适配器引用不合法：{raw}"),
                    )
                })?,
                None => registry
                    .api_adapters()
                    .next()
                    .map(|entry| entry.reference.clone())
                    .ok_or_else(|| {
                        ApiError::not_found(
                            "没有已注册的 API 适配器（请安装含 api_adapter 的扩展包）",
                        )
                    })?,
            }
        };
        let resolved = registry.resolve_api_adapter(&adapter_ref)?;
        let adapter_json = registry
            .api_adapter(&adapter_ref)
            .map(|entry| {
                json!({
                    "ref": entry.reference.to_string(),
                    "package": entry.package_id,
                    "version": entry.package_version,
                    "protocol": entry.meta.protocol,
                })
            })
            .unwrap_or(Value::Null);
        (adapter_json, resolved, registry.usage.clone())
    };

    let probe_run = format!(
        "probe-{}-{}",
        std::process::id(),
        Utc::now().timestamp_millis()
    );
    let run_id = OpaqueId::parse(probe_run.clone()).map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "探活运行 ID 生成失败",
        )
    })?;
    let node_id = OpaqueId::parse("model_probe".to_string()).map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "探活节点 ID 生成失败",
        )
    })?;
    let execution_id = OpaqueId::parse(format!("{probe_run}-exec")).map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "探活执行 ID 生成失败",
        )
    })?;

    let workspace = state.paths.workspaces_dir().join(&probe_run);
    let output_dir = workspace.join("outputs");
    let temp_dir = workspace.join("temp");
    for dir in [&workspace, &output_dir, &temp_dir] {
        std::fs::create_dir_all(dir).map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "probe_workspace_failed",
                format!("创建探活工作目录失败：{error}"),
            )
        })?;
    }

    let timeout_seconds = request
        .timeout_seconds
        .unwrap_or(state.gateway_policy.request_timeout.as_secs())
        .clamp(1, 60);
    let timeout = std::time::Duration::from_secs(timeout_seconds);
    let deadline_epoch_ms =
        (Utc::now().timestamp_millis() as u64).saturating_add(timeout_seconds * 1000);
    let (program, args) = match state.executors.interpreter_for(&resolved.languages) {
        Some(interpreter) => (
            interpreter,
            vec![kemo_runtime::interpreter_entry_path(
                &resolved.executor_entry,
            )],
        ),
        None => (resolved.executor_entry.clone(), resolved.args.clone()),
    };
    let outputs_contract = vec![Port {
        id: "result".to_string(),
        label: Some("探活结果".to_string()),
        description: None,
        data_type: DataType::Object,
        custom_type: None,
        dimension: Dimension::Single,
        required: true,
        default_value: None,
        constraints: None,
    }];
    // 独占模式：探活不接收客户端 base_url / api_key，固定使用宿主配置。
    let requested_model = request.model.clone();
    let (probe_base_url, probe_api_key, probe_env) = if enforced {
        if request
            .api_key
            .as_deref()
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "gateway_key_in_probe_forbidden",
                "独占模式下探活请求不得携带 api_key：密钥只由宿主注入",
            ));
        }
        if let Some(raw) = request
            .base_url
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            let (_, origin) = kemo_runtime::gateway_policy::canonicalize_base_url(raw)?;
            if origin != state.gateway_policy.canonical_origin {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "gateway_origin_override_forbidden",
                    "独占模式下探活请求不得覆盖宿主固定的网关 origin",
                ));
            }
        }
        if let Some(provider_config) = request.provider_config.as_ref().and_then(Value::as_object) {
            for key in provider_config.keys() {
                let lowered = key.to_ascii_lowercase();
                if [
                    "api_key",
                    "apikey",
                    "token",
                    "secret",
                    "authorization",
                    "base_url",
                ]
                .iter()
                .any(|forbidden| lowered.contains(forbidden))
                {
                    return Err(ApiError::new(
                        StatusCode::FORBIDDEN,
                        "gateway_policy_violation",
                        format!("探活请求的 provider_config 不得包含敏感字段：{key}"),
                    ));
                }
            }
        }
        if let Some(model) = requested_model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            let catalog = state.gateway_catalog.catalog().await?;
            if !catalog.contains(model) {
                return Err(GatewayPolicyError::ModelUnavailable(model.to_string()).into());
            }
        }
        let api_key = state
            .gateway_api_key
            .clone()
            .ok_or(GatewayPolicyError::NotConfigured(
                "KEMO_GATEWAY_API_KEY 未配置".to_string(),
            ))?;
        let mut env = BTreeMap::new();
        env.insert(
            "KEMO_GATEWAY_BASE_URL".to_string(),
            state.gateway_policy.base_url.clone(),
        );
        (
            Some(state.gateway_policy.base_url.clone()),
            Some(api_key),
            Some(env),
        )
    } else {
        (request.base_url.clone(), request.api_key.clone(), None)
    };
    let config = json!({
        "action": "probe",
        "base_url": probe_base_url,
        "model": request.model,
        "api_key": if enforced { None } else { probe_api_key.as_ref() },
        "provider_config": request.provider_config,
        "timeout_seconds": timeout_seconds,
    });
    let secrets = probe_api_key.as_ref().map(|key| {
        BTreeMap::from([
            (String::from("KEMO_MODEL_API_KEY"), key.clone()),
            (String::from("KEMO_GATEWAY_API_KEY"), key.clone()),
        ])
    });
    let context = ExecutionContext {
        workspace_path: workspace.to_string_lossy().to_string(),
        output_dir: output_dir.to_string_lossy().to_string(),
        temp_dir: temp_dir.to_string_lossy().to_string(),
        env: probe_env,
        secrets,
        run_vars: Some(json!({ "probe": true })),
        assets: None,
        limits: Some(state.executors.limits.clone()),
        deadline_epoch_ms: Some(deadline_epoch_ms),
    };

    let spec = ExecutionSpec {
        run_id,
        node_id,
        execution_id,
        attempt: 1,
        executor: resolved.executor.clone(),
        expected_languages: resolved.languages.clone(),
        program,
        args,
        binding_entry: resolved.binding_entry.clone(),
        working_dir: resolved.working_dir.clone(),
        inputs: BTreeMap::new(),
        outputs_contract,
        config,
        config_inputs: BTreeMap::new(),
        context,
        timeout: Some(timeout),
        cancel: CancelFlag::default(),
        // 探活是一次性调用：即使执行器声明常驻也不保留会话进程。
        resident: false,
        transport: "process".to_string(),
        endpoint: None,
        interactions: PendingInteractions::default(),
    };

    let started = Instant::now();
    let mut logs: Vec<Value> = Vec::new();
    let execution = state
        .executors
        .execute(spec, &mut |event| {
            if let ExecutorEvent::Log { level, message, .. } = event {
                if logs.len() < 32 {
                    logs.push(json!({ "level": level.as_str(), "message": message }));
                }
            }
        })
        .await;
    let _ = std::fs::remove_dir_all(&workspace);
    let latency_ms = started.elapsed().as_millis() as u64;

    match execution {
        Ok(result) => {
            let result_value = result
                .outputs
                .get("result")
                .and_then(|values| values.first())
                .and_then(|value| value.value.clone())
                .unwrap_or(Value::Null);
            Ok(Json(json!({
                "ok": true,
                "protocol": GATEWAY_PROTOCOL,
                "protocol_version": GATEWAY_WIRE_VERSION,
                "source": "kemo-gateway",
                "adapter": adapter_json,
                "latency_ms": latency_ms,
                "result": result_value,
                "logs": logs,
            })))
        }
        Err(failure) => Ok(Json(json!({
            "ok": false,
            "protocol": GATEWAY_PROTOCOL,
            "protocol_version": GATEWAY_WIRE_VERSION,
            "source": "kemo-gateway",
            "adapter": adapter_json,
            "latency_ms": latency_ms,
            "error": {
                "code": failure.code.as_str(),
                "message": failure.message,
                "retryable": failure.retryable,
            },
            "logs": logs,
        }))),
    }
}

pub async fn serve(state: SharedState, addr: std::net::SocketAddr) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    serve_listener(state, listener).await
}

pub async fn serve_listener(
    state: SharedState,
    listener: tokio::net::TcpListener,
) -> std::io::Result<()> {
    let addr = listener.local_addr()?;
    if !addr.ip().is_loopback() && !state.auth.enabled() {
        return Err(std::io::Error::other("非回环监听必须启用网页认证"));
    }
    recovery::startup(&state)
        .await
        .map_err(std::io::Error::other)?;
    tracing::info!("KEMO-FLOW-HEAVY server listening: http://{addr}");
    let app = router(state.clone()).layer(axum::Extension(addr));
    #[cfg(windows)]
    let app = if addr.ip().is_loopback() {
        app.merge(auth::protect(
            local_export::routes(state.clone(), addr),
            &state,
        ))
    } else {
        app
    };
    tokio::select! {
        result = axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>()) => result,
        () = timers::watch(state) => Err(std::io::Error::other("定时调度器意外退出")),
    }
}

// ---------------------------------------------------------------------------
// 基础端点
// ---------------------------------------------------------------------------

async fn health(addr: Option<axum::Extension<std::net::SocketAddr>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "product": "KEMO-FLOW-HEAVY",
        "framework": FRAMEWORK_VERSION,
        "runtime": "rust",
        "phase": 2,
        "native_export": cfg!(windows) && addr.is_some_and(|a| a.ip().is_loopback()),
    }))
}

async fn contract_versions() -> Json<Value> {
    Json(json!({
        "framework": FRAMEWORK_VERSION,
        "contracts": {
            "manifest": "kemo.contracts/manifest/v1",
            "data": "kemo.contracts/data/v1",
            "executor": EXECUTOR_PROTOCOL,
            "events": EVENTS_PROTOCOL,
            "ui_bridge": UI_BRIDGE_PROTOCOL,
        },
    }))
}

async fn get_schema(
    State(state): State<SharedState>,
    AxumPath(name): AxumPath<String>,
) -> ApiResult {
    if name.is_empty()
        || name.len() > 64
        || !name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        return Err(ApiError::bad_request("schema 名称不合法"));
    }
    let path = state.schemas_dir.join(format!("{name}.schema.json"));
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| ApiError::not_found(format!("未找到 schema：{name}")))?;
    let value: Value = serde_json::from_str(&raw).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "schema_invalid",
            error.to_string(),
        )
    })?;
    Ok(Json(value))
}

// ---------------------------------------------------------------------------
// 扩展 / 注册表
// ---------------------------------------------------------------------------

async fn list_extensions(State(state): State<SharedState>) -> Json<Value> {
    let snapshot = state
        .registry
        .read()
        .map(|registry| registry.snapshot_json())
        .unwrap_or(Value::Null);
    Json(json!({ "extensions": snapshot }))
}

async fn reload_extensions(State(state): State<SharedState>) -> ApiResult {
    change_registry(state, |state| {
        let current = state
            .registry
            .read()
            .map_err(|_| internal_lock_error())?
            .registry
            .clone();
        let next = packages::candidate(&state.paths, &current, None).map_err(package_api_error)?;
        let mut applied = state
            .registry
            .write()
            .map_err(|_| internal_lock_error())?
            .publish(next)
            .map_err(package_api_error)?;
        applied["reloaded"] = json!(true);
        Ok(Json(applied))
    })
    .await
}

async fn change_registry(
    state: SharedState,
    op: impl FnOnce(&AppState) -> ApiResult + Send + 'static,
) -> ApiResult {
    tokio::task::spawn_blocking(move || {
        let _change = state.changes.lock().map_err(|_| internal_lock_error())?;
        op(&state)
    })
    .await
    .map_err(|_| internal_lock_error())?
}

fn package_result(result: Result<(Value, Value), PackageError>) -> ApiResult {
    let (mut info, published) = result.map_err(package_api_error)?;
    info["extensions"] = published["extensions"].clone();
    info["governor"] = published["governor"].clone();
    Ok(Json(info))
}

fn package_api_error(error: crate::packages::PackageError) -> ApiError {
    use crate::packages::PackageErrorKind;
    match error.kind {
        PackageErrorKind::Invalid => ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "package_invalid",
            error.message,
        ),
        PackageErrorKind::Policy => ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "gateway_policy_violation",
            error.message,
        ),
        PackageErrorKind::BadRequest => ApiError::bad_request(error.message),
        PackageErrorKind::Conflict => ApiError::conflict("package_conflict", error.message),
        PackageErrorKind::NotFound => ApiError::not_found(error.message),
        PackageErrorKind::Internal => ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "package_error",
            error.message,
        ),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PackageInstallRequest {
    packages: Vec<packages::Upload>,
    confirmation: Option<Value>,
}

async fn plan_packages(
    State(state): State<SharedState>,
    Json(payload): Json<PackageInstallRequest>,
) -> ApiResult {
    change_registry(state, move |state| {
        let current = state
            .registry
            .read()
            .map_err(|_| internal_lock_error())?
            .registry
            .clone();
        let plan =
            packages::plan(&state.paths, &current, payload.packages).map_err(package_api_error)?;
        Ok(Json(json!(plan)))
    })
    .await
}

async fn install_packages(
    State(state): State<SharedState>,
    Json(payload): Json<PackageInstallRequest>,
) -> ApiResult {
    change_registry(state, move |state| {
        let current = state
            .registry
            .read()
            .map_err(|_| internal_lock_error())?
            .registry
            .clone();
        let plan =
            packages::plan(&state.paths, &current, payload.packages).map_err(package_api_error)?;
        package_result(packages::install(
            &state.paths,
            &current,
            plan,
            payload.confirmation.as_ref(),
            |next| {
                state
                    .registry
                    .write()
                    .map_err(|_| PackageError::new(PackageErrorKind::Internal, "注册锁不可用"))?
                    .publish(next)
            },
        ))
    })
    .await
}

#[derive(Debug, Deserialize)]
struct PackageUninstallRequest {
    package_id: String,
}

async fn uninstall_package(
    State(state): State<SharedState>,
    Json(payload): Json<PackageUninstallRequest>,
) -> ApiResult {
    let package_id = payload.package_id.trim();
    if package_id.is_empty() {
        return Err(ApiError::bad_request("package_id 不能为空"));
    }
    change_registry(state, move |state| {
        let mut active = state.registry.write().map_err(|_| internal_lock_error())?;
        if Arc::strong_count(&active.usage) > 1 {
            return Err(ApiError::conflict(
                "registry_in_use",
                "仍有运行或排队任务，请完成后再卸载",
            ));
        }
        let current = active.registry.clone();
        package_result(packages::uninstall(
            &state.paths,
            &current,
            payload.package_id.trim(),
            |next| active.publish(next),
        ))
    })
    .await
}

/// UI Bridge：提供扩展包 `ui/` 目录下的静态资源（仅限该目录，防目录穿越）。
async fn serve_package_ui(
    State(state): State<SharedState>,
    AxumPath((package_id, relative)): AxumPath<(String, String)>,
) -> Result<Response, ApiError> {
    let package_id = PackageId::parse(package_id).map_err(|_| ApiError::not_found("包不存在"))?;
    let root = {
        let registry = state.registry.read().map_err(|_| internal_lock_error())?;
        registry
            .package(&package_id)
            .map(|record| record.root.clone())
    };
    let root = root.ok_or_else(|| ApiError::not_found("包不存在"))?;
    let ui_root = root.join("ui");
    let canonical_root =
        std::fs::canonicalize(&ui_root).map_err(|_| ApiError::not_found("包没有 ui 资源目录"))?;

    if !canonical_root.starts_with(&root) {
        return Err(ApiError::not_found("UI 资源目录无效"));
    }
    let mut target = ui_root.clone();
    for segment in relative.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.contains('\\')
            || segment.contains(':')
        {
            return Err(ApiError::bad_request("UI 资源路径不合法"));
        }
        target.push(segment);
    }
    let canonical_target =
        std::fs::canonicalize(&target).map_err(|_| ApiError::not_found("UI 资源不存在"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(ApiError::not_found("UI 资源不存在"));
    }
    let metadata =
        std::fs::metadata(&canonical_target).map_err(|_| ApiError::not_found("UI 资源不存在"))?;
    if !metadata.is_file() {
        return Err(ApiError::not_found("UI 资源不存在"));
    }
    // 扩展 UI 是静态资源，限制单文件大小，避免误把大模型/权重文件放进 ui/。
    if metadata.len() > 8 * 1024 * 1024 {
        return Err(ApiError::bad_request("UI 资源超过 8 MiB 上限"));
    }
    let bytes = std::fs::read(&canonical_target).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "ui_read_failed",
            error.to_string(),
        )
    })?;
    let content_type = ui_content_type(&canonical_target);
    Ok((
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

fn ui_content_type(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "woff2" => "font/woff2",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

// ---------------------------------------------------------------------------
// 工作流
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct CreateWorkflowBody {
    parent: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InvokeWorkflowBody {
    /// 等待运行的超时时间（毫秒，默认 120000，范围 50–600000）；超时后返回当前状态并继续运行。
    #[serde(default)]
    timeout_ms: Option<u64>,
}

async fn list_resources(State(state): State<SharedState>) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    Ok(Json(json!({ "resources": store.resources()? })))
}

async fn edit_resources(
    State(state): State<SharedState>,
    Json(edit): Json<ResourceEdit>,
) -> ApiResult {
    if let ResourceEdit::Import { items, .. } = &edit {
        for item in items {
            if let Content::Workflow { document } = &item.content {
                gateway_policy_scan_document(&state.gateway_policy, document)?;
            }
        }
    }
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    Ok(Json(json!({ "ids": store.edit_resources(edit)? })))
}

#[derive(Deserialize)]
struct ExportResources {
    ids: Vec<String>,
}
async fn export_resources(
    State(state): State<SharedState>,
    Json(body): Json<ExportResources>,
) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let items = store.export_resources(&body.ids)?;
    Ok(Json(
        json!({ "format": "kemo.resources/v1", "items": items }),
    ))
}

async fn list_workflows(State(state): State<SharedState>) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let workflows = store.list_workflows()?;
    Ok(Json(json!({ "workflows": workflows })))
}

async fn get_workflow(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let workflow = store
        .workflow(&id)?
        .ok_or_else(|| ApiError::not_found(format!("未找到工作流：{id}")))?;
    Ok(Json(json!({ "workflow": workflow })))
}

async fn create_workflow(
    State(state): State<SharedState>,
    Json(body): Json<CreateWorkflowBody>,
) -> ApiResult {
    let id = format!("wf-{}", uuid::Uuid::new_v4().simple());
    let name = body
        .name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "未命名工作流".to_string());
    let mut document = WorkflowDocument {
        schema_version: kemo_runtime::workflow::WORKFLOW_SCHEMA_VERSION,
        id,
        name,
        description: body.description,
        revision: 0,
        created_at: None,
        updated_at: None,
        nodes: Vec::new(),
        edges: Vec::new(),
        metadata: Default::default(),
        shared_config: Default::default(),
    };
    let revision = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        store.create_in_folder(&mut document, body.parent.as_deref())?
    };
    Ok(Json(json!({ "workflow": document, "revision": revision })))
}

async fn update_workflow(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    Json(mut document): Json<WorkflowDocument>,
) -> ApiResult {
    // 保存期先做不依赖网络的独占策略检查：一律拒绝节点携带网关密钥/覆盖 origin。
    gateway_policy_scan_document(&state.gateway_policy, &document)?;
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let existing = store
        .workflow(&id)?
        .ok_or_else(|| ApiError::not_found(format!("未找到工作流：{id}")))?;
    document.id = id.clone();
    document.created_at = existing.created_at;
    let revision = store.save_workflow(&mut document)?;
    Ok(Json(json!({ "workflow": document, "revision": revision })))
}

async fn delete_workflow(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let deleted = store.delete_workflow(&id)?;
    if !deleted {
        return Err(ApiError::not_found(format!("未找到工作流：{id}")));
    }
    Ok(Json(json!({ "deleted": true })))
}

async fn validate_workflow(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let document = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        store
            .workflow(&id)?
            .ok_or_else(|| ApiError::not_found(format!("未找到工作流：{id}")))?
    };
    let registry = state
        .registry
        .read()
        .map_err(|_| internal_lock_error())?
        .clone();
    gateway_policy_scan_document(&state.gateway_policy, &document)?;
    let edge_count = document.edges.len();
    match resolve(document, &registry) {
        Ok(resolved) => Ok(Json(json!({
            "valid": true,
            "problems": [],
            "warnings": resolved.warnings,
            "node_count": resolved.nodes.len(),
            "edge_count": edge_count,
        }))),
        Err(RuntimeError::InvalidWorkflow(message)) => Ok(Json(json!({
            "valid": false,
            "problems": message.split('\n').collect::<Vec<_>>(),
            "warnings": [],
        }))),
        Err(other) => Err(other.into()),
    }
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 独占策略：工作流层面的保存/运行前检查
// ---------------------------------------------------------------------------

/// 扫描工作流节点配置中的网关凭据与 origin 覆盖（保存期同步检查，不访问网络）。
///
/// 独占模式下：节点不得携带 `api_key`、不得用 `base_url` 覆盖宿主固定的网关 origin、
/// 不得通过 `adapter` 指定非官方适配器；节点里显式声明（或配置提供方透传）的
/// `model` 会返回给调用方，供运行前对照官方目录校验。
pub fn gateway_policy_scan_document(
    policy: &GatewayPolicyConfig,
    document: &WorkflowDocument,
) -> Result<Vec<String>, ApiError> {
    if !policy.is_enforced() {
        return Ok(Vec::new());
    }
    let mut models = Vec::new();
    for node in &document.nodes {
        let Some(config) = node.config.as_object() else {
            continue;
        };
        if config
            .get("api_key")
            .and_then(Value::as_str)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "gateway_key_in_node_forbidden",
                format!(
                    "节点 {} 不得携带网关密钥 api_key：独占模式下密钥只由宿主注入",
                    node.id
                ),
            ));
        }
        if let Some(raw) = config
            .get("base_url")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
        {
            let (_, origin) = kemo_runtime::gateway_policy::canonicalize_base_url(raw)?;
            if origin != policy.canonical_origin {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "gateway_origin_override_forbidden",
                    format!(
                        "节点 {} 的 base_url 覆盖了宿主固定的网关 origin（{} != {}）",
                        node.id, origin, policy.canonical_origin
                    ),
                ));
            }
        }
        if let Some(raw) = config
            .get("adapter")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
        {
            let reference = QualifiedRef::parse(raw).map_err(|_| {
                ApiError::new(
                    StatusCode::FORBIDDEN,
                    "gateway_policy_violation",
                    format!("节点 {} 指定了不合法的适配器：{raw}", node.id),
                )
            })?;
            if reference != kemo_runtime::gateway_policy::official_adapter_ref() {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "gateway_policy_violation",
                    format!("节点 {} 只能使用官方 KEMO Gateway 适配器", node.id),
                ));
            }
        }
        if let Some(model) = config
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            models.push(model.to_string());
        }
    }
    models.sort();
    models.dedup();
    Ok(models)
}

/// 运行前校验：显式声明或配置提供方透传的模型必须存在于官方目录。
///
/// 目录不可达时按独占策略直接拒绝（不静默回退旧数据）。
pub async fn enforce_gateway_models(
    service: &GatewayCatalogService,
    models: &[String],
) -> Result<(), ApiError> {
    if models.is_empty() {
        return Ok(());
    }
    let catalog = service.catalog().await?;
    for model in models {
        if !catalog.contains(model) {
            return Err(GatewayPolicyError::ModelUnavailable(model.clone()).into());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct ArtifactsQuery {
    #[serde(default)]
    trashed: bool,
    node_id: Option<String>,
    offset: Option<u32>,
    limit: Option<u32>,
}

async fn workflow_artifacts(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<ArtifactsQuery>,
) -> ApiResult {
    let limit = query.limit.unwrap_or(40).clamp(1, 100);
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let mut events = store.artifact_page(
        &id,
        query.node_id.as_deref(),
        limit + 1,
        query.offset.unwrap_or_default(),
        query.trashed,
    )?;
    let more = events.len() > limit as usize;
    events.truncate(limit as usize);
    Ok(Json(
        json!({ "events": events, "has_more": more, "trashed": query.trashed }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TrashArtifacts {
    items: Vec<ArtifactTarget>,
    trashed: bool,
}

async fn set_artifact_trash(
    State(state): State<SharedState>,
    Json(body): Json<TrashArtifacts>,
) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let changed = store.set_artifact_trash(&body.items, body.trashed)?;
    Ok(Json(json!({ "changed": changed })))
}

#[derive(Deserialize)]
struct RunCredential {
    base_url: String,
    api_key: String,
}

#[derive(Deserialize)]
struct RunRequest {
    revision: Option<u64>,
    gateway: Option<RunCredential>,
    #[serde(default)]
    gateway_keys: BTreeMap<String, RunCredential>,
}

// 仅绑定当前版本中实际使用该地址的官方网关节点，密钥绝不合并进 config。
fn bind_run_keys(
    workflow: &mut ResolvedWorkflow,
    policy: &GatewayPolicyConfig,
    body: &[u8],
) -> Result<(), ApiError> {
    if body.is_empty() {
        return Ok(());
    }
    let invalid = || {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "请检查网关地址、临时密钥和配置连线",
        )
    };
    let request: RunRequest = serde_json::from_slice(body).map_err(|_| invalid())?;
    if request.gateway.is_none() && request.gateway_keys.is_empty() {
        return Ok(());
    }
    if policy.is_enforced() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "gateway_policy_violation",
            "独占模式不接受临时密钥",
        ));
    }
    if request.revision != Some(workflow.document.revision) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "revision_conflict",
            "工作流已变更，请重新打开并确认网关配置",
        ));
    }
    let connection = |credential: &RunCredential| {
        let (_, origin) = kemo_runtime::gateway_policy::canonicalize_base_url(&credential.base_url)
            .map_err(|_| invalid())?;
        if credential.api_key.len() > 8192 || credential.api_key.chars().any(char::is_control) {
            return Err(invalid());
        }
        Ok(kemo_runtime::workflow::RunGatewayKey {
            origin,
            api_key: credential.api_key.clone(),
        })
    };
    for (id, credential) in request.gateway_keys {
        let source = workflow.nodes.get(&id).ok_or_else(invalid)?;
        let reference = &source.module.reference;
        let probe = reference.package.as_str() == GATEWAY_PACKAGE
            && reference.contribution.as_str() == "gateway_probe";
        if !probe && reference.to_string() != "kemo.builtin.text-tools/api_config" {
            return Err(invalid());
        }
        if source
            .definition
            .config
            .get("base_url")
            .and_then(Value::as_str)
            != Some(credential.base_url.as_str())
            || credential.api_key.trim().is_empty()
        {
            return Err(invalid());
        }
        let key = connection(&credential)?;
        let mut used = false;
        for (target_id, target) in &mut workflow.nodes {
            if target.module.reference.package.as_str() != GATEWAY_PACKAGE {
                continue;
            }
            let matches = if probe {
                target_id == &id
            } else {
                workflow
                    .config_incoming
                    .get(target_id)
                    .is_some_and(|bindings| {
                        let mut model = bindings.iter().filter(|b| b.config_input_id == "model");
                        model.next().is_some_and(|b| b.provider_node == id)
                            && model.next().is_none()
                    })
            };
            if matches {
                if target.gateway_key.is_some() {
                    return Err(invalid());
                }
                target.gateway_key = Some(key.clone());
                used = true;
            }
        }
        if !used {
            return Err(invalid());
        }
    }
    if let Some(credential) = request.gateway {
        let key = connection(&credential)?;
        for node in workflow.nodes.values_mut() {
            let reference = &node.module.reference;
            if reference.package.as_str() == GATEWAY_PACKAGE
                && matches!(
                    reference.contribution.as_str(),
                    "gateway_chat"
                        | "gateway_agent"
                        | "gateway_embedding"
                        | "gateway_rerank"
                        | "gateway_probe"
                )
                && node.gateway_key.is_none()
            {
                node.gateway_key = Some(key.clone());
            }
        }
    }
    Ok(())
}

async fn create_run(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> ApiResult {
    launch_run(state, id, body, None).await
}

async fn launch_run(
    state: SharedState,
    id: String,
    body: Bytes,
    timer: Option<&kemo_runtime::persistence::timers::DueTimer>,
) -> ApiResult {
    let document = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        store
            .workflow(&id)?
            .ok_or_else(|| ApiError::not_found(format!("未找到工作流：{id}")))?
    };
    let declared_models = gateway_policy_scan_document(&state.gateway_policy, &document)?;
    let registry = state
        .registry
        .read()
        .map_err(|_| internal_lock_error())?
        .clone();
    let mut resolved = match resolve(document.clone(), &registry) {
        Ok(resolved) => resolved,
        Err(RuntimeError::InvalidWorkflow(message)) => {
            return Err(ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "graph_invalid",
                "工作流图校验失败",
            )
            .with_details(json!({ "problems": message.split('\n').collect::<Vec<_>>() })));
        }
        Err(other) => return Err(other.into()),
    };
    bind_run_keys(&mut resolved, &state.gateway_policy, &body)?;
    enforce_gateway_models(&state.gateway_catalog, &declared_models).await?;
    let snapshot = serde_json::to_value(&document).map_err(|error| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            error.to_string(),
        )
    })?;

    let run_id: OpaqueId = format!("run_{}", uuid::Uuid::new_v4().simple())
        .parse()
        .map_err(|_| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "run id 生成失败",
            )
        })?;

    {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        let started = store.transaction(|| {
            if let Some(timer) = timer {
                if timer.revision != document.revision
                    || !store.advance_timer(timer, Some(&run_id), None)?
                {
                    return Ok(false);
                }
            }
            store.create_run(&run_id, &document, RunState::Created, Some(&snapshot))?;
            let created = Envelope::new(
                run_id.clone(),
                1,
                format!("evt_{}", uuid::Uuid::new_v4().simple())
                    .parse::<OpaqueId>()
                    .expect("event id 必须合法"),
                now_rfc3339(),
                EventType::RunCreated,
                json!({
                    "workflow_id": document.id,
                    "revision": document.revision,
                    "trigger": if timer.is_some() {"timer"} else {"manual"},
                    "restart": recovery::restart_marker(&resolved,&registry,0),
                }),
            );
            store.append_event(&created)?;
            Ok(true)
        })?;
        if !started {
            return Ok(Json(json!({"status":"skipped"})));
        }
    }

    let cancel = CancelFlag::new();
    if let Ok(mut running) = state.running.lock() {
        running.insert(run_id.as_str().to_string(), cancel.clone());
    }
    spawn_run(
        state.clone(),
        run_id.clone(),
        resolved,
        registry,
        snapshot,
        cancel,
        None,
    );

    Ok(Json(json!({
        "run_id": run_id,
        "workflow_id": document.id,
        "events_url": format!("/api/runs/{run_id}/events"),
        "status": "created",
    })))
}

/// 程序化调用：创建运行并同步等待其结束（或 `waiting_interaction` / 超时）。
///
/// 面向 CLI、脚本与外部系统集成：不依赖事件流轮询；返回运行终态、节点状态与产物指针。
async fn invoke_workflow(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<InvokeWorkflowBody>,
) -> ApiResult {
    let timeout_ms = body.timeout_ms.unwrap_or(120_000).clamp(50, 600_000);
    let started = Instant::now();
    let created: Json<Value> = create_run(State(state.clone()), AxumPath(id), Bytes::new()).await?;
    let run_id = created
        .0
        .get("run_id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "运行 ID 缺失",
            )
        })?;
    let run_oid: OpaqueId = run_id.parse().map_err(|_| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "run id 生成失败",
        )
    })?;

    let mut timed_out = false;
    let mut awaiting_interaction = false;
    let mut record = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        store
            .run(&run_id)?
            .ok_or_else(|| ApiError::not_found(format!("未找到运行：{run_id}")))?
    };
    loop {
        let state_name = record.state.as_str();
        if matches!(
            state_name,
            "succeeded" | "failed" | "cancelled" | "interrupted"
        ) {
            break;
        }
        if state_name == "waiting_interaction" {
            awaiting_interaction = true;
            break;
        }
        if started.elapsed().as_millis() as u64 >= timeout_ms {
            timed_out = true;
            break;
        }
        sleep(std::time::Duration::from_millis(50)).await;
        record = {
            let store = state.store.lock().map_err(|_| internal_lock_error())?;
            store
                .run(&run_id)?
                .ok_or_else(|| ApiError::not_found(format!("未找到运行：{run_id}")))?
        };
    }

    let nodes: Vec<Value> = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        store
            .node_runs(&run_oid)?
            .into_iter()
            .map(|node| {
                json!({
                    "node_id": node.node_id,
                    "state": node.state.as_str(),
                    "attempt": node.attempt,
                    "outputs": node.outputs,
                    "error": node.error,
                    "started_at": node.started_at,
                    "finished_at": node.finished_at,
                })
            })
            .collect()
    };

    // 挂起时附带最近一次交互请求，便于调用方直接提交决策。
    let interaction = if awaiting_interaction {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        store
            .events_since(&run_id, 0)?
            .into_iter()
            .rev()
            .find(|event| event.event_type == EventType::NodeInteractionRequested)
            .map(|event| {
                json!({
                    "interaction_id": event.payload.get("interaction_id"),
                    "schema": event.payload.get("schema"),
                    "node_id": event.node_id,
                })
            })
    } else {
        None
    };

    Ok(Json(json!({
        "run_id": run_id,
        "workflow_id": record.workflow_id,
        "workflow_revision": record.workflow_revision,
        "state": record.state.as_str(),
        "timed_out": timed_out,
        "waiting_interaction": awaiting_interaction,
        "interaction": interaction,
        "duration_ms": started.elapsed().as_millis() as u64,
        "error": record.error,
        "events_url": format!("/api/runs/{run_id}/events"),
        "nodes": nodes,
    })))
}

fn spawn_run(
    state: SharedState,
    run_id: OpaqueId,
    resolved: ResolvedWorkflow,
    registry: RegistryState,
    snapshot: Value,
    cancel: CancelFlag,
    resume: Option<ResumeSeed>,
) {
    let _ = snapshot;
    tokio::spawn(async move {
        // 全局运行队列：超出 KEMO_MAX_CONCURRENT_RUNS 的运行保持 created 状态等待推进。
        let _run_permit = match state.run_permits.clone().acquire_owned().await {
            Ok(permit) => permit,
            Err(_) => return,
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
        if resolved.loop_edges.is_empty() {
            options.checkpoint = Some(recovery::writer(state.store.clone(), run_id.clone()));
        }

        let store_for_sink = state.clone();
        let run_for_sink = run_id.clone();
        let cancel_on_error = options.cancel.clone();
        let mut sink = move |envelope: Envelope| {
            let Ok(store) = store_for_sink.store.lock() else {
                cancel_on_error.cancel();
                return;
            };
            let persisted = store.transaction(|| {
                if !store.append_event(&envelope)? {
                    return Err(RuntimeError::Engine("运行事件序号冲突".into()));
                }
                if envelope.event_type == EventType::RunStateChanged {
                    if let Some(next) = envelope.payload["to"]
                        .as_str()
                        .and_then(RunState::from_known)
                    {
                        if matches!(
                            next,
                            RunState::Running
                                | RunState::WaitingInteraction
                                | RunState::Paused
                                | RunState::Cancelling
                        ) {
                            store.set_run_state(&run_for_sink, next, None)?;
                        }
                    }
                }
                if envelope.event_type == EventType::RunFinished {
                    if let Some(next) = envelope.payload["state"]
                        .as_str()
                        .and_then(RunState::from_known)
                    {
                        store.set_run_state(&run_for_sink, next, envelope.payload.get("error"))?;
                    }
                }
                let projection = match envelope.event_type {
                    EventType::NodeStarted => Some(NodeState::Running),
                    EventType::NodeSkipped => Some(NodeState::Skipped),
                    EventType::NodeStateChanged
                        if envelope.payload["to"] == "waiting_interaction" =>
                    {
                        Some(NodeState::WaitingInteraction)
                    }
                    EventType::NodeStateChanged if envelope.payload["to"] == "cancelled" => {
                        Some(NodeState::Cancelled)
                    }
                    _ => None,
                };
                if let (Some(next), Some(node)) = (projection, &envelope.node_id) {
                    store.upsert_node_run(&NodeRunRecord {
                        run_id: run_for_sink.clone(),
                        node_id: node.to_string(),
                        execution_id: envelope
                            .execution_id
                            .clone()
                            .unwrap_or_else(|| envelope.event_id.clone()),
                        attempt: 1,
                        state: next,
                        inputs: None,
                        outputs: None,
                        error: None,
                        started_at: Some(envelope.ts.clone()),
                        finished_at: None,
                    })?;
                }
                Ok(())
            });
            if let Err(error) = persisted {
                tracing::error!("运行事件保存失败，停止调度：{error}");
                cancel_on_error.cancel();
                return;
            }
            if envelope.event_type == EventType::NodeArtifact {
                if let Some(asset_id) = envelope.payload.get("asset_id").and_then(Value::as_str) {
                    if let Some(sha) = digest_from_asset_id(asset_id) {
                        let record = AssetRecord {
                            asset_id: format!("sha256:{sha}"),
                            sha256: sha,
                            mime_type: envelope
                                .payload
                                .get("mime_type")
                                .and_then(Value::as_str)
                                .unwrap_or("application/octet-stream")
                                .to_string(),
                            file_name: envelope
                                .payload
                                .get("file_name")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            size_bytes: envelope
                                .payload
                                .get("size_bytes")
                                .and_then(Value::as_u64)
                                .unwrap_or(0),
                            source: "artifact".to_string(),
                            created_at: envelope.ts.clone(),
                        };
                        let _ = store.asset_put(&record);
                    }
                }
            }
        };

        let outcome = engine
            .run(run_id.clone(), &resolved, options, &mut sink)
            .await;
        if let Ok(store) = state.store.lock() {
            match &outcome {
                Ok(report) => {
                    for node_report in &report.node_reports {
                        let record = NodeRunRecord {
                            run_id: run_id.clone(),
                            node_id: node_report.node_id.clone(),
                            execution_id: format!("exec_{}", uuid::Uuid::new_v4().simple())
                                .parse()
                                .expect("exec id 必须合法"),
                            attempt: 1,
                            state: NodeState::from_known(&node_report.state)
                                .unwrap_or(NodeState::Failed),
                            inputs: None,
                            outputs: Some(
                                serde_json::to_value(&node_report.outputs).unwrap_or(Value::Null),
                            ),
                            error: node_report.error.clone(),
                            started_at: None,
                            finished_at: Some(now_rfc3339()),
                        };
                        let _ = store.upsert_node_run(&record);
                    }
                    let state_value =
                        RunState::from_known(&report.state).unwrap_or(RunState::Failed);
                    let error = report.error.clone();
                    let _ = store.set_run_state(&run_id, state_value, error.as_ref());
                }
                Err(error) => {
                    let seq = store.event_count(run_id.as_str()).unwrap_or(1) + 1;
                    let envelope = Envelope::new(
                        run_id.clone(),
                        seq,
                        format!("evt_{}", uuid::Uuid::new_v4().simple())
                            .parse::<OpaqueId>()
                            .expect("event id 必须合法"),
                        now_rfc3339(),
                        EventType::RunStateChanged,
                        json!({ "from": "running", "to": "failed" }),
                    );
                    let _ = store.append_event(&envelope);
                    let _ = store.set_run_state(
                        &run_id,
                        RunState::Failed,
                        Some(&json!({
                            "code": "runtime_error",
                            "message": error.to_string(),
                        })),
                    );
                }
            }
        }
        if let Ok(mut running) = state.running.lock() {
            running.remove(run_id.as_str());
        }
    });
}

#[derive(Deserialize)]
struct RunsQuery {
    workflow_id: Option<String>,
}
async fn list_runs(State(state): State<SharedState>, Query(query): Query<RunsQuery>) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let runs = store.list_workflow_runs(query.workflow_id.as_deref(), 100)?;
    Ok(Json(json!({ "runs": runs })))
}

// 只列本进程仍持有的任务。历史列表有 100 条上限，也可能包含旧进程遗留的非终态记录。
async fn active_runs(State(state): State<SharedState>) -> ApiResult {
    let ids: Vec<_> = state
        .running
        .lock()
        .map_err(|_| internal_lock_error())?
        .keys()
        .cloned()
        .collect();
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let mut runs = Vec::new();
    for id in ids {
        let Some(run) = store.run(&id)? else { continue };
        if matches!(
            run.state,
            RunState::Succeeded | RunState::Failed | RunState::Cancelled | RunState::Interrupted
        ) {
            continue;
        }
        runs.push(RunSummary {
            run_id: run.run_id,
            workflow_id: run.workflow_id,
            workflow_revision: run.workflow_revision,
            state: run.state,
            created_at: run.created_at,
            updated_at: run.updated_at,
        });
    }
    runs.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.run_id.as_str().cmp(a.run_id.as_str()))
    });
    Ok(Json(
        json!({ "runs": runs, "attention": store.recoveries(None)? }),
    ))
}

async fn get_run(State(state): State<SharedState>, AxumPath(id): AxumPath<String>) -> ApiResult {
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let run = store
        .run(&id)?
        .ok_or_else(|| ApiError::not_found(format!("未找到运行：{id}")))?;
    Ok(Json(json!({
        "run_id": run.run_id,
        "workflow_id": run.workflow_id,
        "workflow_revision": run.workflow_revision,
        "state": run.state.as_str(),
        "created_at": run.created_at,
        "updated_at": run.updated_at,
        "error": run.error,
        "snapshot": run.snapshot,
        "recovery": store.recoveries(Some(&id))?.first(),
    })))
}

async fn get_run_nodes(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let run_id: OpaqueId = id
        .parse()
        .map_err(|_| ApiError::bad_request("run id 不合法"))?;
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let records = store.node_runs(&run_id)?;
    let nodes: Vec<Value> = records
        .into_iter()
        .map(|record| {
            json!({
                "run_id": record.run_id,
                "node_id": record.node_id,
                "execution_id": record.execution_id,
                "attempt": record.attempt,
                "state": record.state.as_str(),
                "inputs": record.inputs,
                "outputs": record.outputs,
                "error": record.error,
                "started_at": record.started_at,
                "finished_at": record.finished_at,
            })
        })
        .collect();
    Ok(Json(json!({ "nodes": nodes })))
}

#[derive(Debug, Deserialize)]
struct EventsQuery {
    #[serde(default)]
    since_seq: Option<u64>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn get_run_events(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<EventsQuery>,
) -> ApiResult {
    let since = query.since_seq.unwrap_or(0);
    let limit = query.limit.unwrap_or(500).clamp(1, 2000);
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let events = store.events_since(&id, since)?;
    let total = events.len();
    let events: Vec<Envelope> = events.into_iter().take(limit).collect();
    let last_seq = events.last().map(|event| event.seq).unwrap_or(since);
    Ok(Json(json!({
        "run_id": id,
        "events": events,
        "last_seq": last_seq,
        "has_more": total > limit,
    })))
}

async fn cancel_run(State(state): State<SharedState>, AxumPath(id): AxumPath<String>) -> ApiResult {
    let cancel = state
        .running
        .lock()
        .map_err(|_| internal_lock_error())?
        .get(&id)
        .cloned();
    match cancel {
        Some(flag) => {
            if !state
                .store
                .lock()
                .map_err(|_| internal_lock_error())?
                .request_cancel(&id)?
            {
                return Err(ApiError::conflict("run_not_active", "运行不在活动状态"));
            }
            flag.cancel();
            Ok(Json(json!({ "cancelling": true })))
        }
        None => Err(ApiError::conflict("run_not_active", "运行不在活动状态")),
    }
}

/// 从检查点恢复：以父 run 的快照为图，继承已完成节点的输出、跳过集合、
/// 重跑次数与控制门状态，只重新执行未完成的节点。
async fn resume_run(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    body: Bytes,
) -> ApiResult {
    resume_checkpoint(state, id, body, false).await
}

async fn resume_checkpoint(
    state: SharedState,
    id: String,
    body: Bytes,
    automatic: bool,
) -> ApiResult {
    // 1) 读取父 run、快照、节点记录与事件历史。
    let (parent_run_id, document, snapshot, records, events, interrupted) = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        let run = store
            .run(&id)?
            .ok_or_else(|| ApiError::not_found(format!("未找到运行：{id}")))?;
        let terminal = matches!(
            run.state,
            RunState::Succeeded | RunState::Failed | RunState::Cancelled | RunState::Interrupted
        );
        if !terminal {
            return Err(ApiError::conflict(
                "run_not_finished",
                "只有已经结束的运行才能从检查点恢复",
            ));
        }
        let snapshot = run.snapshot.clone().ok_or_else(|| {
            ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "snapshot_missing",
                "该运行没有工作流快照，无法从检查点恢复",
            )
        })?;
        let document: WorkflowDocument =
            serde_json::from_value(snapshot.clone()).map_err(|_| {
                ApiError::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "snapshot_invalid",
                    "运行快照无法解析为工作流",
                )
            })?;
        let records = store.node_runs(&run.run_id)?;
        let events = store.events_since(run.run_id.as_str(), 0)?;
        if automatic && store.workflow(&run.workflow_id)?.is_none() {
            return Err(ApiError::conflict(
                "manual_recovery",
                "工作流已删除或在回收站中",
            ));
        }
        let recovery = store.recoveries(Some(&id))?.pop();
        if recovery.as_ref().is_some_and(|r| r.child_id.is_some()) {
            return Err(ApiError::conflict(
                "already_resumed",
                "中断任务已恢复，请查看后续运行",
            ));
        }
        (
            run.run_id,
            document,
            snapshot,
            records,
            events,
            recovery.is_some(),
        )
    };

    // 2) 解析快照并重建恢复种子。
    let declared_models = gateway_policy_scan_document(&state.gateway_policy, &document)?;
    let registry = state
        .registry
        .read()
        .map_err(|_| internal_lock_error())?
        .clone();
    let mut resolved = match resolve(document.clone(), &registry) {
        Ok(resolved) => resolved,
        Err(RuntimeError::InvalidWorkflow(message)) => {
            return Err(ApiError::new(
                StatusCode::UNPROCESSABLE_ENTITY,
                "graph_invalid",
                "工作流图校验失败",
            )
            .with_details(json!({ "problems": message.split('\n').collect::<Vec<_>>() })));
        }
        Err(other) => return Err(other.into()),
    };

    bind_run_keys(&mut resolved, &state.gateway_policy, &body)?;
    let mut seed = ResumeSeed::default();
    let mut inherited: Vec<NodeRunRecord> = Vec::new();
    for record in &records {
        match record.state {
            NodeState::Succeeded => {
                let invalid = || {
                    ApiError::conflict(
                        "checkpoint_invalid",
                        format!("节点 {} 的已完成输出无法读取", record.node_id),
                    )
                };
                let values: BTreeMap<String, Vec<DataValue>> =
                    serde_json::from_value(record.outputs.clone().ok_or_else(invalid)?)
                        .map_err(|_| invalid())?;
                let node = resolved.node(&record.node_id).ok_or_else(invalid)?;
                if let Some(port) = kemo_runtime::executor::missing_required_file(
                    &node.module.contract.outputs,
                    &values,
                ) {
                    return Err(ApiError::conflict(
                        "checkpoint_missing_file",
                        format!(
                            "检查点中节点 {} 缺少文件输出 {}，请重新运行工作流",
                            record.node_id, port.id
                        ),
                    ));
                }
                for value in values.values().flatten() {
                    if value.data_type.is_media() || value.data_type == DataType::AssetRef {
                        let digest = value
                            .value
                            .as_ref()
                            .and_then(|v| v["asset_id"].as_str())
                            .and_then(digest_from_asset_id);
                        if !digest.is_some_and(|sha| state.cas.read_verified(&sha).is_ok()) {
                            return Err(ApiError::conflict(
                                "checkpoint_missing_file",
                                "检查点引用的资产缺失或损坏",
                            ));
                        }
                    }
                }
                seed.completed.insert(record.node_id.clone(), values);
                inherited.push(record.clone());
            }
            NodeState::Skipped => {
                seed.skipped.insert(record.node_id.clone());
                inherited.push(record.clone());
            }
            _ => {}
        }
        let attempt = seed.attempts.entry(record.node_id.clone()).or_insert(0);
        *attempt = (*attempt).max(record.attempt);
    }
    for event in &events {
        match event.event_type {
            EventType::NodeStarted => {
                if let (Some(node), Some(attempt)) =
                    (&event.node_id, event.payload["attempt"].as_u64())
                {
                    let attempt = u32::try_from(attempt)
                        .ok()
                        .filter(|n| *n < u32::MAX)
                        .ok_or_else(|| {
                            ApiError::conflict("checkpoint_invalid", "节点执行次数不合法")
                        })?;
                    let counter = seed.attempts.entry(node.to_string()).or_default();
                    *counter = (*counter).max(attempt);
                }
            }
            EventType::ControlSignal => {
                let Some(signal) = event.payload.get("signal").and_then(Value::as_str) else {
                    continue;
                };
                let Some(from) = event.payload.get("from_node_id").and_then(Value::as_str) else {
                    continue;
                };
                let route = event.payload.get("route").and_then(Value::as_str);
                if let Some(gates) = resolved.control_outgoing.get(from) {
                    for gate in gates {
                        let matched = gate.signal == signal
                            && (gate.key.is_none() || gate.key.as_deref() == route);
                        if matched {
                            seed.activated_controls.insert(gate.edge_id.clone());
                        }
                    }
                }
            }
            EventType::LoopIteration => {
                let edge_id = event.payload.get("edge_id").and_then(Value::as_str);
                let iteration = event.payload.get("iteration").and_then(Value::as_u64);
                if let (Some(edge_id), Some(iteration)) = (edge_id, iteration) {
                    let counter = seed.loop_iterations.entry(edge_id.to_string()).or_insert(0);
                    *counter = (*counter).max(iteration as u32);
                }
            }
            _ => {}
        }
    }

    let depth = if automatic {
        recovery::validate(
            &resolved,
            &registry,
            &events,
            &records,
            &seed,
            state.gateway_policy.is_enforced(),
        )?
    } else {
        0
    };
    enforce_gateway_models(&state.gateway_catalog, &declared_models).await?;
    // 3) 创建新的 run，写入 run.created 事件并复制继承节点的记录。
    let run_id: OpaqueId = format!("run_{}", uuid::Uuid::new_v4().simple())
        .parse()
        .map_err(|_| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "run id 生成失败",
            )
        })?;
    let resumed_nodes: Vec<String> = seed.completed.keys().cloned().collect();
    let skipped_nodes: Vec<String> = seed.skipped.iter().cloned().collect();
    {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        if interrupted
            && store
                .recoveries(Some(&id))?
                .iter()
                .any(|r| r.child_id.is_some())
        {
            return Err(ApiError::conflict(
                "already_resumed",
                "中断任务已恢复，请查看后续运行",
            ));
        }
        store.transaction(|| {
            store.create_run(&run_id, &document, RunState::Created, Some(&snapshot))?;
            let created = Envelope::new(
                run_id.clone(),
                1,
                format!("evt_{}", uuid::Uuid::new_v4().simple())
                    .parse::<OpaqueId>()
                    .expect("event id 必须合法"),
                now_rfc3339(),
                EventType::RunCreated,
                json!({
                    "workflow_id": document.id,
                    "revision": document.revision,
                    "trigger": "resume",
                    "automatic":automatic,
                    "restart": recovery::restart_marker(&resolved,&registry,depth),
                    "parent_run_id": parent_run_id,
                    "resumed_nodes": resumed_nodes,
                    "skipped_nodes": skipped_nodes,
                }),
            );
            store.append_event(&created)?;
            for record in &inherited {
                let mut copy = record.clone();
                copy.run_id = run_id.clone();
                store.upsert_node_run(&copy)?;
            }
            if interrupted {
                store.link_recovery(&id, run_id.as_str())?;
            }
            Ok(())
        })?;
    }

    let cancel = CancelFlag::new();
    if let Ok(mut running) = state.running.lock() {
        running.insert(run_id.as_str().to_string(), cancel.clone());
    }
    spawn_run(
        state.clone(),
        run_id.clone(),
        resolved,
        registry,
        snapshot,
        cancel,
        Some(seed),
    );

    Ok(Json(json!({
        "run_id": run_id,
        "parent_run_id": parent_run_id,
        "workflow_id": document.id,
        "events_url": format!("/api/runs/{run_id}/events"),
        "status": "created",
        "trigger": "resume",
    })))
}

#[derive(Debug, Deserialize)]
struct InteractionDecisionBody {
    decision: Value,
}

async fn respond_interaction(
    State(state): State<SharedState>,
    AxumPath((_run_id, interaction_id)): AxumPath<(String, String)>,
    Json(body): Json<InteractionDecisionBody>,
) -> ApiResult {
    if state.interactions.respond(&interaction_id, body.decision) {
        Ok(Json(
            json!({ "accepted": true, "interaction_id": interaction_id }),
        ))
    } else {
        Err(ApiError::not_found(format!(
            "未找到待应答交互：{interaction_id}"
        )))
    }
}

fn internal_lock_error() -> ApiError {
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "服务内部锁不可用",
    )
}

// ---------------------------------------------------------------------------
// 资产库（多模态输入输出，Phase 2）
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct AssetListQuery {
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct AssetUploadQuery {
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    source: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AssetContentQuery {
    run_id: Option<String>,
    seq: Option<u64>,
    #[serde(default)]
    mime: Option<String>,
    #[serde(default)]
    file_name: Option<String>,
    #[serde(default)]
    download: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct AssetGcQuery {
    /// 只回收创建时间早于该秒数的未引用资产（默认 24h）。
    #[serde(default)]
    grace_seconds: Option<u64>,
    #[serde(default)]
    dry_run: Option<bool>,
}

fn digest_from_asset_id(value: &str) -> Option<String> {
    let candidate = value.strip_prefix("sha256:").unwrap_or(value);
    ContentStore::valid_digest(candidate).then(|| candidate.to_string())
}

fn normalize_mime(raw: &str) -> String {
    let head = raw.split(';').next().unwrap_or("").trim();
    if head.is_empty() || !head.contains('/') || head.len() > 127 {
        "application/octet-stream".to_string()
    } else {
        head.to_ascii_lowercase()
    }
}

fn sanitize_file_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let cleaned: String = trimmed
        .chars()
        .map(|ch| {
            if ch == '/' || ch == '\\' || ch == ':' || ch.is_control() {
                '_'
            } else {
                ch
            }
        })
        .take(255)
        .collect();
    Some(cleaned)
}

fn sanitize_source(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ':') {
                ch
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "upload".to_string()
    } else {
        cleaned
    }
}

fn ascii_attachment_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '_'
            }
        })
        .take(120)
        .collect();
    if cleaned.is_empty() {
        "asset".to_string()
    } else {
        cleaned
    }
}

/// RFC 5987 的 UTF-8 百分号编码（文件名）。
fn percent_component(raw: &str) -> String {
    let mut out = String::new();
    for byte in raw.as_bytes() {
        let keep = matches!(
            *byte,
            b'A'..=b'Z'
                | b'a'..=b'z'
                | b'0'..=b'9'
                | b'!'
                | b'#'
                | b'$'
                | b'&'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
        );
        if keep {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 为资产响应附加缓存/内容类型/下载头。
fn apply_asset_headers(
    mut response: Response,
    mime: &str,
    file_name: Option<&str>,
    download: bool,
    content_length: u64,
) -> Response {
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(mime) {
        headers.insert(header::CONTENT_TYPE, value);
    }
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(content_length));
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(name) = file_name {
        let disposition = format!(
            "{}; filename=\"{}\"; filename*=UTF-8''{}",
            if download { "attachment" } else { "inline" },
            ascii_attachment_name(name),
            percent_component(name)
        );
        if let Ok(value) = HeaderValue::from_str(&disposition) {
            headers.insert(header::CONTENT_DISPOSITION, value);
        }
    }
    response
}

/// 解析 `Range: bytes=...`；`None` 表示忽略该头，`Some(Err(()))` 表示不可满足（416）。
fn parse_range_header(raw: &str, total: u64) -> Option<std::result::Result<(u64, u64), ()>> {
    let spec = raw.trim().strip_prefix("bytes=")?.trim();
    if spec.is_empty() || total == 0 {
        return Some(Err(()));
    }
    let (start_raw, end_raw) = spec.split_once('-')?;
    let (start, end) = if start_raw.is_empty() {
        // suffix：bytes=-N 表示最后 N 字节
        let suffix: u64 = end_raw.trim().parse().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        let start = total.saturating_sub(suffix);
        (start, total - 1)
    } else {
        let start: u64 = start_raw.trim().parse().ok()?;
        let end = if end_raw.trim().is_empty() {
            total.saturating_sub(1)
        } else {
            end_raw.trim().parse().ok()?
        };
        (start, end.min(total.saturating_sub(1)))
    };
    if start > end || start >= total {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

async fn list_assets(
    State(state): State<SharedState>,
    Query(query): Query<AssetListQuery>,
) -> ApiResult {
    let limit = query.limit.unwrap_or(100).clamp(1, 500);
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let assets = store.asset_list(limit).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_store_failed",
            error.to_string(),
        )
    })?;
    Ok(Json(json!({ "assets": assets })))
}

async fn upload_asset(
    State(state): State<SharedState>,
    Query(query): Query<AssetUploadQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    if body.is_empty() {
        return Err(ApiError::bad_request("资产内容为空"));
    }
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(normalize_mime)
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let sha256 = ContentStore::digest(&body);
    let asset_id = ContentStore::asset_id(&sha256).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_id_invalid",
            error.to_string(),
        )
    })?;
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    if store
        .asset_get(&asset_id)
        .map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "asset_store_failed",
                error.to_string(),
            )
        })?
        .is_none()
    {
        let used = store.asset_total_size().map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "asset_store_failed",
                error.to_string(),
            )
        })?;
        if asset_quota_exceeded(used, body.len() as u64, state.asset_quota_bytes) {
            return Err(ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "asset_quota_exceeded",
                format!(
                    "资产库配额不足：已用 {used} 字节，本次 {} 字节，配额 {} 字节",
                    body.len(),
                    state.asset_quota_bytes
                ),
            )
            .with_details(json!({
                "used_bytes": used,
                "incoming_bytes": body.len(),
                "quota_bytes": state.asset_quota_bytes,
            })));
        }
    }
    let blob = state.cas.write_bytes(&body).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_write_failed",
            error.to_string(),
        )
    })?;
    let record = AssetRecord {
        asset_id,
        sha256: blob.sha256,
        mime_type: mime,
        file_name: query.file_name.as_deref().and_then(sanitize_file_name),
        size_bytes: blob.size_bytes,
        source: sanitize_source(query.source.as_deref().unwrap_or("upload")),
        created_at: now_rfc3339(),
    };
    store.asset_put(&record).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_store_failed",
            error.to_string(),
        )
    })?;
    Ok((StatusCode::CREATED, Json(json!({ "asset": record }))))
}

async fn get_asset(State(state): State<SharedState>, AxumPath(id): AxumPath<String>) -> ApiResult {
    let sha = digest_from_asset_id(&id)
        .ok_or_else(|| ApiError::bad_request("资产 ID 不合法（应为 sha256:<hex>）"))?;
    let asset_id = format!("sha256:{sha}");
    if let Some(record) = state
        .store
        .lock()
        .map_err(|_| internal_lock_error())?
        .asset_get(&asset_id)
        .map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "asset_store_failed",
                error.to_string(),
            )
        })?
    {
        return Ok(Json(json!({ "asset": record })));
    }
    if !state.cas.blob_exists(&sha) {
        return Err(ApiError::not_found(format!("未找到资产：{asset_id}")));
    }
    let size_bytes = state
        .cas
        .read_bytes(&sha)
        .map(|bytes| bytes.len() as u64)
        .map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "asset_read_failed",
                error.to_string(),
            )
        })?;
    let record = AssetRecord {
        asset_id,
        sha256: sha,
        mime_type: "application/octet-stream".to_string(),
        file_name: None,
        size_bytes,
        source: "artifact".to_string(),
        created_at: now_rfc3339(),
    };
    Ok(Json(json!({ "asset": record })))
}

async fn get_asset_content(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<AssetContentQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let sha = digest_from_asset_id(&id)
        .ok_or_else(|| ApiError::bad_request("资产 ID 不合法（应为 sha256:<hex>）"))?;
    let asset_id = format!("sha256:{sha}");
    let (mime, file_name) = {
        let store = state.store.lock().map_err(|_| internal_lock_error())?;
        match (query.run_id.as_deref(), query.seq) {
            (Some(run), Some(seq)) => {
                // CAS 只决定内容，同一摘要可有多个不同名称和格式的交付事件。
                let event = store
                    .artifact_event(run, seq)?
                    .filter(|event| {
                        event.payload["asset_id"]
                            .as_str()
                            .and_then(digest_from_asset_id)
                            .as_ref()
                            == Some(&sha)
                    })
                    .ok_or_else(|| ApiError::not_found("未找到与此资产匹配的运行产物"))?;
                (
                    normalize_mime(event.payload["mime_type"].as_str().unwrap_or_default()),
                    event.payload["file_name"]
                        .as_str()
                        .and_then(sanitize_file_name),
                )
            }
            (None, None) => {
                let record = store.asset_get(&asset_id)?;
                let mime = record
                    .as_ref()
                    .map(|record| record.mime_type.clone())
                    .or_else(|| query.mime.as_deref().map(normalize_mime))
                    .unwrap_or_else(|| "application/octet-stream".to_string());
                let name = record
                    .and_then(|record| record.file_name)
                    .or_else(|| query.file_name.as_deref().and_then(sanitize_file_name));
                (mime, name)
            }
            _ => return Err(ApiError::bad_request("run_id 与 seq 必须同时提供")),
        }
    };
    let download = query.download.unwrap_or(false);
    let path = state.cas.blob_file(&sha).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_read_failed",
            error.to_string(),
        )
    })?;
    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|_| ApiError::not_found(format!("未找到资产内容：{asset_id}")))?;
    if !metadata.is_file() {
        return Err(ApiError::not_found(format!("未找到资产内容：{asset_id}")));
    }
    let total = metadata.len();
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|raw| parse_range_header(raw, total));
    let (status, start, end) = match range {
        Some(Err(())) => {
            return Err(ApiError::new(
                StatusCode::RANGE_NOT_SATISFIABLE,
                "range_not_satisfiable",
                format!("Range 不可满足（内容长度 {total}）"),
            ))
        }
        Some(Ok((start, end))) => (StatusCode::PARTIAL_CONTENT, start, end),
        None => (StatusCode::OK, 0, total.saturating_sub(1)),
    };
    let length = if total == 0 { 0 } else { end - start + 1 };
    let mut file = tokio::fs::File::open(&path).await.map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_read_failed",
            error.to_string(),
        )
    })?;
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await.map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "asset_read_failed",
                error.to_string(),
            )
        })?;
    }
    let body = Body::from_stream(ReaderStream::new(file.take(length)));
    let mut response = Response::new(body);
    *response.status_mut() = status;
    if status == StatusCode::PARTIAL_CONTENT {
        if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
            response.headers_mut().insert(header::CONTENT_RANGE, value);
        }
    }
    Ok(apply_asset_headers(
        response,
        &mime,
        file_name.as_deref(),
        download,
        length,
    ))
}

/// 手动删除未引用资产（仍被工作流/运行记录引用时返回 409）。
async fn delete_asset(
    State(state): State<SharedState>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult {
    let sha = digest_from_asset_id(&id)
        .ok_or_else(|| ApiError::bad_request("资产 ID 不合法（应为 sha256:<hex>）"))?;
    let asset_id = format!("sha256:{sha}");
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let record = store.asset_get(&asset_id).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_store_failed",
            error.to_string(),
        )
    })?;
    if store.asset_referenced(&asset_id).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_store_failed",
            error.to_string(),
        )
    })? {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "asset_referenced",
            format!("资产 {asset_id} 仍被工作流或运行记录引用，无法删除"),
        ));
    }
    let removed = store.asset_delete(&asset_id).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_store_failed",
            error.to_string(),
        )
    })?;
    drop(store);
    let blob_removed = state.cas.delete_blob(&sha).unwrap_or(false);
    if !removed && !blob_removed {
        return Err(ApiError::not_found(format!("未找到资产：{asset_id}")));
    }
    Ok(Json(json!({
        "deleted": true,
        "asset_id": asset_id,
        "bytes_freed": record.map(|record| record.size_bytes).unwrap_or(0),
        "blob_removed": blob_removed,
    })))
}

/// 回收未引用且超过宽限期的资产（`dry_run=true` 只统计不删除）。
async fn gc_assets(
    State(state): State<SharedState>,
    Query(query): Query<AssetGcQuery>,
) -> ApiResult {
    let grace_seconds = query.grace_seconds.unwrap_or(24 * 3600);
    let dry_run = query.dry_run.unwrap_or(false);
    let cutoff = (Utc::now() - Duration::seconds(grace_seconds as i64))
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let store = state.store.lock().map_err(|_| internal_lock_error())?;
    let assets = store.asset_list(500).map_err(|error| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "asset_store_failed",
            error.to_string(),
        )
    })?;
    let scanned = assets.len();
    let mut deleted_assets = Vec::new();
    let mut freed_bytes = 0u64;
    let mut referenced = 0usize;
    let mut within_grace = 0usize;
    for asset in assets {
        if store.asset_referenced(&asset.asset_id).map_err(|error| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "asset_store_failed",
                error.to_string(),
            )
        })? {
            referenced += 1;
            continue;
        }
        if asset.created_at.as_str() > cutoff.as_str() {
            within_grace += 1;
            continue;
        }
        if !dry_run {
            store.asset_delete(&asset.asset_id).map_err(|error| {
                ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "asset_store_failed",
                    error.to_string(),
                )
            })?;
            let _ = state.cas.delete_blob(&asset.sha256);
        }
        freed_bytes = freed_bytes.saturating_add(asset.size_bytes);
        deleted_assets.push(asset.asset_id);
    }
    let kept = scanned - deleted_assets.len();
    Ok(Json(json!({
        "grace_seconds": grace_seconds,
        "cutoff": cutoff,
        "dry_run": dry_run,
        "scanned": scanned,
        "referenced": referenced,
        "within_grace": within_grace,
        "kept": kept,
        "deleted": deleted_assets.len(),
        "freed_bytes": freed_bytes,
        "deleted_assets": deleted_assets,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_uses_snapshot_for_limits_credentials_and_interpreters() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let config = AppConfig::load_with_env(root, None, Default::default(), |key| {
            Some(
                match key {
                    "KEMO_GATEWAY_ONLY" => "false",
                    "KEMO_MAX_PARALLEL" => "6",
                    "KEMO_MAX_CONCURRENT_RUNS" => "2",
                    "KEMO_ASSET_QUOTA_BYTES" => "900",
                    "KEMO_EXECUTOR_TIMEOUT_SECS" => "24",
                    "KEMO_EXECUTOR_MAX_LINE_BYTES" => "88000",
                    "KEMO_NODE_BIN" => "bin/node",
                    "KEMO_STATIC_DIR" => "static",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap();
        let state =
            AppState::with_config(RuntimePaths::from_config(root, &config), &config).unwrap();
        assert!(state.gateway_api_key.is_none());
        assert!(!state.gateway_policy.enabled);
        assert_eq!(state.run_permits.available_permits(), 2);
        assert_eq!(state.asset_quota_bytes, 900);
        assert_eq!(state.max_parallel, 6);
        assert_eq!(state.executors.default_timeout.as_secs(), 24);
        assert_eq!(state.executors.limits.max_line_bytes, Some(88000));
        assert_eq!(
            state.executors.interpreter_for(&["js".into()]),
            Some(root.join("bin/node"))
        );
        assert_eq!(state.static_dir, root.join("static"));
    }

    #[test]
    fn missing_key_rejects_host_before_opening_database() {
        let dir = tempfile::tempdir().unwrap();
        let config = AppConfig::load_with_env(dir.path(), None, Default::default(), |k| {
            (k == "KEMO_GATEWAY_PACKAGE_SHA256").then(|| "f".repeat(64))
        })
        .unwrap();
        let paths = RuntimePaths::from_config(dir.path(), &config);
        let db = paths.database_path();
        let error = AppState::with_config(paths, &config).err().unwrap();
        assert!(error.to_string().contains("KEMO_GATEWAY_API_KEY"));
        assert!(!db.exists());
    }

    #[tokio::test]
    async fn reload_keeps_in_flight_permits_and_snapshot() {
        use kemo_runtime::discovery::{ExtensionRoot, ExtensionSource};
        let registry = Registry::load_roots(&[ExtensionRoot {
            path: std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../extensions/builtin"),
            source: ExtensionSource::Builtin,
        }]);
        let mut active = RegistryState {
            governor: Arc::new(ModuleGovernor::from_registry(&registry)),
            registry: Arc::new(registry.clone()),
            executors: ExecutorManager::new(),
            usage: Arc::new(()),
        };
        let old = active.clone();
        let key: QualifiedRef = "kemo.builtin.text-tools/slow".parse().unwrap();
        let permit = old.governor.acquire(&key).await.unwrap();
        active.publish(registry).unwrap();
        assert!(tokio::time::timeout(
            std::time::Duration::from_millis(30),
            active.governor.acquire(&key)
        )
        .await
        .is_err());
        assert!(active.publish(Registry::default()).is_err());
        assert!(old.module(&key).is_some() && active.module(&key).is_some());
        drop(permit);
        assert!(tokio::time::timeout(
            std::time::Duration::from_secs(1),
            active.governor.acquire(&key)
        )
        .await
        .unwrap()
        .is_some());
    }

    #[test]
    fn run_body_keeps_credentials_optional() {
        let empty: RunRequest = serde_json::from_str("{}").unwrap();
        assert!(empty.gateway.is_none() && empty.gateway_keys.is_empty());
        let single: RunRequest = serde_json::from_str(
            r#"{"revision":1,"gateway":{"base_url":"http://127.0.0.1:8531","api_key":"test"}}"#,
        )
        .unwrap();
        assert!(single.gateway.is_some() && single.gateway_keys.is_empty());
    }

    #[test]
    fn quota_checks_respect_remaining_capacity() {
        assert!(!asset_quota_exceeded(0, 10, 10));
        assert!(asset_quota_exceeded(9, 2, 10));
        assert!(!asset_quota_exceeded(5, 5, 10));
        assert!(asset_quota_exceeded(u64::MAX, 1, 10));
    }

    #[test]
    fn parses_byte_ranges() {
        assert_eq!(parse_range_header("bytes=0-3", 10), Some(Ok((0, 3))));
        assert_eq!(parse_range_header("bytes=5-", 10), Some(Ok((5, 9))));
        assert_eq!(parse_range_header("bytes=-3", 10), Some(Ok((7, 9))));
        assert_eq!(parse_range_header("bytes=8-99", 10), Some(Ok((8, 9))));
        assert_eq!(parse_range_header("bytes=10-12", 10), Some(Err(())));
        assert_eq!(parse_range_header("bytes=5-2", 10), Some(Err(())));
        assert_eq!(parse_range_header("items=0-3", 10), None);
        assert_eq!(parse_range_header("bytes=0-3", 0), Some(Err(())));
    }
}
