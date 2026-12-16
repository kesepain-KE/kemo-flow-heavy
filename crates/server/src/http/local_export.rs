//! 仅回环监听的 Windows 宿主提供；工作流没有写入路径的能力。
use super::*;
use axum::extract::ConnectInfo;
use std::net::SocketAddr;
use std::os::windows::fs::MetadataExt;
use std::path::{Component, Path, Prefix};
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_SETFOREGROUND, MB_YESNO,
};

pub(super) fn routes(state: SharedState, addr: SocketAddr) -> Router {
    Router::new()
        .route("/api/artifacts/save", post(save))
        .layer(axum::Extension(addr))
        .layer(DefaultBodyLimit::max(8192))
        .with_state(state)
}

#[derive(Deserialize)]
struct Request {
    run_id: String,
    seq: u64,
    directory: String,
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

fn safe_directory(dir: &Path) -> bool {
    if !dir.is_absolute()
        || !matches!(dir.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
    {
        return false;
    }
    let mut path = PathBuf::new();
    for part in dir.components() {
        if matches!(part, Component::ParentDir) {
            return false;
        }
        path.push(part);
        if matches!(part, Component::Prefix(_)) {
            continue;
        }
        if matches!(part, Component::RootDir) {
            let root = wide(&path.to_string_lossy());
            // SAFETY: 传入存活的、以 NUL 结尾的 UTF-16 驱动器根目录。2/3 为可移动盘和固定盘。
            if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3) {
                return false;
            }
        }
        if !path.symlink_metadata().is_ok_and(|meta| {
            meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
        }) {
            return false;
        }
    }
    true
}

fn safe_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && name.len() <= 240
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || " _-.()（）·".contains(c))
        && !name.starts_with(['.', ' '])
        && !matches!(
            stem.split('.')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_uppercase()
                .as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN" | "CONOUT"
        )
        && !["COM", "LPT"].iter().any(|p| {
            stem.to_ascii_uppercase()
                .strip_prefix(p)
                .is_some_and(|tail| tail.starts_with(char::is_numeric))
        })
        && matches!(
            ext.to_ascii_lowercase().as_str(),
            "md" | "txt"
                | "pdf"
                | "docx"
                | "json"
                | "csv"
                | "xlsx"
                | "png"
                | "jpg"
                | "jpeg"
                | "webp"
                | "wav"
                | "mp3"
                | "mp4"
        )
}

fn confirm(path: &Path) -> bool {
    let text = wide(&format!(
        "将此运行产物保存到以下位置？\n\n{}\n\n已有文件不会被覆盖。",
        path.display()
    ));
    let title = wide("Kemo Flow · 保存文档");
    // SAFETY: 两个以 NUL 结尾的 UTF-16 缓冲区在同步对话框关闭前均有效。
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION | MB_SETFOREGROUND,
        ) == IDYES
    }
}

fn copy_document(
    source: &Path,
    dir: &Path,
    name: &str,
    ask: impl FnOnce(&Path) -> bool,
) -> Result<bool, ApiError> {
    if !safe_name(name) || !safe_directory(dir) {
        return Err(ApiError::bad_request(
            "请选择已存在的本机绝对目录；特殊文件名或格式请使用下载",
        ));
    }
    let (stem, ext) = name
        .rsplit_once('.')
        .ok_or_else(|| ApiError::bad_request("文件名无效"))?;
    let target = (0..=9999)
        .map(|i| {
            if i == 0 {
                dir.join(name)
            } else {
                dir.join(format!("{stem} ({i}).{ext}"))
            }
        })
        .find(|path| matches!(path.try_exists(), Ok(false)))
        .ok_or_else(|| ApiError::bad_request("无法分配可用文件名"))?;
    let mut input =
        std::fs::File::open(source).map_err(|_| ApiError::not_found("资产内容不存在"))?;
    if !ask(&target) {
        return Ok(false);
    }
    if !safe_directory(dir) {
        return Err(ApiError::bad_request("目标目录已变更"));
    }
    let mut output = std::fs::File::create_new(target).map_err(|_| {
        ApiError::conflict(
            "create_failed",
            "文件已存在或目录不可写，请换目录或使用下载",
        )
    })?;
    std::io::copy(&mut input, &mut output)
        .and_then(|_| output.sync_all())
        .map_err(|_| ApiError::bad_request("保存未完成，请检查磁盘空间和目标文件"))?;
    Ok(true)
}

async fn save(
    State(state): State<SharedState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    axum::Extension(addr): axum::Extension<SocketAddr>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> ApiResult {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !peer.ip().is_loopback()
        || (host != addr.to_string() && host != format!("localhost:{}", addr.port()))
        || origin != Some(format!("http://{host}").as_str())
    {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "local_only",
            "仅允许本机工作台保存",
        ));
    }
    let event = state
        .store
        .lock()
        .map_err(|_| internal_lock_error())?
        .artifact_event(&request.run_id, request.seq)?
        .ok_or_else(|| ApiError::not_found("未找到此运行产物"))?;
    let sha = event
        .payload
        .get("asset_id")
        .and_then(Value::as_str)
        .and_then(digest_from_asset_id)
        .ok_or_else(|| ApiError::bad_request("无效资产"))?;
    let source = state.cas.blob_file(&sha)?;
    let name = event.payload["file_name"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    static DIALOG: Semaphore = Semaphore::const_new(1);
    let permit = DIALOG
        .try_acquire()
        .map_err(|_| ApiError::conflict("busy", "请先确认上一次保存"))?;
    let saved = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        copy_document(&source, Path::new(&request.directory), &name, confirm)
    })
    .await
    .map_err(|_| internal_lock_error())??;
    Ok(Json(json!({ "saved": saved })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_confirmed_documents_without_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let source = root.join("source");
        std::fs::write(&source, "测试正文").unwrap();
        for name in [
            "../out.md",
            "a.exe",
            "a:b.txt",
            "NUL.md",
            "a\\b.md",
            "x.md.exe",
        ] {
            assert!(!safe_name(name));
        }
        for path in [r"..\dir", r"\\server\share", r"\\?\C:\test", r"C:\a\..\b"] {
            assert!(!safe_directory(Path::new(path)));
        }
        let name = "文档-新方案.md";
        assert!(!copy_document(&source, root, name, |_| false).unwrap());
        assert!(!root.join(name).exists());
        assert!(copy_document(&source, root, name, |_| true).unwrap());
        std::fs::write(&source, "另一份正文").unwrap();
        assert!(copy_document(&source, root, name, |path| path
            .ends_with("文档-新方案 (1).md"))
        .unwrap());
        assert_eq!(
            std::fs::read_to_string(root.join("文档-新方案 (1).md")).unwrap(),
            "另一份正文"
        );
        // 确认期间发生竞争也不得覆盖。
        assert!(copy_document(&source, root, name, |path| {
            std::fs::write(path, "已存在").unwrap();
            true
        })
        .is_err());
        assert_eq!(
            std::fs::read_to_string(root.join("文档-新方案 (2).md")).unwrap(),
            "已存在"
        );
        assert_eq!(
            std::fs::read_to_string(root.join(name)).unwrap(),
            "测试正文"
        );
    }
}
