//! 显式绑定既有部署；不扫描相邻目录，不从启动器、工作目录或用户环境猜测实例。
use kemo_runtime::{config::ConfigSource, AppConfig};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub fn discover() -> Result<Option<PathBuf>, String> {
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app = exe.parent().ok_or("无法定位桌面程序")?;
    if !marked(app)? {
        return Ok(None);
    }
    #[cfg(windows)]
    crate::shortcut::identify()?;
    Ok(Some(app.to_owned()))
}

pub const MARKER: &str = "kemo.desktop-root";

pub fn marked(app: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(app.join(MARKER)) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err("桌面部署标记必须是普通文件。".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

pub fn load(app: &Path) -> Result<AppConfig, String> {
    let root = app.parent().ok_or("找不到部署根目录")?;
    let binding = fs::read_to_string(app.join(MARKER)).map_err(|e| e.to_string())?;
    if !root.is_absolute() || Path::new(binding.trim()) != root {
        return Err("桌面部署目录与绑定不一致，请检查 kemo.desktop-root。".into());
    }
    existing(app)
}

pub fn existing(app: &Path) -> Result<AppConfig, String> {
    let root = app.parent().ok_or("找不到部署根目录")?;
    let file = root.join("config/kemo.toml");
    let config = AppConfig::load_desktop_from(app, &file).map_err(|e| e.to_string())?;
    let data = root.join("data");
    if config.sources["desktop.data_dir"] != ConfigSource::File || !same_path(&config.desktop.data_dir, &data) {
        return Err(format!(
            "请核对 {} 中既有部署的数据目录，应为 {}",
            file.display(),
            data.display()
        ));
    }
    let db = data.join("kemo.db");
    let mut header = [0; 100];
    if fs::File::open(&db)
        .and_then(|mut f| f.read_exact(&mut header))
        .is_err()
        || !header.starts_with(b"SQLite format 3\0")
    {
        return Err(format!(
            "无法确认既有数据库 {}，已停止启动，未创建新库。",
            db.display()
        ));
    }
    Ok(config)
}

#[cfg(windows)]
fn same_path(left: &Path, right: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    // canonicalize 通过文件句柄取得最终路径，消除 Windows 路径大小写与短名差异。
    let (Ok(left), Ok(right)) = (fs::canonicalize(left), fs::canonicalize(right)) else {
        return false;
    };
    let left: Vec<u16> = left.as_os_str().encode_wide().collect();
    let right: Vec<u16> = right.as_os_str().encode_wide().collect();
    String::from_utf16_lossy(&left).to_lowercase() == String::from_utf16_lossy(&right).to_lowercase()
}

#[cfg(not(windows))]
fn same_path(left: &Path, right: &Path) -> bool {
    left == right
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_profile_is_explicit_and_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("app");
        let data = root.join("data");
        let marker = app.join(MARKER);
        let file = root.join("config/kemo.toml");
        for folder in [&app, &root.join("config"), &data] {
            fs::create_dir(folder).unwrap();
        }
        assert!(!marked(&app).unwrap());
        assert!(load(&app).is_err());
        fs::write(&marker, root.to_str().unwrap()).unwrap();
        assert!(marked(&app).unwrap());
        assert!(load(&app).is_err());
        assert!(!file.exists());
        fs::write(
            &file,
            format!(
                "[desktop]\ndata_dir='{}'\n[gateway]\nonly=true",
                data.display()
            ),
        )
        .unwrap();
        assert!(load(&app).is_err());
        assert!(!data.join("kemo.db").exists());
        fs::write(data.join("kemo.db"), [0; 100]).unwrap();
        assert!(load(&app).is_err());
        fs::write(data.join("kemo.db"), b"SQLite format 3\0").unwrap();
        assert!(load(&app).is_err());
        let mut header = [0; 100];
        header[..16].copy_from_slice(b"SQLite format 3\0");
        fs::write(data.join("kemo.db"), header).unwrap();
        let profile = load(&app).unwrap();
        assert_eq!(profile.config_file, file);
        assert_eq!(profile.desktop.data_dir, data);
        assert!(profile.gateway.only);
        assert_eq!(profile.repo_root, app);
        assert_eq!(profile.server.static_dir, app.join("apps/studio/dist"));

        #[cfg(windows)]
        {
            // CI 临时目录可能以不同大小写进入配置与进程环境；同一目录必须等价。
            let upper = data.to_string_lossy().to_uppercase();
            fs::write(
                &file,
                format!("[desktop]\ndata_dir='{}'\n[gateway]\nonly=true", upper),
            )
            .unwrap();
            assert!(load(&app).is_ok());
            fs::write(&file, "[desktop]\ndata_dir='other'\n[gateway]\nonly=true").unwrap();
            assert!(load(&app).is_err());
            assert!(!app.join("other").exists());
            fs::write(
                &file,
                format!(
                    "[desktop]\ndata_dir='{}'\n[gateway]\nonly=true",
                    data.display()
                ),
            )
            .unwrap();
        }

        fs::write(&marker, "wrong").unwrap();
        assert!(load(&app).is_err());
        fs::write(&marker, root.to_str().unwrap()).unwrap();
        fs::write(&file, "[desktop]\ndata_dir='other'\n[gateway]\nonly=true").unwrap();
        assert!(load(&app).is_err());
        assert!(!app.join("other").exists());
    }
}
