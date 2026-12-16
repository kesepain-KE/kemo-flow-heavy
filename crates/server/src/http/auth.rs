//! 同一工作台的两个独立入口条件。浏览器只持有随机会话 ID，阶段和有效期由宿主管理。
use super::*;
use axum::{
    extract::{ConnectInfo, Request},
    middleware::{self, Next},
};
use kemo_runtime::config::WebAuthConfig;
use sha2::{Digest, Sha256};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;
use subtle::ConstantTimeEq;

const MAX_SESSIONS: usize = 4096;
const MAX_CLIENTS: usize = 4096;
const WINDOW: Duration = Duration::from_secs(300);
const MAX_FAILURES: u8 = 5;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Step {
    Token,
    User,
    Ready,
}

struct Session {
    step: Step,
    expires: Instant,
}

#[derive(Default)]
struct Sessions {
    active: HashMap<String, Session>,
    failures: HashMap<(IpAddr, bool), (u8, Instant)>,
}

pub(super) struct WebAuth {
    config: WebAuthConfig,
    cookie: String,
    sessions: Mutex<Sessions>,
}

fn matches_secret(expected: &str, actual: &str) -> bool {
    let digest = |text: &str| Sha256::digest(text.as_bytes());
    bool::from(digest(expected).as_slice().ct_eq(digest(actual).as_slice()))
}

impl WebAuth {
    pub(super) fn new(config: &AppConfig) -> Self {
        Self {
            config: config.auth.clone(),
            cookie: format!("kemo_flow_{}", config.server.port),
            sessions: Mutex::default(),
        }
    }

    pub(super) fn enabled(&self) -> bool {
        self.config.enabled()
    }

    fn first(&self) -> Step {
        if self.config.token_enabled {
            Step::Token
        } else if self.config.user_enabled {
            Step::User
        } else {
            Step::Ready
        }
    }

    fn id<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .filter_map(|v| v.trim().split_once('='))
            .find_map(|(key, value)| (key == self.cookie).then_some(value))
    }

    fn current(&self, headers: &HeaderMap) -> Result<(Step, Option<u64>), ApiError> {
        if let Some(id) = self.id(headers) {
            let sessions = self.sessions.lock().map_err(|_| internal_lock_error())?;
            if let Some(s) = sessions.active.get(id) {
                if let Some(left) = s.expires.checked_duration_since(Instant::now()) {
                    return Ok((s.step, Some(left.as_millis() as u64)));
                }
            }
        }
        Ok((self.first(), None))
    }

    fn status(&self, step: Step, expires_ms: Option<u64>) -> Json<Value> {
        Json(json!({
            "stage": match step { Step::Token => "token", Step::User => "user", Step::Ready => "ready" },
            "token_enabled":self.config.token_enabled, "user_enabled":self.config.user_enabled,
            "username": (step == Step::Ready && self.config.user_enabled).then_some(&self.config.username),
            "expires_ms":expires_ms,
        }))
    }

    fn cookie_response(&self, step: Step, id: &str, ttl: Duration) -> Response {
        let mut response = self
            .status(step, (!id.is_empty()).then_some(ttl.as_millis() as u64))
            .into_response();
        let secure = if self.config.cookie_secure {
            "; Secure"
        } else {
            ""
        };
        let cookie = format!(
            "{}={id}; Path=/api; Max-Age={}; HttpOnly; SameSite=Strict{secure}",
            self.cookie,
            ttl.as_secs()
        );
        response.headers_mut().insert(
            header::SET_COOKIE,
            cookie.parse().expect("固定格式的会话 Cookie"),
        );
        response
    }

    fn submit(
        &self,
        headers: &HeaderMap,
        peer: IpAddr,
        step: Step,
        body: &Value,
    ) -> Result<Response, ApiError> {
        let mut sessions = self.sessions.lock().map_err(|_| internal_lock_error())?;
        let now = Instant::now();
        sessions.active.retain(|_, session| session.expires > now);
        sessions.failures.retain(|_, (_, until)| *until > now);
        let id = self.id(headers);
        let current = id
            .and_then(|id| sessions.active.get(id))
            .map(|s| s.step)
            .unwrap_or_else(|| self.first());
        if current != step {
            return Err(ApiError::conflict(
                "auth_stage",
                "验证状态已变化，请按当前步骤继续",
            ));
        }
        let key = (peer, step == Step::Token);
        if sessions
            .failures
            .get(&key)
            .is_some_and(|(n, _)| *n >= MAX_FAILURES)
            || (!sessions.failures.contains_key(&key) && sessions.failures.len() >= MAX_CLIENTS)
        {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "auth_limited",
                "尝试次数过多，请稍后重试",
            ));
        }
        let field = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or_default();
        let valid = match step {
            Step::Token => self
                .config
                .token
                .as_ref()
                .is_some_and(|token| matches_secret(token, field("token"))),
            Step::User => {
                matches_secret(&self.config.username, field("username"))
                    & self
                        .config
                        .password
                        .as_ref()
                        .is_some_and(|pass| matches_secret(pass, field("password")))
            }
            Step::Ready => false,
        };
        if !valid {
            sessions.failures.entry(key).or_insert((0, now + WINDOW)).0 += 1;
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_credentials",
                if step == Step::Token {
                    "访问令牌不正确"
                } else {
                    "用户名或密码不正确"
                },
            ));
        }
        sessions.failures.remove(&key);
        // 消费第一步的临时票据并轮换 ID；并发的第二次提交不能复用同一票据。
        if let Some(id) = id {
            sessions.active.remove(id);
        }
        if sessions.active.len() >= MAX_SESSIONS {
            return Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "session_limit",
                "会话已满，请稍后重试",
            ));
        }
        let (next, ttl) = if step == Step::Token && self.config.user_enabled {
            (Step::User, WINDOW)
        } else {
            (
                Step::Ready,
                Duration::from_secs(self.config.session_minutes * 60),
            )
        };
        let id = uuid::Uuid::new_v4().simple().to_string();
        sessions.active.insert(
            id.clone(),
            Session {
                step: next,
                expires: now + ttl,
            },
        );
        Ok(self.cookie_response(next, &id, ttl))
    }
}

