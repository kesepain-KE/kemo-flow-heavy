//! KEMO-FLOW-HEAVY 桌面外壳（Tauri 2）。
//!
//! 设计要点（与 Web 版保持同源一致）：
//!
//! * 窗口加载的是**内嵌宿主** `http://127.0.0.1:17890`（同一份 `apps/studio/dist` 构建产物），
//!   浏览器版直接连 `kemo serve`，桌面版在进程内启动同一套 `kemo-server`，前端代码零分支。
//! * 启动顺序：校验资源目录 → 后台线程启动宿主（内置 tokio runtime）→ 探测 `/api/health` 就绪
//!   → 在后台线程创建主窗口（避免在同步回调里创建 WebView2 造成死锁）。
//! * 数据目录：`%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App\data`（可用 `KEMO_DESKTOP_DATA_DIR` 覆盖），
//!   与开发时仓库内 `data-*` 目录隔离。
//! * 资源目录：开发构建回退到仓库根；打包后回退到 exe 旁（Tauri `bundle.resources` 会把
//!   `apps/studio/dist`、`extensions`、`schemas` 复制到资源根）。
//! * 仅安装版首次配置窗口可调用初始化命令；普通工作台不暴露配置写入能力。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod profile;
mod setup;
#[cfg(windows)]
mod shortcut;

use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

const READY_TIMEOUT: Duration = Duration::from_secs(20);
const PROBE_INTERVAL: Duration = Duration::from_millis(250);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(800);

fn main() {
    #[cfg(windows)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--bind-existing")) {
        if let Err(message) = shortcut::bind_existing() {
            // Release 使用 Windows GUI 子系统；绑定由脚本调用，需显式附着父控制台，
            // 否则具体错误只写向不可见的 stderr，自动化与用户都只能看到退出码。
            #[cfg(windows)]
            attach_parent_console();
            eprintln!("{message}");
            std::process::exit(1);
        }
        return;
    }
    let profile = match profile::discover() {
        Ok(profile) => profile,
        Err(error) => {
            report_failure(&error);
            std::process::exit(1);
        }
    };
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![setup::defaults, setup::connect])
        .setup(move |app| {
            let handle = app.handle().clone();
            let repo_root = profile
                .clone()
                .unwrap_or_else(|| resolve_repo_root(&handle));
            let bound = profile.is_some();
            // 启动宿主与健康探测会阻塞，窗口创建也放到后台线程，避免主线程同步回调死锁。
            thread::spawn(move || {
                if let Err(message) = bootstrap(handle, repo_root, bound) {
                    report_failure(&message);
                    std::process::exit(1);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build KEMO-FLOW-HEAVY desktop shell");

    app.run(|_app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            // 宿主与窗口都在本进程内，进程退出即整体停止。
        }
    });
}

fn report_failure(message: &str) {
    eprintln!("[kemo-desktop] 启动失败：{message}");
    // 安装版没有控制台，配置路径与失败原因必须在创建 WebView 之前可见。
    #[cfg(windows)]
    {
        #[link(name = "user32")]
        extern "system" {
            fn MessageBoxW(
                hwnd: *mut std::ffi::c_void,
                text: *const u16,
                caption: *const u16,
                flags: u32,
            ) -> i32;
        }
        let text: Vec<_> = message.encode_utf16().chain([0]).collect();
        let title: Vec<_> = "KEMO-FLOW-HEAVY 启动失败"
            .encode_utf16()
            .chain([0])
            .collect();
        // SAFETY: 两个 UTF-16 字符串均以 NUL 结尾，并保持到同步对话框返回。
        unsafe {
            MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x10);
        }
    }
}

#[cfg(windows)]
fn attach_parent_console() {
    #[link(name = "kernel32")]
    extern "system" {
        fn AttachConsole(process_id: u32) -> i32;
    }
    // SAFETY: 仅附着调用进程已有的父控制台；不读取或修改其他进程内存。
    unsafe {
        AttachConsole(u32::MAX);
    }
}

fn bootstrap(app: AppHandle, repo_root: PathBuf, bound: bool) -> Result<(), String> {
    let config = if bound {
        profile::load(&repo_root)?
    } else {
        kemo_runtime::AppConfig::load_desktop(&repo_root, cfg!(debug_assertions))
            .map_err(|e| e.to_string())?
    };
    ensure_layout(&config.repo_root, &config.server.static_dir)?;
    if !bound && setup::needed(&config) {
        return setup::show(&app, config);
    }
    launch(app, setup::resolve(config)?)
}

fn launch(app: AppHandle, config: kemo_runtime::AppConfig) -> Result<(), String> {
    config.validate_host().map_err(|e| e.to_string())?;
    let addr = config.server.address();
    start_host(&config)?;
    wait_host_ready(addr)?;

    let url = format!("http://{addr}");
    let parsed = url
        .parse()
        .map_err(|error| format!("无法解析宿主地址 {url}: {error}"))?;
    WebviewWindowBuilder::new(&app, "main", WebviewUrl::External(parsed))
        .title("KEMO-FLOW-HEAVY")
        .inner_size(1600.0, 1000.0)
        .min_inner_size(1080.0, 680.0)
        .resizable(true)
        .center()
        .build()
        .map_err(|error| format!("无法创建主窗口：{error}"))?;
    Ok(())
}

// 先绑定再探活，端口被占用时不能误连另一个宿主。
fn start_host(config: &kemo_runtime::AppConfig) -> Result<(), String> {
    let runtime =
        tokio::runtime::Runtime::new().map_err(|e| format!("无法创建 tokio runtime: {e}"))?;
    let addr = config.server.address();
    let listener = runtime
        .block_on(tokio::net::TcpListener::bind(addr))
        .map_err(|e| format!("宿主监听失败 {addr}：{e}"))?;
    let paths = kemo_runtime::RuntimePaths::for_desktop(config);
    let state = kemo_server::AppState::with_config(paths, config)
        .map_err(|e| format!("宿主初始化失败（{}）：{e}", config.config_file.display()))?;
    eprintln!("{}", config.startup_summary());
    thread::spawn(move || {
        if let Err(e) = runtime.block_on(kemo_server::http::serve_listener(
            std::sync::Arc::new(state),
            listener,
        )) {
            report_failure(&format!("宿主退出：{e}"));
            std::process::exit(1);
        }
    });
    Ok(())
}

fn wait_host_ready(addr: SocketAddr) -> Result<(), String> {
    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if probe_health(addr) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!("宿主在 {READY_TIMEOUT:?} 内未就绪（{addr}）"));
        }
        thread::sleep(PROBE_INTERVAL);
    }
}

