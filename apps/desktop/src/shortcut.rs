//! 便携版显式绑定：仅准备入口，不启动宿主或执行数据库迁移。
use crate::profile;
use std::{fs, io::Write, path::Path};
use windows::{
    core::{Interface, HSTRING},
    Win32::{
        Storage::EnhancedStorage::PKEY_AppUserModel_ID,
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile,
                StructuredStorage::{PropVariantChangeType, PROPVARIANT, PVCHF_DEFAULT},
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
            },
            Variant::VT_LPWSTR,
        },
        UI::Shell::{
            IShellLinkW, PropertiesSystem::IPropertyStore, SetCurrentProcessExplicitAppUserModelID,
            ShellLink,
        },
    },
};

const ID: &str = "com.kemo.flowheavy.Portable";

pub fn identify() -> Result<(), String> {
    // SAFETY: 在首个窗口创建前调用，字符串在调用期间有效。
    unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(ID)) }
        .map_err(|e| format!("无法设置任务栏身份：{e}"))
}

pub fn bind_existing() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = fs::canonicalize(&exe).map_err(|e| e.to_string())?;
    // Shell Link 使用普通 Windows 路径；移除 canonicalize 的设备前缀，同时保留展开后的长路径。
    let exe = exe.strip_prefix(r"\\?\").unwrap_or(&exe).to_path_buf();
    let app = exe.parent().ok_or("无法定位桌面程序")?;
    let destination = app.join("Kemo Flow Heavy.lnk");
    if destination.try_exists().map_err(|e| e.to_string())? {
        return Err("请先备份并移走程序目录中的同名快捷方式。".into());
    }
    let marked = profile::marked(app)?;
    let config = if marked {
        profile::load(app)?
    } else {
        profile::existing(app)?
    };
    super::ensure_layout(app, &config.server.static_dir)?;
    super::setup::resolve(config)?
        .validate_host()
        .map_err(|e| e.to_string())?;

    let link = tempfile::Builder::new()
        .suffix(".lnk")
        .tempfile_in(app)
        .map_err(|e| e.to_string())?
        .into_temp_path();
    // SAFETY: 独立命令在主线程初始化 COM；接口在退出线程单元之前全部释放。
    unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok() }.map_err(|e| e.to_string())?;
    let result = save(&exe, app, &link);
    unsafe { CoUninitialize() };
    result.map_err(|e| e.to_string())?;

    if !marked {
        let root = app.parent().and_then(Path::to_str).ok_or("部署目录无效")?;
        let mut marker = tempfile::NamedTempFile::new_in(app).map_err(|e| e.to_string())?;
        marker
            .write_all(root.as_bytes())
            .map_err(|e| e.to_string())?;
        marker
            .persist_noclobber(app.join(profile::MARKER))
            .map_err(|e| e.to_string())?;
    }
    link.persist_noclobber(destination)
        .map_err(|e| e.to_string())
}

fn save(exe: &Path, app: &Path, path: &Path) -> windows::core::Result<()> {
    // SAFETY: 此线程已初始化 COM，所有路径和属性值在调用期间有效。
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        let target = HSTRING::from(exe.as_os_str());
        link.SetPath(&target)?;
        link.SetWorkingDirectory(&HSTRING::from(app.as_os_str()))?;
        link.SetIconLocation(&target, 0)?;
        let store: IPropertyStore = link.cast()?;
        let mut value = PROPVARIANT::default();
        PropVariantChangeType(&mut value, &PROPVARIANT::from(ID), PVCHF_DEFAULT, VT_LPWSTR)?;
        store.SetValue(&PKEY_AppUserModel_ID, &value)?;
        let file: IPersistFile = link.cast()?;
        file.Save(&HSTRING::from(path.as_os_str()), true)
    }
}
