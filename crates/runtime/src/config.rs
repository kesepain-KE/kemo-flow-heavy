//! 启动期快照。先按字段选来源，后做类型与语义校验，不把 TOML 原文带入错误。
use crate::gateway_policy::{self as gw, GatewayPolicyConfig};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
};
use toml::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigSource {
    Default,
    Environment,
    File,
    CommandLine,
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct ConfigError(pub String);

#[derive(Default)]
pub struct Overrides {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub data_dir: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ServerConfig {
    pub host: IpAddr,
    pub port: u16,
    pub data_dir: PathBuf,
    pub static_dir: PathBuf,
}
impl ServerConfig {
    pub fn address(&self) -> SocketAddr {
        SocketAddr::new(self.host, self.port)
    }
}

pub const WEB_TOKEN: &str = "KEMO_WEB_ACCESS_TOKEN";
pub const WEB_PASSWORD: &str = "KEMO_WEB_PASSWORD";

#[derive(Clone, Serialize)]
pub struct WebAuthConfig {
    pub token_enabled: bool,
    pub user_enabled: bool,
    pub username: String,
    pub session_minutes: u64,
    pub cookie_secure: bool,
    #[serde(skip)]
    pub token: Option<String>,
    #[serde(skip)]
    pub password: Option<String>,
}

impl WebAuthConfig {
    pub fn enabled(&self) -> bool {
        self.token_enabled || self.user_enabled
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct GatewayConfig {
    pub only: bool,
    pub base_url: String,
    pub package_sha256: String,
    pub api_key_env: String,
    pub allow_insecure_http: bool,
    pub catalog_ttl_seconds: u64,
    pub request_timeout_seconds: u64,
    pub exec_timeout_seconds: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct RuntimeConfig {
    pub auto_resume: bool,
    pub extension_paths: Vec<PathBuf>,
    pub node_bin: PathBuf,
    pub python_bin: PathBuf,
    pub max_parallel: usize,
    pub max_concurrent_runs: usize,
    pub asset_quota_bytes: u64,
    pub resident_idle_seconds: u64,
    pub executor_timeout_seconds: u64,
    pub executor_max_line_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct DesktopConfig {
    pub data_dir: PathBuf,
}

#[derive(Clone, Serialize)]
pub struct AppConfig {
    pub repo_root: PathBuf,
    pub config_file: PathBuf,
    pub server: ServerConfig,
    pub auth: WebAuthConfig,
    pub gateway: GatewayConfig,
    pub runtime: RuntimeConfig,
    pub desktop: DesktopConfig,
    pub sources: BTreeMap<String, ConfigSource>,
    #[serde(skip)]
    api_key: Option<String>,
}
impl std::fmt::Debug for AppConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppConfig")
            .field("config_file", &self.config_file)
            .field("sources", &self.sources)
            .finish_non_exhaustive()
    }
}

struct Loader<'a> {
    file: &'a Path,
    fields: BTreeMap<String, Value>,
    env: &'a dyn Fn(&str) -> Option<String>,
    public_vars: Vec<&'static str>,
    sources: BTreeMap<String, ConfigSource>,
}

fn invalid(path: &Path, key: &str, source: ConfigSource, reason: &str) -> ConfigError {
    ConfigError(format!("{}: {key} ({source:?})：{reason}", path.display()))
}

impl Loader<'_> {
    fn err(&self, key: &str, reason: &str) -> ConfigError {
        invalid(self.file, key, self.sources[key], reason)
    }

    fn pick(&mut self, key: &str, env: &'static str, cli: Option<Value>, default: Value) -> Value {
        self.public_vars.push(env);
        let configured = self.fields.remove(key);
        let (source, value) = if let Some(v) = cli {
            (ConfigSource::CommandLine, v)
        } else if let Some(v) = configured {
            (ConfigSource::File, v)
        } else if let Some(v) = (self.env)(env) {
            (
                ConfigSource::Environment,
                Value::String(v.trim().to_owned()),
            )
        } else {
            (ConfigSource::Default, default)
        };
        self.sources.insert(key.to_owned(), source);
        value
    }
    fn string(
        &mut self,
        key: &str,
        env: &'static str,
        cli: Option<String>,
        default: &str,
    ) -> Result<String, ConfigError> {
        let raw = self.pick(
            key,
            env,
            cli.map(Value::String),
            Value::String(default.into()),
        );
        match raw {
            Value::String(v) if !v.contains('\0') => Ok(v.trim().into()),
            _ => Err(self.err(key, "需要字符串")),
        }
    }
    fn flag(&mut self, key: &str, env: &'static str, default: bool) -> Result<bool, ConfigError> {
        let value = self.pick(key, env, None, Value::Boolean(default));
        match value {
            Value::Boolean(v) => Some(v),
            Value::String(v) if self.sources[key] == ConfigSource::Environment => {
                gw::parse_bool(&v)
            }
            _ => None,
        }
        .ok_or_else(|| self.err(key, "需要 true 或 false"))
    }
    fn number(
        &mut self,
        key: &str,
        env: &'static str,
        default: u64,
        range: std::ops::RangeInclusive<u64>,
    ) -> Result<u64, ConfigError> {
        let value = self.pick(key, env, None, Value::Integer(default as i64));
        self.integer(key, value, range)
    }
    fn integer(
        &self,
        key: &str,
        value: Value,
        range: std::ops::RangeInclusive<u64>,
    ) -> Result<u64, ConfigError> {
        match value {
            Value::Integer(n) => u64::try_from(n).ok(),
            Value::String(s) if self.sources[key] == ConfigSource::Environment => s.parse().ok(),
            _ => None,
        }
        .filter(|v| range.contains(v))
        .ok_or_else(|| self.err(key, &format!("需要 {range:?} 内的整数")))
    }
    fn path(
        &mut self,
        key: &str,
        env: &'static str,
        root: &Path,
        default: &str,
        cli: Option<PathBuf>,
    ) -> Result<PathBuf, ConfigError> {
        let value = self.string(
            key,
            env,
            cli.map(|p| p.to_string_lossy().into_owned()),
            default,
        )?;
        if value.is_empty() {
            return Err(self.err(key, "路径不能为空"));
        }
        let p = Path::new(&value);
        if key.ends_with("_bin") && p.components().count() == 1 && !value.contains(['/', '\\']) {
            Ok(p.to_owned())
        } else {
            Ok(root.join(p))
        }
    }
}

impl GatewayConfig {
    pub(crate) fn from_env_lookup(
        env: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Self, ConfigError> {
        Self::read(&mut Loader {
            file: Path::new("environment"),
            public_vars: Vec::new(),
            fields: BTreeMap::new(),
            env,
            sources: BTreeMap::new(),
        })
    }
    fn read(l: &mut Loader<'_>) -> Result<Self, ConfigError> {
        let mut gateway = GatewayConfig {
            only: l.flag("gateway.only", "KEMO_GATEWAY_ONLY", true)?,
            base_url: l.string(
                "gateway.base_url",
                "KEMO_GATEWAY_BASE_URL",
                None,
                gw::DEFAULT_BASE_URL,
            )?,
            package_sha256: l
                .string(
                    "gateway.package_sha256",
                    "KEMO_GATEWAY_PACKAGE_SHA256",
                    None,
                    "",
                )?
                .to_ascii_lowercase(),
            api_key_env: l.string(
                "gateway.api_key_env",
                "KEMO_GATEWAY_API_KEY_ENV",
                None,
                "KEMO_GATEWAY_API_KEY",
            )?,
            allow_insecure_http: l.flag(
                "gateway.allow_insecure_http",
                "KEMO_GATEWAY_ALLOW_INSECURE_HTTP",
                false,
            )?,
            catalog_ttl_seconds: l.number(
                "gateway.catalog_ttl_seconds",
                "KEMO_GATEWAY_CATALOG_TTL_SECS",
                gw::DEFAULT_CATALOG_TTL_SECS,
                gw::MIN_CATALOG_TTL_SECS..=gw::MAX_CATALOG_TTL_SECS,
            )?,
            request_timeout_seconds: l.number(
                "gateway.request_timeout_seconds",
                "KEMO_GATEWAY_TIMEOUT_SECS",
                gw::DEFAULT_REQUEST_TIMEOUT_SECS,
                gw::MIN_REQUEST_TIMEOUT_SECS..=gw::MAX_REQUEST_TIMEOUT_SECS,
            )?,
            exec_timeout_seconds: l.number(
                "gateway.exec_timeout_seconds",
                "KEMO_GATEWAY_EXEC_TIMEOUT_SECS",
                gw::DEFAULT_EXEC_TIMEOUT_SECS,
                gw::MIN_EXEC_TIMEOUT_SECS..=gw::MAX_EXEC_TIMEOUT_SECS,
            )?,
        };
        if gateway
            .api_key_env
            .to_ascii_uppercase()
            .starts_with("VITE_")
        {
            return Err(l.err("gateway.api_key_env", "禁止使用会暴露给前端的 VITE_ 变量"));
        }
        if gateway.api_key_env.is_empty()
            || !gateway
                .api_key_env
                .bytes()
                .enumerate()
                .all(|(i, b)| b == b'_' || b.is_ascii_alphabetic() || (i > 0 && b.is_ascii_digit()))
        {
            return Err(l.err("gateway.api_key_env", "必须是环境变量名，禁止填写密钥原文"));
        }

        gateway.base_url = gw::configured_origin(&gateway).map_err(|_| {
            l.err(
                "gateway.base_url",
                "网关地址无效，非回环独占网关默认要求 HTTPS",
            )
        })?;
        if !gateway.package_sha256.is_empty()
            && gw::normalize_sha256(&gateway.package_sha256).is_none()
        {
            return Err(l.err("gateway.package_sha256", "需要 64 位十六进制 SHA-256"));
        }
        Ok(gateway)
    }
}

fn path_exists(path: &Path) -> Result<bool, ConfigError> {
    path.try_exists()
        .map_err(|e| ConfigError(format!("无法检查 {}：{e}", path.display())))
}

fn check_legacy(old: &Path, new: &Path) -> Result<(), ConfigError> {
    if path_exists(old)? {
        return Err(ConfigError(format!(
            "检测到旧版桌面文件 {}。请先关闭所有实例，备份并完整复制其所在目录到 {}，不要只复制数据库或覆盖已有文件。旧文件未改动。详见 KEMO-DESKTOP.md。",
            old.display(), new.parent().expect("桌面文件有父目录").display()
        )));
    }
    Ok(())
}

impl AppConfig {
    pub fn load(
        root: &Path,
        file: Option<&Path>,
        overrides: Overrides,
    ) -> Result<Self, ConfigError> {
        Self::load_with_env(root, file, overrides, |key| std::env::var(key).ok())
    }

    /// 嵌入宿主和测试可注入独立的环境快照，无需改动进程环境。
    pub fn load_with_env(
        root: &Path,
        file: Option<&Path>,
        overrides: Overrides,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, ConfigError> {
        Self::load_with(root, file, overrides, None, env)
    }
    pub fn load_desktop(root: &Path, development: bool) -> Result<Self, ConfigError> {
        Self::load_with(root, None, Overrides::default(), Some(development), |key| {
            std::env::var(key).ok()
        })
    }
    /// 绑定既有桌面实例。配置文件必须存在，不能降级为首次设置。
    pub fn load_desktop_from(root: &Path, file: &Path) -> Result<Self, ConfigError> {
        Self::load_with(root, Some(file), Overrides::default(), Some(false), |key| {
            std::env::var(key).ok()
        })
    }

    fn load_with(
        root: &Path,
        file: Option<&Path>,
        overrides: Overrides,
        desktop: Option<bool>,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, ConfigError> {
        let root = std::path::absolute(root).map_err(|e| ConfigError(e.to_string()))?;
        let local = env("LOCALAPPDATA")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        if desktop == Some(false) && local.is_none() && cfg!(windows) {
            return Err(ConfigError(
                "安装版需要 LOCALAPPDATA 来定位用户配置和数据".into(),
            ));
        }
        let local = local.unwrap_or_else(std::env::temp_dir);
        let user = local.join("KEMO-FLOW-HEAVY-App");
        let legacy = local.join("KEMO-FLOW-HEAVY");
        let path = match (desktop, file) {
            (Some(_), Some(path)) => root.join(path),
            (Some(dev), None) => {
                let dir = env("KEMO_DESKTOP_CONFIG_DIR")
                    .filter(|d| !d.trim().is_empty())
                    .map(|d| root.join(d))
                    .unwrap_or_else(|| {
                        if dev {
                            root.join("config")
                        } else {
                            user.join("config")
                        }
                    });
                dir.join("kemo.toml")
            }
            (None, file) => root.join(file.unwrap_or_else(|| Path::new("config/kemo.toml"))),
        };
        let table = match std::fs::read_to_string(&path) {
            Ok(raw) => raw
                .trim_start_matches('﻿')
                .parse::<toml::Table>()
                .map_err(|e| {
                    let line = e
                        .span()
                        .map(|span| {
                            raw.as_bytes()[..span.start]
                                .iter()
                                .filter(|&&b| b == b'\n')
                                .count()
                                + 1
                        })
                        .unwrap_or(1);
                    ConfigError(format!("{}:{line}：TOML 语法错误", path.display()))
                })?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && file.is_none() => {
                if desktop == Some(false) && path == user.join("config/kemo.toml") {
                    check_legacy(&legacy.join("config/kemo.toml"), &path)?;
                }
                toml::Table::new()
            }
            Err(e) => {
                return Err(ConfigError(format!(
                    "{}：无法读取配置：{e}",
                    path.display()
                )))
            }
        };
        let mut fields = BTreeMap::new();
        for (section, v) in table {
            if !matches!(
                section.as_str(),
                "server" | "runtime" | "desktop" | "gateway" | "auth"
            ) {
                return Err(invalid(&path, &section, ConfigSource::File, "未知配置节"));
            }
            for (name, value) in v
                .as_table()
                .ok_or_else(|| invalid(&path, &section, ConfigSource::File, "需要 TOML 表"))?
            {
                fields.insert(format!("{section}.{name}"), value.clone());
            }
        }
        let mut l = Loader {
            file: &path,
            fields,
            env: &env,
            public_vars: vec![
                "LOCALAPPDATA",
                "KEMO_DESKTOP_CONFIG_DIR",
                "KEMO_REPO_ROOT",
                "PATH",
            ],
            sources: BTreeMap::new(),
        };
        let host = l.string("server.host", "KEMO_HOST", overrides.host, "127.0.0.1")?;
        let host = if host.eq_ignore_ascii_case("localhost") {
            "127.0.0.1"
        } else {
            &host
        };
        let port = l.pick(
            "server.port",
            "KEMO_PORT",
            overrides.port.map(|n| Value::Integer(n.into())),
            Value::Integer(if desktop.is_some() { 17890 } else { 8790 }),
        );
        let server = ServerConfig {
            host: host
                .parse()
                .map_err(|_| l.err("server.host", "需要 IP 地址或 localhost"))?,
            port: l.integer("server.port", port, 1..=65535)? as u16,
            data_dir: l.path(
                "server.data_dir",
                "KEMO_DATA_DIR",
                &root,
                "data-kemo",
                overrides.data_dir,
            )?,
            static_dir: l.path(
                "server.static_dir",
                "KEMO_STATIC_DIR",
                &root,
                "apps/studio/dist",
                None,
            )?,
        };
        if desktop.is_some() && !server.host.is_loopback() {
            return Err(l.err("server.host", "桌面宿主只允许回环地址"));
        }
        let token_enabled = l.flag("auth.token_enabled", "KEMO_WEB_TOKEN_ENABLED", false)?;
        let user_enabled = l.flag("auth.user_enabled", "KEMO_WEB_USER_ENABLED", false)?;
        let auth = WebAuthConfig {
            token_enabled,
            user_enabled,
            username: l.string("auth.username", "KEMO_WEB_USERNAME", None, "")?,
            session_minutes: l.number(
                "auth.session_minutes",
                "KEMO_WEB_SESSION_MINUTES",
                120,
                1..=1440,
            )?,
            cookie_secure: l.flag("auth.cookie_secure", "KEMO_WEB_COOKIE_SECURE", false)?,
            token: env(WEB_TOKEN).filter(|_| token_enabled),
            password: env(WEB_PASSWORD).filter(|_| user_enabled),
        };
        let gateway = GatewayConfig::read(&mut l)?;
        if [WEB_TOKEN, WEB_PASSWORD]
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&gateway.api_key_env))
        {
            return Err(l.err("gateway.api_key_env", "网关密钥不能复用网页认证变量"));
        }
        let extension_paths = match l.pick(
            "runtime.extension_paths",
            "KEMO_EXTENSION_PATHS",
            None,
            Value::Array(vec![]),
        ) {
            Value::Array(items) => items
                .iter()
                .map(|v| {
                    v.as_str()
                        .filter(|p| !p.trim().is_empty() && !p.contains('\0'))
                        .map(|p| root.join(p))
                        .ok_or_else(|| l.err("runtime.extension_paths", "需要非空路径字符串数组"))
                })
                .collect::<Result<_, _>>()?,
            Value::String(v)
                if l.sources["runtime.extension_paths"] == ConfigSource::Environment =>
            {
                std::env::split_paths(&v)
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(|p| root.join(p))
                    .collect()
            }
            _ => return Err(l.err("runtime.extension_paths", "需要路径数组")),
        };
        let runtime = RuntimeConfig {
            auto_resume: l.flag("runtime.auto_resume", "KEMO_AUTO_RESUME", true)?,
            extension_paths,
            node_bin: l.path("runtime.node_bin", "KEMO_NODE_BIN", &root, "node", None)?,
            python_bin: l.path(
                "runtime.python_bin",
                "KEMO_PYTHON_BIN",
                &root,
                "python",
                None,
            )?,
            max_parallel: l.number("runtime.max_parallel", "KEMO_MAX_PARALLEL", 4, 1..=16)?
                as usize,
            max_concurrent_runs: l.number(
                "runtime.max_concurrent_runs",
                "KEMO_MAX_CONCURRENT_RUNS",
                4,
                1..=1024,
            )? as usize,
            asset_quota_bytes: l.number(
                "runtime.asset_quota_bytes",
                "KEMO_ASSET_QUOTA_BYTES",
                536870912,
                0..=u64::MAX,
            )?,
            resident_idle_seconds: l.number(
                "runtime.resident_idle_seconds",
                "KEMO_RESIDENT_IDLE_SECS",
                60,
                1..=u32::MAX as u64,
            )?,
            executor_timeout_seconds: l.number(
                "runtime.executor_timeout_seconds",
                "KEMO_EXECUTOR_TIMEOUT_SECS",
                300,
                1..=u32::MAX as u64,
            )?,
            executor_max_line_bytes: l.number(
                "runtime.executor_max_line_bytes",
                "KEMO_EXECUTOR_MAX_LINE_BYTES",
                4194304,
                1..=u32::MAX as u64,
            )?,
        };
        let dir = l.string("desktop.data_dir", "KEMO_DESKTOP_DATA_DIR", None, "")?;
        // 不能静默新建空库，让升级用户误以为原来的工作流已丢失。
        if desktop.is_some() && dir.is_empty() {
            let target = user.join("data/kemo.db");
            if !path_exists(&target)? {
                check_legacy(&legacy.join("data/kemo.db"), &target)?;
            }
        }
        let desktop = DesktopConfig {
            data_dir: if dir.is_empty() {
                user.join("data")
            } else {
                root.join(dir)
            },
        };
        // 兼容旧模板生成的私有配置；不再解析或访问目录索引。
        l.fields.remove("runtime.market_catalog");
        if let Some(key) = l.fields.keys().next() {
            return Err(invalid(
                &path,
                key,
                ConfigSource::File,
                "未知字段；不支持密钥原文",
            ));
        }
        // 同一变量不能既作为密钥又作为可输出的路径、地址等普通配置。
        if l.public_vars
            .iter()
            .any(|name| name.eq_ignore_ascii_case(&gateway.api_key_env))
        {
            return Err(l.err("gateway.api_key_env", "密钥环境变量不能与公开配置共用"));
        }
        let api_key = env(&gateway.api_key_env)
            .map(|k| k.trim().to_owned())
            .filter(|k| !k.is_empty());
        if api_key
            .as_ref()
            .is_some_and(|value| value.chars().any(char::is_control))
        {
            return Err(l.err("gateway.api_key_env", "密钥环境变量含控制字符"));
        }
        Ok(Self {
            repo_root: root,
            config_file: path.clone(),
            server,
            auth,
            gateway,
            runtime,
            desktop,
            sources: l.sources,
            api_key,
        })
    }

    pub fn policy(&self) -> Result<GatewayPolicyConfig, ConfigError> {
        GatewayPolicyConfig::from_config(&self.gateway).map_err(|e| {
            let key = "gateway.package_sha256";
            invalid(&self.config_file, key, self.sources[key], &e.to_string())
        })
    }
    pub fn validate_web(&self) -> Result<(), ConfigError> {
        let auth = &self.auth;
        let err =
            |key: &str, reason: &str| invalid(&self.config_file, key, self.sources[key], reason);
        if !self.server.host.is_loopback() && !auth.enabled() {
            return Err(err("server.host", "非回环监听必须启用 Token 或用户认证"));
        }
        let valid = |secret: &str, min| {
            (min..=1024).contains(&secret.chars().count())
                && !secret.chars().any(char::is_control)
                && !secret.trim().is_empty()
        };
        if auth.token_enabled
            && !auth
                .token
                .as_deref()
                .is_some_and(|s| valid(s, 16) && s == s.trim())
        {
            return Err(err(
                "auth.token_enabled",
                "请设置 KEMO_WEB_ACCESS_TOKEN（16–1024 字符，首尾无空白）",
            ));
        }
        if auth.user_enabled {
            if !valid(&auth.username, 1) || auth.username.chars().count() > 128 {
                return Err(err("auth.username", "用户认证需要 1–128 字符的用户名"));
            }
            if !auth.password.as_deref().is_some_and(|s| valid(s, 8)) {
                return Err(err(
                    "auth.user_enabled",
                    "请设置 KEMO_WEB_PASSWORD（8–1024 字符）",
                ));
            }
            if auth.token_enabled && auth.token == auth.password {
                return Err(err("auth.user_enabled", "Token 与密码不能相同"));
            }
        }
        Ok(())
    }

    pub fn validate_host(&self) -> Result<GatewayPolicyConfig, ConfigError> {
        let policy = self.policy()?;
        if self.gateway.only && self.api_key.is_none() {
            return Err(invalid(
                &self.config_file,
                "gateway.api_key_env",
                self.sources["gateway.api_key_env"],
                &format!("缺少密钥环境变量 {}", self.gateway.api_key_env),
            ));
        }
        Ok(policy)
    }
    /// 桌面端从系统凭据保护层取得密钥，只注入当前启动快照，不写进环境。
    pub fn with_desktop_key(mut self, key: String) -> Result<Self, ConfigError> {
        if key.trim().is_empty() || key.chars().any(char::is_control) {
            return Err(ConfigError("桌面网关凭据无效".into()));
        }
        self.api_key = Some(key);
        Ok(self)
    }

    pub fn gateway_key(&self) -> Option<&str> {
        self.api_key.as_deref()
    }
    pub fn startup_summary(&self) -> String {
        format!(
            "http://{} — gateway.only = {} (source: {})",
            self.server.address(),
            self.gateway.only,
            self.origin("gateway.only")
        )
    }

    pub fn origin(&self, field: &str) -> String {
        match self.sources[field] {
            ConfigSource::File => self.config_file.display().to_string(),
            source => format!("{source:?}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    fn fixture(root: &Path, text: &str) {
        fs::create_dir_all(root.join("config")).unwrap();
        fs::write(root.join("config/kemo.toml"), text).unwrap();
    }
    fn load(root: &Path) -> Result<AppConfig, ConfigError> {
        AppConfig::load_with_env(root, None, Overrides::default(), |_| None)
    }

    #[test]
    fn missing_config_never_loads_template_or_opens_data() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("config")).unwrap();
        fs::write(
            root.join("config/kemo.example.toml"),
            "[gateway]\nonly=false",
        )
        .unwrap();
        let cfg = load(root).unwrap();
        assert_eq!(cfg.server.address().to_string(), "127.0.0.1:8790");
        assert_eq!(cfg.server.data_dir, root.join("data-kemo"));
        assert!(!cfg.server.data_dir.exists());
        assert_eq!(cfg.runtime.asset_quota_bytes, 512 * 1024 * 1024);
        assert!(cfg.gateway.only);
        assert!(cfg.sources.values().all(|v| *v == ConfigSource::Default));
        assert!(cfg
            .validate_host()
            .unwrap_err()
            .to_string()
            .contains("gateway.package_sha256"));
        assert!(AppConfig::load_with_env(
            root,
            Some(Path::new("typo.toml")),
            Overrides::default(),
            |_| None
        )
        .is_err());
    }

    #[test]
    fn web_auth_is_explicit_private_and_fails_closed() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        assert!(load(root).unwrap().validate_web().is_ok());
        fixture(root, "[server]\nhost='0.0.0.0'");
        assert!(load(root).unwrap().validate_web().is_err());
        fixture(
            root,
            "[auth]\ntoken_enabled=true\nuser_enabled=true\nusername='本机用户'",
        );
        assert!(load(root).unwrap().validate_web().is_err());
        let cfg = AppConfig::load_with_env(root, None, Overrides::default(), |k| match k {
            WEB_TOKEN => Some("private-sentinel-token".into()),
            WEB_PASSWORD => Some("private-sentinel-password".into()),
            "KEMO_WEB_TOKEN_ENABLED" => Some("false".into()),
            _ => None,
        })
        .unwrap();
        assert!(cfg.auth.token_enabled && cfg.validate_web().is_ok());
        assert!(!format!("{cfg:?} {}", serde_json::to_string(&cfg).unwrap()).contains("sentinel"));
        fixture(root, "[gateway]\napi_key_env='KEMO_WEB_PASSWORD'");
        assert!(load(root).is_err());
        fixture(root, "[auth]\nuser_enabled=true");
        assert!(load(root).unwrap().validate_web().is_err());
        fixture(root, "[auth]\ntoken='private-sentinel'");
        assert!(!load(root).unwrap_err().to_string().contains("sentinel"));
    }

    #[test]
    fn legacy_package_index_is_ignored_without_relaxing_unknown_fields() {
        let dir = tempfile::tempdir().unwrap();
        fixture(dir.path(), "[runtime]\nmarket_catalog='no-such-index.json'");
        let config = load(dir.path()).unwrap();
        assert!(!config.sources.contains_key("runtime.market_catalog"));
        fixture(
            dir.path(),
            "[runtime]\nmarket_catalog='ignored'\nunknown=true",
        );
        assert!(load(dir.path()).is_err());
    }

    #[test]
    fn shipped_example_parses_but_needs_a_trusted_digest() {
        let dir = tempdir().unwrap();
        fixture(
            dir.path(),
            include_str!("../../../config/kemo.example.toml"),
        );
        let cfg = load(dir.path()).unwrap();
        assert!(cfg.sources.values().all(|v| *v == ConfigSource::File));
        assert!(cfg.gateway.only);
        assert!(cfg.policy().is_err());
    }

    #[test]
    fn precedence_is_per_field_and_only_winners_are_parsed() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fixture(
            root,
            r#"
            [server]
            port = "ignored"
            data_dir = "storage"
            [gateway]
            only = false
            [runtime]
            extension_paths = ["extra", "other"]
            node_bin = "tools/node"
        "#,
        );
        let cfg = AppConfig::load_with_env(
            root,
            None,
            Overrides {
                port: Some(8790),
                ..Default::default()
            },
            |k| match k {
                "KEMO_PORT" | "KEMO_GATEWAY_ONLY" => Some("illegal".into()),
                "KEMO_DATA_DIR" => Some("ignored".into()),
                "KEMO_MAX_PARALLEL" => Some("7".into()),
                "KEMO_GATEWAY_BASE_URL" => Some("HTTPS://Example.org:443/".into()),
                _ => None,
            },
        )
        .unwrap();
        assert_eq!(cfg.server.port, 8790);
        assert_eq!(cfg.sources["server.port"], ConfigSource::CommandLine);
        assert_eq!(cfg.sources["server.host"], ConfigSource::Default);
        assert_eq!(cfg.sources["gateway.only"], ConfigSource::File);
        assert_eq!(
            cfg.sources["runtime.max_parallel"],
            ConfigSource::Environment
        );
        assert_eq!(cfg.runtime.max_parallel, 7);
        assert_eq!(cfg.server.data_dir, root.join("storage"));
        assert_eq!(cfg.runtime.node_bin, root.join("tools/node"));
        assert_eq!(cfg.runtime.python_bin, Path::new("python"));
        let paths = crate::RuntimePaths::from_config(root, &cfg);
        assert_eq!(
            paths.dev_extension_paths,
            [root.join("extra"), root.join("other")]
        );
        let policy = cfg.validate_host().unwrap();
        assert!(!policy.enabled);
        assert_eq!(policy.canonical_origin, "https://example.org");
    }

    #[test]
    fn legacy_env_paths_and_timeouts_use_same_policy() {
        let dir = tempdir().unwrap();
        let cfg = AppConfig::load_with_env(dir.path(), None, Overrides::default(), |k| {
            Some(match k {
                "KEMO_GATEWAY_ONLY" => "off".into(),
                "KEMO_GATEWAY_CATALOG_TTL_SECS" => "45".into(),
                "KEMO_GATEWAY_TIMEOUT_SECS" => "12".into(),
                "KEMO_GATEWAY_EXEC_TIMEOUT_SECS" => "93".into(),
                "KEMO_EXTENSION_PATHS" => std::env::join_paths(["a", "b"])
                    .unwrap()
                    .into_string()
                    .unwrap(),
                _ => return None,
            })
        })
        .unwrap();
        assert_eq!(
            cfg.runtime.extension_paths,
            [dir.path().join("a"), dir.path().join("b")]
        );
        let policy = cfg.validate_host().unwrap();
        assert_eq!(policy.catalog_ttl.as_secs(), 45);
        assert_eq!(policy.request_timeout.as_secs(), 12);
        assert_eq!(policy.exec_timeout.as_secs(), 93);
    }

    #[test]
    fn invalid_winners_report_field_path_and_source_without_input() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let err = AppConfig::load_with_env(root, None, Overrides::default(), |key| {
            (key == "KEMO_PORT").then(|| "bad".into())
        })
        .unwrap_err()
        .to_string();
        assert!(err.contains("server.port") && err.contains("Environment"));
        for (input, field) in [
            ("[runtime]\nmax_paralel=4", "runtime.max_paralel"),
            ("[typo]", "typo"),
            (
                "[gateway]\napi_key_env='KEMO_NODE_BIN'",
                "gateway.api_key_env",
            ),
            ("[gateway]\napi_key_env='VITE_KEY'", "gateway.api_key_env"),
            ("[server]\nport=0", "server.port"),
            ("[server]\nport=65536", "server.port"),
            (
                "[runtime]\nasset_quota_bytes=-1",
                "runtime.asset_quota_bytes",
            ),
            ("[runtime]\nmax_parallel=17", "runtime.max_parallel"),
            (
                "[runtime]\nmax_concurrent_runs=1025",
                "runtime.max_concurrent_runs",
            ),
            ("[runtime]\nextension_paths=[42]", "runtime.extension_paths"),
            (
                "[gateway]\nrequest_timeout_seconds=61",
                "gateway.request_timeout_seconds",
            ),
            (
                "[gateway]\npackage_sha256='secret-value'",
                "gateway.package_sha256",
            ),
            (
                "[gateway]\nbase_url='https://secret-value@example.org'",
                "gateway.base_url",
            ),
            ("[gateway]\napi_key='secret-value'", "gateway.api_key"),
            (
                "[gateway]\napi_key_env='secret-value'",
                "gateway.api_key_env",
            ),
        ] {
            fixture(root, input);
            let err = load(root).unwrap_err().to_string();
            assert!(
                err.contains("kemo.toml")
                    && err.contains("File")
                    && err.contains(field)
                    && !err.contains("secret-value"),
                "{err}"
            );
        }
        fixture(root, "[gateway]\napi_key = 'secret-value");
        let err = load(root).unwrap_err().to_string();
        assert!(
            err.contains("kemo.toml:2") && err.contains("TOML") && !err.contains("secret-value"),
            "{err}"
        );
    }

    #[test]
    fn key_is_private_and_never_falls_back_to_another_name() {
        let dir = tempdir().unwrap();
        fixture(
            dir.path(),
            &format!(
                "[gateway]\npackage_sha256='{}'\napi_key_env='MY_KEY'",
                "a".repeat(64)
            ),
        );
        let cfg = AppConfig::load_with_env(dir.path(), None, Overrides::default(), |k| {
            (k == "MY_KEY").then(|| "private-sentinel".into())
        })
        .unwrap();
        assert_eq!(cfg.gateway_key(), Some("private-sentinel"));
        let policy = cfg.validate_host().unwrap();
        assert!(policy.enabled);
        let service = crate::gateway_catalog::GatewayCatalogService::new(
            std::sync::Arc::new(policy),
            Some("short".into()),
        );
        assert!(!format!("{service:?}").contains("short"));
        assert!(!format!("{cfg:?} {}", serde_json::to_string(&cfg).unwrap())
            .contains("private-sentinel"));
        let cfg = AppConfig::load_with_env(dir.path(), None, Overrides::default(), |k| {
            (k == "KEMO_GATEWAY_API_KEY").then(|| "wrong".into())
        })
        .unwrap();
        let err = cfg.validate_host().unwrap_err().to_string();
        assert!(err.contains("MY_KEY") && !err.contains("wrong"));
    }

    #[test]
    fn desktop_upgrade_never_opens_or_overwrites_the_legacy_store() {
        let dir = tempdir().unwrap();
        let local = dir.path();
        let old = local.join("KEMO-FLOW-HEAVY");
        let private = local.join("KEMO-FLOW-HEAVY-App");
        let load_desktop = |data: Option<&str>| {
            AppConfig::load_with(
                &old,
                None,
                Overrides::default(),
                Some(false),
                |key| match key {
                    "LOCALAPPDATA" => Some(local.display().to_string()),
                    "KEMO_DESKTOP_DATA_DIR" => data.map(str::to_owned),
                    _ => None,
                },
            )
        };
        fixture(&old, "[gateway]\nonly=false");
        fs::create_dir(old.join("data")).unwrap();
        fs::write(old.join("data/kemo.db"), b"existing").unwrap();
        let err = load_desktop(None).unwrap_err().to_string();
        assert!(err.contains("kemo.toml") && err.contains("KEMO-FLOW-HEAVY-App"));
        assert!(!private.exists());
        fixture(&private, "[gateway]\nonly=true");
        assert!(load_desktop(None)
            .unwrap_err()
            .to_string()
            .contains("kemo.db"));
        assert!(!private.join("data").exists());
        assert_eq!(
            load_desktop(Some("other")).unwrap().desktop.data_dir,
            old.join("other")
        );
        fs::create_dir(private.join("data")).unwrap();
        fs::write(private.join("data/kemo.db"), b"new").unwrap();
        let cfg = load_desktop(None).unwrap();
        assert!(cfg.gateway.only);
        assert_eq!(cfg.desktop.data_dir, private.join("data"));
        assert!(!cfg.desktop.data_dir.starts_with(&old));
        assert_eq!(fs::read(old.join("data/kemo.db")).unwrap(), b"existing");
        assert_eq!(fs::read(private.join("data/kemo.db")).unwrap(), b"new");
    }

    #[test]
    fn desktop_discovery_is_separate_and_loopback_only() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let local = root.join("user");
        let installed = local.join("KEMO-FLOW-HEAVY-App");
        let desktop = |dev, override_dir: Option<&str>| {
            AppConfig::load_with(root, None, Overrides::default(), Some(dev), |k| match k {
                "LOCALAPPDATA" => Some(local.display().to_string()),
                "KEMO_DESKTOP_CONFIG_DIR" => override_dir.map(str::to_owned),
                _ => None,
            })
        };
        fixture(root, "invalid =");
        let cfg = desktop(false, None).unwrap();
        assert_eq!(cfg.config_file, installed.join("config/kemo.toml"));
        assert_eq!(cfg.desktop.data_dir, installed.join("data"));
        assert_eq!(cfg.server.port, 17890);
        assert!(cfg.validate_host().is_err());
        assert!(desktop(true, None).is_err());
        fixture(
            &installed,
            "[server]\nport=18773\n[desktop]\ndata_dir='desk'\n[gateway]\nonly=false",
        );
        let cfg = desktop(false, None).unwrap();
        assert_eq!(cfg.server.port, 18773);
        assert_eq!(cfg.desktop.data_dir, root.join("desk"));
        assert!(cfg.validate_host().is_ok());
        fixture(root, "[server]\nhost='0.0.0.0'");
        assert!(desktop(false, Some("config"))
            .unwrap_err()
            .to_string()
            .contains("server.host"));
        assert!(desktop(true, None).is_err());
    }
}