async fn status(State(state): State<SharedState>, headers: HeaderMap) -> ApiResult {
    let (step, left) = state.auth.current(&headers)?;
    Ok(state.auth.status(step, left))
}

async fn token(
    State(state): State<SharedState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    state.auth.submit(&headers, peer.ip(), Step::Token, &body)
}

async fn login(
    State(state): State<SharedState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    state.auth.submit(&headers, peer.ip(), Step::User, &body)
}

async fn logout(
    State(state): State<SharedState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let auth = &state.auth;
    if let Some(id) = auth.id(&headers) {
        auth.sessions
            .lock()
            .map_err(|_| internal_lock_error())?
            .active
            .remove(id);
    }
    Ok(auth.cookie_response(auth.first(), "", Duration::ZERO))
}

async fn guard(
    State(state): State<SharedState>,
    req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    if state.auth.enabled() && state.auth.current(req.headers())?.0 != Step::Ready {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "authentication_required",
            "请先完成工作台验证",
        ));
    }
    Ok(next.run(req).await)
}

// 不信任客户端传入的转发头。代理与 Vite 应保留外部 Host，浏览器只允许同源操作。
async fn same_origin(State(state): State<SharedState>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let foreign = headers.get(header::ORIGIN).is_some_and(|origin| {
        origin != format!("http://{host}").as_str() && origin != format!("https://{host}").as_str()
    });
    let local_host = host.parse::<axum::http::uri::Authority>().is_ok_and(|a| {
        let name = a.host().trim_matches(['[', ']']);
        name.eq_ignore_ascii_case("localhost")
            || name.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    });
    let nonlocal = !state.auth.enabled()
        && (!local_host
            || ["forwarded", "x-forwarded-for", "x-forwarded-host"]
                .iter()
                .any(|h| headers.contains_key(*h))
            || req
                .extensions()
                .get::<ConnectInfo<SocketAddr>>()
                .is_some_and(|peer| !peer.0.ip().is_loopback()));
    if foreign
        || nonlocal
        || headers
            .get("sec-fetch-site")
            .is_some_and(|v| v == "cross-site")
    {
        return ApiError::new(
            StatusCode::FORBIDDEN,
            "origin_forbidden",
            "请从同源工作台访问",
        )
        .into_response();
    }
    let mut response = next.run(req).await;
    // 已认证的资产也不能在注销后从缓存取回；免登录的本机 CAS 保留原有不可变缓存策略。
    if state.auth.enabled() || !response.headers().contains_key(header::CACHE_CONTROL) {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

pub(super) fn protect(api: Router, state: &SharedState) -> Router {
    api.layer(middleware::from_fn_with_state(state.clone(), guard))
        .layer(middleware::from_fn_with_state(state.clone(), same_origin))
}

pub(super) fn routes(state: &SharedState) -> Router {
    Router::new()
        .route("/api/auth/status", get(status))
        .route("/api/auth/token", post(token))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .layer(DefaultBodyLimit::max(16 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), same_origin))
        .with_state(state.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use kemo_runtime::config::{Overrides, WEB_PASSWORD, WEB_TOKEN};

    #[test]
    fn expired_tickets_and_sessions_return_to_first_step() {
        let dir = tempfile::tempdir().unwrap();
        let config = AppConfig::load_with_env(dir.path(), None, Overrides::default(), |key| {
            Some(
                match key {
                    "KEMO_WEB_TOKEN_ENABLED" | "KEMO_WEB_USER_ENABLED" => "true",
                    "KEMO_WEB_USERNAME" => "operator",
                    WEB_TOKEN => "test-access-token",
                    WEB_PASSWORD => "test-password",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap();
        config.validate_web().unwrap();
        let auth = WebAuth::new(&config);
        let peer = "127.0.0.1".parse().unwrap();
        let mut headers = HeaderMap::new();
        let use_cookie = |headers: &mut HeaderMap, response: Response| {
            let pair = response.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .split(';')
                .next()
                .unwrap();
            headers.insert(header::COOKIE, pair.parse().unwrap());
        };
        let expire = |headers: &HeaderMap| {
            let id = auth.id(headers).unwrap();
            auth.sessions
                .lock()
                .unwrap()
                .active
                .get_mut(id)
                .unwrap()
                .expires = Instant::now() - Duration::from_secs(1);
            assert!(matches!(
                auth.current(headers).unwrap(),
                (Step::Token, None)
            ));
        };
        let token = json!({"token":"test-access-token"});
        let login = json!({"username":"operator","password":"test-password"});
        let ticket = auth.submit(&headers, peer, Step::Token, &token).unwrap();
        use_cookie(&mut headers, ticket);
        expire(&headers);
        assert!(auth.submit(&headers, peer, Step::User, &login).is_err());
        let ticket = auth.submit(&headers, peer, Step::Token, &token).unwrap();
        use_cookie(&mut headers, ticket);
        let session = auth.submit(&headers, peer, Step::User, &login).unwrap();
        use_cookie(&mut headers, session);
        assert!(matches!(
            auth.current(&headers).unwrap(),
            (Step::Ready, Some(_))
        ));
        expire(&headers);
    }
}
