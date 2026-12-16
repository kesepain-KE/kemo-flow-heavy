//! 首次配置只通过内嵌本地页完成，不开临时 HTTP 端口，也不接受远程工作台调用。
use kemo_runtime::{
    config::ConfigSource,
    gateway_catalog::GatewayCatalogService,
    gateway_policy::{compute_package_digest, GatewayPolicyConfig},
    AppConfig,
};
use serde::Serialize;
use std::{fs, io::Write, path::Path, sync::Arc};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tempfile::NamedTempFile;

const KEY_PREFIX: &str = "KEMO_DESKTOP_KEY_";

pub fn needed(config: &AppConfig) -> bool {
    !cfg!(debug_assertions)
        && !config.config_file.exists()
        && config.gateway.only
        && config.validate_host().is_err()
}

fn trusted_digest(config: &AppConfig) -> Result<String, String> {
    let pin = option_env!("KEMO_BUNDLED_GATEWAY_SHA256")
        .ok_or("缺少发行版网关摘要，请使用官方构建脚本重新打包。")?;
    let actual = compute_package_digest(&config.repo_root.join("extensions/builtin/kemo-gateway"))
        .map_err(|e| e.to_string())?;
    if actual != pin {
        return Err("内置网关校验失败，请重新安装可信版本。".into());
    }
    Ok(actual)
}

pub fn resolve(mut config: AppConfig) -> Result<AppConfig, String> {
    if !cfg!(debug_assertions) && config.sources["runtime.node_bin"] == ConfigSource::Default {
        let node = config.repo_root.join("runtime/node.exe");
        if !node.is_file() {
            return Err("缺少随附的 Node.js，请使用完整安装包。".into());
        }
        config.runtime.node_bin = node;
    }
    if config.gateway.only && config.gateway.api_key_env.starts_with(KEY_PREFIX) {
        let digest = trusted_digest(&config)?;
        if config.gateway.package_sha256.is_empty() {
            config.gateway.package_sha256 = digest;
        }
        let origin = config.policy().map_err(|e| e.to_string())?.base_url;
        let bytes = fs::read(
            config
                .config_file
                .with_file_name(&config.gateway.api_key_env),
        )
        .map_err(|_| "找不到已保存的网关凭据，请检查用户配置目录。")?;
        let key = String::from_utf8(protect(&bytes, &origin, false)?)
            .map_err(|_| "保存的网关凭据已损坏")?;
        return config.with_desktop_key(key).map_err(|e| e.to_string());
    }
    Ok(config)
}

struct Setup(AppConfig);

pub fn show(app: &AppHandle, config: AppConfig) -> Result<(), String> {
    app.manage(Setup(config));
    WebviewWindowBuilder::new(app, "setup", WebviewUrl::App("setup.html".into()))
        .title("Kemo Flow Heavy · 首次设置")
        .inner_size(700.0, 640.0)
        .min_inner_size(560.0, 580.0)
        .center()
        .on_navigation(|url| {
            matches!(url.scheme(), "tauri" | "http" | "https")
                && matches!(url.host_str(), Some("tauri.localhost" | "localhost"))
                && url.path() == "/setup.html"
        })
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn initial(window: &WebviewWindow) -> Result<AppConfig, String> {
    if window.label() != "setup" {
        return Err("仅首次设置窗口允许此操作".into());
    }
    let state = window.try_state::<Setup>().ok_or("首次设置未启用")?;
    if state.0.config_file.exists() {
        return Err("已有配置，请重新启动，不会覆盖现有文件。".into());
    }
    Ok(state.0.clone())
}

#[derive(Serialize)]
pub struct Defaults {
    url: String,
    directory: String,
    allow_local: bool,
}

#[tauri::command]
pub fn defaults(window: WebviewWindow) -> Result<Defaults, String> {
    let cfg = initial(&window)?;
    Ok(Defaults {
        url: cfg.gateway.base_url,
        directory: cfg.desktop.data_dir.display().to_string(),
        allow_local: cfg.sources["gateway.only"] == ConfigSource::Default,
    })
}

#[tauri::command]
pub async fn connect(
    window: WebviewWindow,
    url: String,
    key: String,
    directory: String,
    local: bool,
    save: bool,
) -> Result<usize, String> {
    let mut cfg = initial(&window)?;
    if local && cfg.sources["gateway.only"] != ConfigSource::Default {
        return Err("管理员指定了网关策略，不能切换为开发模式。".into());
    }
    let mut count = 0;
    let key = key.trim();
    let origin = if local {
        None
    } else {
        if key.is_empty() || key.len() > 4096 || key.chars().any(char::is_control) {
            return Err("请填写有效的 API 密钥。".into());
        }
        cfg.gateway.base_url = url;
        cfg.gateway.package_sha256 = trusted_digest(&cfg)?;
        let policy = GatewayPolicyConfig::from_config(&cfg.gateway).map_err(|e| e.to_string())?;
        let origin = policy.base_url.clone();
        let catalog = GatewayCatalogService::new(Arc::new(policy), Some(key.to_string()));
        count = catalog
            .catalog()
            .await
            .map_err(|_| "无法读取模型列表，请检查网关地址、密钥和服务状态。")?
            .models
            .len();
        Some(origin)
    };
    if save {
        let path = Path::new(directory.trim());
        if !path.is_absolute()
            || path.starts_with(&cfg.repo_root)
            || path
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err("请填写安装目录以外的绝对数据路径。".into());
        }
        fs::create_dir_all(path).map_err(|_| "无法创建数据目录，请检查路径和权限。")?;
        let canonical = path.canonicalize().map_err(|e| e.to_string())?;
        if canonical.starts_with(cfg.repo_root.canonicalize().map_err(|e| e.to_string())?) {
            return Err("数据不能保存在安装目录内。".into());
        }
        NamedTempFile::new_in(path).map_err(|_| "数据目录不可写。")?;
        let key_owned = key.to_owned();
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            let mut cfg = initial(&window)?;
            store(
                &cfg.config_file,
                directory.trim(),
                origin.as_deref(),
                key_owned.as_str(),
            )?;
            cfg = AppConfig::load_desktop(&cfg.repo_root, false).map_err(|e| e.to_string())?;
            super::launch(app, resolve(cfg)?)?;
            window.destroy().map_err(|e| e.to_string())
        })
        .await
        .map_err(|_| "启动工作台失败")??;
    }
    Ok(count)
}

