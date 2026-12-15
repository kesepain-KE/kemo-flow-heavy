//! KEMO Gateway 动态模型目录。
//!
//! 独占模式下，模型目录不再来自注册包声明，而是宿主直接向官方网关
//! （`GET {base_url}/model/models`）拉取。本服务负责：
//!
//! - 固定 origin、固定协议版本，只接受 Kemo Protocol 2.0 响应；
//! - TTL 缓存 + single-flight（同一时刻只有一个刷新请求）；
//! - 失败短缓存（2s），避免网关抖动时把宿主打进重试风暴；
//! - 禁止重定向与代理，响应体大小上限；
//! - 指标（请求数、缓存命中、失败数、延迟）。
//!
//! 它不持有模型密钥：密钥由宿主在构造时注入，且 Debug 实现脱敏。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::gateway_policy::{
    parse_catalog_response, GatewayCatalogModel, GatewayPolicyConfig, GatewayPolicyError,
    GATEWAY_PROTOCOL, GATEWAY_WIRE_VERSION,
};

/// 目录失败短缓存时间。
pub const FAILURE_CACHE_TTL: Duration = Duration::from_secs(2);
/// 响应体大小上限（2 MiB）。
pub const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;

/// 目录视图（供 `/api/models` 与执行门使用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayCatalogView {
    pub protocol: String,
    pub protocol_version: String,
    pub source: String,
    pub reachable: bool,
    pub models: Vec<GatewayCatalogModel>,
    /// 是否来自缓存（未在本次调用中访问网关）。
    pub cache_hit: bool,
    /// 缓存剩余有效期（秒）；0 表示已过期但作为失败回退展示。
    pub expires_in_secs: u64,
    pub fetched_at_ms: u64,
}

impl GatewayCatalogView {
    pub fn contains(&self, model_id: &str) -> bool {
        self.models.iter().any(|model| model.id == model_id)
    }

    pub fn snapshot_json(&self) -> Value {
        serde_json::json!({
            "protocol": self.protocol,
            "protocol_version": self.protocol_version,
            "source": self.source,
            "reachable": self.reachable,
            "count": self.models.len(),
            "models": self.models,
            "cache_hit": self.cache_hit,
            "expires_in_secs": self.expires_in_secs,
            "fetched_at_ms": self.fetched_at_ms,
        })
    }
}

/// 目录指标（只读快照）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GatewayCatalogMetrics {
    pub requests: u64,
    pub cache_hits: u64,
    pub failures: u64,
    pub last_latency_ms: u64,
}

impl GatewayCatalogMetrics {
    pub fn snapshot_json(&self) -> Value {
        serde_json::json!({
            "requests": self.requests,
            "cache_hits": self.cache_hits,
            "failures": self.failures,
            "last_latency_ms": self.last_latency_ms,
        })
    }
}

#[derive(Default)]
struct Metrics {
    requests: AtomicU64,
    cache_hits: AtomicU64,
    failures: AtomicU64,
    last_latency_ms: AtomicU64,
}

struct CacheEntry {
    view: GatewayCatalogView,
    expires_at: Instant,
}

struct FailureEntry {
    error: GatewayPolicyError,
    until: Instant,
}

/// 动态目录服务。构造一次、跨请求共享。
pub struct GatewayCatalogService {
    policy: Arc<GatewayPolicyConfig>,
    api_key: Option<String>,
    client: reqwest::Client,
    cache: tokio::sync::RwLock<Option<CacheEntry>>,
    failure: tokio::sync::RwLock<Option<FailureEntry>>,
    refresh: tokio::sync::Mutex<()>,
    metrics: Metrics,
}

impl std::fmt::Debug for GatewayCatalogService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayCatalogService")
            .field("policy", &self.policy)
            .field(
                "api_key",
                &self
                    .api_key
                    .as_deref()
                    .map(crate::gateway_policy::mask_secret),
            )
            .finish_non_exhaustive()
    }
}