/// 极简健康探测：只校验 HTTP 200 与 `"ok":true`，避免引入 HTTP 客户端依赖。
fn probe_health(addr: SocketAddr) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(CONNECT_TIMEOUT));
    let request = format!("GET /api/health HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    response.starts_with("HTTP/1.1 200") && response.contains("\"ok\":true")
}

fn ensure_layout(repo_root: &Path, static_dir: &Path) -> Result<(), String> {
    if !static_dir.join("index.html").is_file() {
        return Err(format!(
            "Studio 构建产物缺失（先执行 pnpm --filter @kemo/studio build）：{}",
            static_dir.display()
        ));
    }
    let checks = [
        ("extensions/builtin", "内置注册包目录缺失"),
        ("schemas/v1", "契约 schema 目录缺失"),
    ];
    for (relative, hint) in checks {
        if !repo_root.join(relative).exists() {
            return Err(format!("{hint}：{}", repo_root.join(relative).display()));
        }
    }
    Ok(())
}

fn resolve_repo_root(app: &AppHandle) -> PathBuf {
    if let Some(explicit) = std::env::var_os("KEMO_REPO_ROOT") {
        return PathBuf::from(explicit);
    }
    // 开发构建：CARGO_MANIFEST_DIR = <repo>/apps/desktop → 仓库根。
    let dev_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf);
    if let Some(root) = dev_root.filter(|_| cfg!(debug_assertions)) {
        return root;
    }
    // 打包构建：资源根（Windows 上即 exe 所在目录）或其 resources/ 子目录。
    if let Ok(resource_dir) = app.path().resource_dir() {
        for candidate in [resource_dir.clone(), resource_dir.join("resources")] {
            if candidate.join("apps/studio/dist/index.html").exists() {
                return candidate;
            }
        }
    }
    if let Ok(exe_dir) = app.path().executable_dir() {
        if exe_dir.join("apps/studio/dist/index.html").exists() {
            return exe_dir;
        }
    }
    app.path().resource_dir().unwrap_or_default()
}