// 先写密文，再以不覆盖方式一次提交配置。随机凭据名使并行首次启动不会串用密钥。
fn store(file: &Path, directory: &str, origin: Option<&str>, key: &str) -> Result<(), String> {
    let dir = file.parent().ok_or("配置目录无效")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut secret = None;
    let mut gateway = toml::Table::new();
    gateway.insert("only".into(), origin.is_some().into());
    if let Some(base) = origin {
        let mut blob = tempfile::Builder::new()
            .prefix(KEY_PREFIX)
            .rand_bytes(20)
            .tempfile_in(dir)
            .map_err(|e| e.to_string())?;
        blob.write_all(&protect(key.as_bytes(), base, true)?)
            .map_err(|e| e.to_string())?;
        blob.as_file().sync_all().map_err(|e| e.to_string())?;
        let name = blob
            .path()
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("凭据路径无效")?;
        gateway.insert("api_key_env".into(), name.into());
        gateway.insert("base_url".into(), base.into());
        secret = Some(blob);
    }
    let mut table = toml::Table::new();
    table.insert("gateway".into(), gateway.into());
    let mut desktop = toml::Table::new();
    desktop.insert("data_dir".into(), directory.into());
    table.insert("desktop".into(), desktop.into());
    let mut temp = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    let body = toml::to_string(&table).map_err(|_| "无法生成配置")?;
    temp.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    if let Some(blob) = secret {
        blob.keep().map_err(|e| e.to_string())?;
    }
    temp.persist_noclobber(file)
        .map_err(|_| "无法保存配置，已存在的配置不会被覆盖。")?;
    Ok(())
}

#[cfg(windows)]
fn protect(value: &[u8], origin: &str, encrypt: bool) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let blob = |v: &[u8]| CRYPT_INTEGER_BLOB {
        cbData: v.len() as u32,
        pbData: v.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: 输入和附加熵在同步调用期间有效。DPAPI 分配的内存复制后用 LocalFree 归还。
    unsafe {
        let input = blob(value);
        let entropy = blob(origin.as_bytes());
        let ok = if encrypt {
            CryptProtectData(
                &input,
                null(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                &entropy,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return Err("无法使用 Windows 用户凭据，请检查登录账户和网关地址。".into());
        }
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(bytes)
    }
}

#[cfg(not(windows))]
fn protect(_: &[u8], _: &str, _: bool) -> Result<Vec<u8>, String> {
    Err("仅 Windows 支持桌面首次凭据配置。".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn encrypted_key_is_bound_to_the_gateway_and_never_overwrites_config() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("kemo.toml");
        let base = "http://127.0.0.1:8531";
        store(&file, "D:/资料", Some(base), "test-only-secret").unwrap();
        let text = fs::read_to_string(&file).unwrap();
        assert!(!text.contains("test-only-secret"));
        let table = text.parse::<toml::Table>().unwrap();
        let blob = fs::read(
            dir.path()
                .join(table["gateway"]["api_key_env"].as_str().unwrap()),
        )
        .unwrap();
        assert_eq!(protect(&blob, base, false).unwrap(), b"test-only-secret");
        assert!(protect(&blob, "http://127.0.0.1:8555", false).is_err());
        assert!(store(&file, "D:/other", None, "").is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), text);
    }
}