impl GatewayCatalogService {
    pub fn new(policy: Arc<GatewayPolicyConfig>, api_key: Option<String>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(policy.request_timeout)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .user_agent(format!(
                "kemo-flow-heavy/{} (gateway-catalog)",
                crate::FRAMEWORK_VERSION
            ))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            policy,
            api_key: api_key.filter(|key| !key.trim().is_empty()),
            client,
            cache: tokio::sync::RwLock::new(None),
            failure: tokio::sync::RwLock::new(None),
            refresh: tokio::sync::Mutex::new(()),
            metrics: Metrics::default(),
        }
    }

    pub fn policy(&self) -> &GatewayPolicyConfig {
        &self.policy
    }

    pub fn has_api_key(&self) -> bool {
        self.api_key.is_some()
    }

    pub fn metrics(&self) -> GatewayCatalogMetrics {
        GatewayCatalogMetrics {
            requests: self.metrics.requests.load(Ordering::Relaxed),
            cache_hits: self.metrics.cache_hits.load(Ordering::Relaxed),
            failures: self.metrics.failures.load(Ordering::Relaxed),
            last_latency_ms: self.metrics.last_latency_ms.load(Ordering::Relaxed),
        }
    }

    /// 校验模型是否存在于官方目录（供工作流运行前的执行门使用）。
    pub async fn contains(&self, model_id: &str) -> Result<bool, GatewayPolicyError> {
        let catalog = self.catalog().await?;
        Ok(catalog.contains(model_id))
    }

    /// 读取目录（优先缓存；缓存过期时 single-flight 刷新）。
    pub async fn catalog(&self) -> Result<GatewayCatalogView, GatewayPolicyError> {
        if !self.policy.enabled {
            return Err(GatewayPolicyError::NotConfigured(
                "KEMO_GATEWAY_ONLY=false（显式本地开发模式），模型目录只由官方网关提供".to_string(),
            ));
        }
        if self.api_key.is_none() {
            return Err(GatewayPolicyError::NotConfigured(
                "缺少 KEMO_GATEWAY_API_KEY（独占模式下模型目录与调用必须由宿主注入密钥）"
                    .to_string(),
            ));
        }
        if let Some(cached) = self.cached_view().await {
            return Ok(cached);
        }
        if let Some(error) = self.recent_failure().await {
            return Err(error);
        }

        let _guard = self.refresh.lock().await;
        // double check：等锁期间可能已有刷新完成。
        if let Some(cached) = self.cached_view().await {
            return Ok(cached);
        }
        if let Some(error) = self.recent_failure().await {
            return Err(error);
        }

        let started = Instant::now();
        let result = self.fetch_official_catalog().await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        self.metrics
            .last_latency_ms
            .store(elapsed_ms, Ordering::Relaxed);
        self.metrics.requests.fetch_add(1, Ordering::Relaxed);

        match result {
            Ok(models) => {
                let now = Instant::now();
                let view = GatewayCatalogView {
                    protocol: GATEWAY_PROTOCOL.to_string(),
                    protocol_version: GATEWAY_WIRE_VERSION.to_string(),
                    source: crate::gateway_policy::GATEWAY_PACKAGE.to_string(),
                    reachable: true,
                    models,
                    cache_hit: false,
                    expires_in_secs: self.policy.catalog_ttl.as_secs(),
                    fetched_at_ms: unix_millis(),
                };
                *self.cache.write().await = Some(CacheEntry {
                    view: view.clone(),
                    expires_at: now + self.policy.catalog_ttl,
                });
                *self.failure.write().await = None;
                Ok(view)
            }
            Err(error) => {
                self.metrics.failures.fetch_add(1, Ordering::Relaxed);
                *self.failure.write().await = Some(FailureEntry {
                    error: error.clone(),
                    until: Instant::now() + FAILURE_CACHE_TTL,
                });
                Err(error)
            }
        }
    }

    /// 强制刷新（下次 `catalog()` 必然访问网关）。
    pub async fn refresh(&self) -> Result<GatewayCatalogView, GatewayPolicyError> {
        let _guard = self.refresh.lock().await;
        *self.cache.write().await = None;
        *self.failure.write().await = None;
        drop(_guard);
        self.catalog().await
    }

    async fn cached_view(&self) -> Option<GatewayCatalogView> {
        let guard = self.cache.read().await;
        let entry = guard.as_ref()?;
        if entry.expires_at > Instant::now() {
            self.metrics.cache_hits.fetch_add(1, Ordering::Relaxed);
            let remaining = entry.expires_at.saturating_duration_since(Instant::now());
            let mut view = entry.view.clone();
            view.cache_hit = true;
            view.expires_in_secs = remaining.as_secs();
            Some(view)
        } else {
            None
        }
    }

    async fn recent_failure(&self) -> Option<GatewayPolicyError> {
        let guard = self.failure.read().await;
        let entry = guard.as_ref()?;
        if entry.until > Instant::now() {
            Some(entry.error.clone())
        } else {
            None
        }
    }

    async fn fetch_official_catalog(&self) -> Result<Vec<GatewayCatalogModel>, GatewayPolicyError> {
        let api_key = self.api_key.as_deref().ok_or_else(|| {
            GatewayPolicyError::NotConfigured("缺少 KEMO_GATEWAY_API_KEY".to_string())
        })?;
        let url = format!("{}/model/models", self.policy.base_url);
        let response = self
            .client
            .get(&url)
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {api_key}"),
            )
            .header("X-Kemo-Protocol-Version", GATEWAY_WIRE_VERSION)
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(map_transport_error)?;

        let status = response.status();
        if status.is_redirection() {
            return Err(GatewayPolicyError::CatalogProtocolError(format!(
                "网关目录返回重定向 HTTP {}；策略禁止跟随重定向",
                status.as_u16()
            )));
        }
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(GatewayPolicyError::CatalogAuthFailed(format!(
                "网关拒绝了宿主密钥（HTTP {}）",
                status.as_u16()
            )));
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(GatewayPolicyError::CatalogUnavailable(
                "网关限流（HTTP 429）".to_string(),
            ));
        }
        if status.is_server_error() {
            return Err(GatewayPolicyError::CatalogUnavailable(format!(
                "网关服务不可用（HTTP {}）",
                status.as_u16()
            )));
        }
        if !status.is_success() {
            return Err(GatewayPolicyError::CatalogProtocolError(format!(
                "网关目录返回非预期 HTTP {}",
                status.as_u16()
            )));
        }

        if let Some(length) = response.content_length() {
            if length as usize > MAX_CATALOG_BYTES {
                return Err(GatewayPolicyError::CatalogProtocolError(format!(
                    "网关目录响应超过 {MAX_CATALOG_BYTES} 字节上限"
                )));
            }
        }
        let bytes = response.bytes().await.map_err(map_transport_error)?;
        if bytes.len() > MAX_CATALOG_BYTES {
            return Err(GatewayPolicyError::CatalogProtocolError(format!(
                "网关目录响应超过 {MAX_CATALOG_BYTES} 字节上限"
            )));
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|error| {
            GatewayPolicyError::CatalogProtocolError(format!("网关目录不是合法 JSON：{error}"))
        })?;
        parse_catalog_response(&value)
    }
}

fn map_transport_error(error: reqwest::Error) -> GatewayPolicyError {
    if error.is_timeout() {
        GatewayPolicyError::CatalogUnavailable("请求网关超时".to_string())
    } else if error.is_connect() {
        GatewayPolicyError::CatalogUnavailable(format!("无法连接网关：{error}"))
    } else if error.is_redirect() {
        GatewayPolicyError::CatalogProtocolError(
            "网关返回重定向；策略禁止跟随重定向".to_string(),
        )
    } else {
        GatewayPolicyError::CatalogUnavailable(format!("请求网关失败：{error}"))
    }
}

fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
