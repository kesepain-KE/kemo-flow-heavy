//! KEMO-FLOW-HEAVY 桌面外壳（Tauri 2）。
//!
//! 设计要点（与 Web 版保持同源一致）：
//!
//! * 窗口加载的是**内嵌宿主** `http://127.0.0.1:17890`（同一份 `apps/studio/dist` 构建产物），
//!   浏览器版直接连 `kemo serve`，桌面版在进程内启动同一套 `kemo-server`，前端代码零分支。
//! * 启动顺序：校验资源目录 → 后台线程启动宿主（内置 tokio runtime）→ 探测 `/api/health` 就绪
//!   → 在后台线程创建主窗口（避免在同步回调里创建 WebView2 造成死锁）。
//! * 数据目录：`%LOCALAPPDATA%\KEMO-FLOW-HEAVY\data`（可用 `KEMO_DESKTOP_DATA_DIR` 覆盖），
//!   与开发时仓库内 `data-*` 目录隔离。
//! * 资源目录：开发构建回退到仓库根；打包后回退到 exe 旁（Tauri `bundle.resources` 会把
//!   `apps/studio/dist`、`extensions`、`market`、`schemas` 复制到资源根）。
//! * 不使用 Tauri IPC / shell 插件：页面不执行任意命令，权限面为 0。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// 与宿主默认端口区分：桌面端独占 17890，避免与本地开发/服务实例冲突。
const HOST: &str = "127.0.0.1";
const PORT: u16 = 17890;
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const PROBE_INTERVAL: Duration = Duration::from_millis(250);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(800);

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let repo_root = resolve_repo_root(&handle);
            let data_dir = resolve_data_dir(&handle);
            // 启动宿主与健康探测会阻塞，窗口创建也放到后台线程，避免主线程同步回调死锁。
            thread::spawn(move || {
                if let Err(message) = bootstrap(handle, repo_root, data_dir) {
                    eprintln!("[kemo-desktop] 启动失败：{message}");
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

fn bootstrap(app: AppHandle, repo_root: PathBuf, data_dir: PathBuf) -> Result<(), String> {
    ensure_layout(&repo_root)?;
    std::fs::create_dir_all(&data_dir).map_err(|error| format!("无法创建数据目录 {}: {error}", data_dir.display()))?;

    start_host(repo_root, data_dir);
    wait_host_ready()?;

    let url = format!("http://{HOST}:{PORT}");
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

/// 在后台线程启动内嵌宿主（kemo-server 的 axum 服务常驻）。
fn start_host(repo_root: PathBuf, data_dir: PathBuf) {
    thread::spawn(move || {
        let result = (|| -> Result<(), String> {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|error| format!("无法创建 tokio runtime: {error}"))?;
            runtime.block_on(async move {
                let paths = kemo_runtime::RuntimePaths::new(&repo_root, &data_dir);
                let state = std::sync::Arc::new(
                    kemo_server::AppState::new(paths).map_err(|error| format!("宿主初始化失败：{error}"))?,
                );
                kemo_server::serve(state, SocketAddr::from((Ipv4Addr::LOCALHOST, PORT)))
                    .await
                    .map_err(|error| format!("宿主监听失败：{error}"))
            })
        })();
        if let Err(message) = result {
            eprintln!("[kemo-desktop] 宿主退出：{message}");
        }
    });
}

fn wait_host_ready() -> Result<(), String> {
    let deadline = Instant::now() + READY_TIMEOUT;
    loop {
        if probe_health() {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "宿主在 {READY_TIMEOUT:?} 内未就绪（端口 {PORT} 可能被占用）"
            ));
        }
        thread::sleep(PROBE_INTERVAL);
    }
}

/// 极简健康探测：只校验 HTTP 200 与 `"ok":true`，避免引入 HTTP 客户端依赖。
fn probe_health() -> bool {
    let address = format!("{HOST}:{PORT}");
    let Ok(mut stream) = TcpStream::connect_timeout(
        &address.parse().unwrap_or_else(|_| SocketAddr::from((Ipv4Addr::LOCALHOST, PORT))),
        CONNECT_TIMEOUT,
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(CONNECT_TIMEOUT));
    let request = format!("GET /api/health HTTP/1.1\r\nHost: {HOST}:{PORT}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        return false;
    }
    response.starts_with("HTTP/1.1 200") && response.contains("\"ok\":true")
}

fn ensure_layout(repo_root: &Path) -> Result<(), String> {
    let checks = [
        ("apps/studio/dist/index.html", "Studio 构建产物缺失（先执行 pnpm --filter @kemo/studio build）"),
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
    if let Some(root) = dev_root.filter(|root| root.join("apps/studio/dist/index.html").exists()) {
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
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn resolve_data_dir(_app: &AppHandle) -> PathBuf {
    if let Some(explicit) = std::env::var_os("KEMO_DESKTOP_DATA_DIR") {
        return PathBuf::from(explicit);
    }
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir());
    base.join("KEMO-FLOW-HEAVY").join("data")
}
