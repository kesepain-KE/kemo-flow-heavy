//! 本地注册包：预览和安装都在发现根之外暂存，校验后才发布注册快照。
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use kemo_contracts::ids::PackageId;
use kemo_runtime::discovery::{load_package, ExtensionSource, PackageRecord, MANIFEST_FILE};
use kemo_runtime::registry::Registry;
use kemo_runtime::RuntimePaths;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const MAX_PACKAGES: usize = 16;
const MAX_FILES: usize = 1024;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const MAX_DEPTH: usize = 16;

/// 注册包错误分类（映射到 HTTP 状态码）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageErrorKind {
    BadRequest,
    Conflict,
    Invalid,
    Policy,
    NotFound,
    Internal,
}

/// 注册包操作错误。
#[derive(Debug, Clone)]
pub struct PackageError {
    pub kind: PackageErrorKind,
    pub message: String,
}

impl PackageError {
    pub(crate) fn new(kind: PackageErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    fn io(path: &Path, error: std::io::Error) -> Self {
        Self::new(
            PackageErrorKind::Internal,
            format!("I/O 失败（{}）：{error}", path.display()),
        )
    }
}

fn invalid(message: impl Into<String>) -> PackageError {
    PackageError::new(PackageErrorKind::Invalid, message)
}
fn conflict(message: impl Into<String>) -> PackageError {
    PackageError::new(PackageErrorKind::Conflict, message)
}

/// 服务持有写租约；离线 CLI 不能与另一个宿主同时修改同一扩展目录。
pub fn lease(paths: &RuntimePaths, exclusive: bool) -> Result<File, PackageError> {
    fs::create_dir_all(&paths.data_dir).map_err(|e| PackageError::io(&paths.data_dir, e))?;
    let path = paths.data_dir.join(".registry.lock");
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|e| PackageError::io(&path, e))?;
    if exclusive {
        fs2::FileExt::try_lock_exclusive(&file)
    } else {
        fs2::FileExt::try_lock_shared(&file)
    }
    .map_err(|e| conflict(format!("数据目录已被占用，请使用运行中宿主的 API：{e}")))?;
    Ok(file)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upload {
    files: Vec<UploadFile>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadFile {
    path: String,
    base64: String,
}

fn validate_path(path: &str) -> Result<(), PackageError> {
    if path.len() > 512 || path.split('/').count() > MAX_DEPTH {
        return Err(invalid("包内路径过长或目录层级过深"));
    }
    for part in path.split('/') {
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end()
            .to_ascii_uppercase();
        let device = matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| {
                n.len() == 1 && n.as_bytes()[0].is_ascii_digit() || matches!(n, "¹" | "²" | "³")
            });
        if part.is_empty()
            || part.len() > 255
            || part.ends_with(['.', ' '])
            || device
            || part
                .chars()
                .any(|c| c.is_control() || r#"\:*?"<>|"#.contains(c))
            || matches!(
                part.to_ascii_lowercase().as_str(),
                ".git" | ".env" | "node_modules"
            )
            || part.to_ascii_lowercase().starts_with(".env.")
        {
            return Err(invalid(format!("包内路径不安全或含私有文件：{path}")));
        }
    }
    Ok(())
}

// Windows 目录联接点不一定标记为符号链接，也不能沿其读写。
fn real_file_type(path: &Path) -> Result<fs::FileType, PackageError> {
    let meta = path
        .symlink_metadata()
        .map_err(|e| PackageError::io(path, e))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid("组件包目录不允许重解析点"));
        }
    }
    if meta.is_symlink() {
        return Err(invalid("组件包目录不允许符号链接"));
    }
    Ok(meta.file_type())
}

/// 只有离线 CLI 能读取调用者指定的目录。网页端只接收文件内容和包内相对路径。
pub fn read_folders(folders: &[PathBuf]) -> Result<Vec<Upload>, PackageError> {
    fn collect(
        dir: &Path,
        prefix: &str,
        output: &mut Vec<UploadFile>,
        files: &mut usize,
        bytes: &mut usize,
    ) -> Result<(), PackageError> {
        for entry in fs::read_dir(dir).map_err(|e| PackageError::io(dir, e))? {
            let entry = entry.map_err(|e| PackageError::io(dir, e))?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| invalid("文件名必须是 UTF-8"))?;
            let path = format!("{prefix}{name}");
            validate_path(&path)?;
            let from = entry.path();
            let kind = real_file_type(&from)?;
            if kind.is_dir() {
                collect(&from, &format!("{path}/"), output, files, bytes)?;
            } else if kind.is_file() {
                *files = files
                    .checked_sub(1)
                    .ok_or_else(|| invalid("一次最多导入 1024 个文件"))?;
                let mut data = Vec::new();
                File::open(&from)
                    .and_then(|f| f.take(*bytes as u64 + 1).read_to_end(&mut data))
                    .map_err(|e| PackageError::io(&from, e))?;
                *bytes = bytes
                    .checked_sub(data.len())
                    .ok_or_else(|| invalid("组件包合计不能超过 32 MiB"))?;
                output.push(UploadFile {
                    path,
                    base64: STANDARD.encode(data),
                });
            } else {
                return Err(invalid("组件包不允许符号链接或特殊文件"));
            }
        }
        Ok(())
    }
    if folders.len() > MAX_PACKAGES {
        return Err(invalid("一次最多导入 16 个组件包"));
    }
    let mut files = MAX_FILES;
    let mut bytes = MAX_BYTES;
    folders
        .iter()
        .map(|folder| {
            if !real_file_type(folder)?.is_dir() || !folder.join(MANIFEST_FILE).is_file() {
                return Err(invalid("请选择根目录含 kemo.manifest.json 的真实文件夹"));
            }
            let mut upload = Upload { files: vec![] };
            collect(folder, "", &mut upload.files, &mut files, &mut bytes)?;
            Ok(upload)
        })
        .collect()
}

fn stage(mut upload: Upload, root: &Path, remaining: &mut usize) -> Result<String, PackageError> {
    if !upload.files.iter().any(|f| f.path == MANIFEST_FILE) {
        return Err(invalid("包根目录缺少 kemo.manifest.json"));
    }
    let mut digest = Sha256::new();
    let mut seen = BTreeSet::new();
    upload.files.sort_by(|a, b| a.path.cmp(&b.path));
    for file in upload.files {
        validate_path(&file.path)?;
        let key = file.path.to_lowercase();
        if key
            .match_indices('/')
            .any(|(i, _)| seen.contains(&key[..i]))
            || !seen.insert(key)
        {
            return Err(invalid(format!("包内文件重名：{}", file.path)));
        }
        let bytes = STANDARD
            .decode(file.base64)
            .map_err(|_| invalid("文件内容不是有效的 Base64"))?;
        *remaining = remaining
            .checked_sub(bytes.len())
            .ok_or_else(|| invalid("组件包合计不能超过 32 MiB"))?;
        // 长度前缀使路径和任意二进制内容的分界唯一。
        for chunk in [file.path.as_bytes(), bytes.as_slice()] {
            digest.update((chunk.len() as u64).to_be_bytes());
            digest.update(chunk);
        }
        let dest = root.join(&file.path);
        fs::create_dir_all(dest.parent().unwrap()).map_err(|e| PackageError::io(&dest, e))?;
        let mut out = File::create_new(&dest).map_err(|e| PackageError::io(&dest, e))?;
        out.write_all(&bytes)
            .map_err(|e| PackageError::io(&dest, e))?;
    }
    let mut hex = String::with_capacity(64);
    for byte in digest.finalize() {
        use std::fmt::Write;
        write!(hex, "{byte:02x}").unwrap();
    }
    Ok(hex)
}

#[derive(Debug, Serialize)]
pub struct InstallPlan {
    pub install: Vec<Value>,
    pub satisfied: BTreeSet<String>,
    pub optional: BTreeSet<String>,
    #[serde(skip)]
    records: Vec<PackageRecord>,
    #[serde(skip)]
    _staging: tempfile::TempDir,
}

impl InstallPlan {
    pub fn confirmation(&self) -> Value {
        json!(self.install)
    }
}

pub fn plan(
    paths: &RuntimePaths,
    current: &Registry,
    uploads: Vec<Upload>,
) -> Result<InstallPlan, PackageError> {
    if uploads.is_empty() || uploads.len() > MAX_PACKAGES {
        return Err(invalid("请选择 1 至 16 个组件包"));
    }
    if uploads.iter().map(|u| u.files.len()).sum::<usize>() > MAX_FILES {
        return Err(invalid("一次最多导入 1024 个文件"));
    }
    let staging = tempfile::Builder::new()
        .prefix(".install-")
        .tempdir_in(&paths.data_dir)
        .map_err(|e| PackageError::io(&paths.data_dir, e))?;
    let mut result = InstallPlan {
        install: vec![],
        satisfied: BTreeSet::new(),
        optional: BTreeSet::new(),
        records: vec![],
        _staging: staging,
    };
    let mut remaining = MAX_BYTES;
    let mut ids = BTreeSet::new();
    for (i, upload) in uploads.into_iter().enumerate() {
        let root = result._staging.path().join(i.to_string());
        let sha256 = stage(upload, &root, &mut remaining)?;
        let record = load_package(&root, ExtensionSource::User).map_err(|e| invalid(e.message))?;
        let m = &record.manifest;
        validate_path(m.id.as_str())?;
        if !ids.insert(m.id.clone())
            || current.package(&m.id).is_some()
            || paths.user_extensions_dir().join(m.id.as_str()).exists()
        {
            return Err(conflict(format!("{} 重复或已被同名包占用", m.id)));
        }
        m.validate_with_policy(&current.policy.manifest_policy())
            .map_err(|e| PackageError::new(PackageErrorKind::Policy, e.to_string()))?;
        result.install.push(
            json!({"package_id":m.id,"name":m.display.name,"version":m.version,
            "permissions":m.permissions,"sha256":sha256}),
        );
        result.records.push(record);
    }
    let mut records = current.packages.clone();
    records.extend(result.records.iter().cloned());
    let candidate = Registry::from_packages_with_policy(records, vec![], current.policy.clone());
    verify_install(&candidate, &result)?;
    for record in &result.records {
        for dep in &record.manifest.dependencies {
            if current.check_dependency(dep).is_ok() {
                result.satisfied.insert(dep.reference.to_string());
            } else if dep.optional && candidate.check_dependency(dep).is_err() {
                result
                    .optional
                    .insert(format!("{} {}", dep.reference, dep.version.as_str()));
            }
        }
    }
    Ok(result)
}

fn verify_install(candidate: &Registry, plan: &InstallPlan) -> Result<(), PackageError> {
    for p in &plan.records {
        let Some(actual) = candidate.package(&p.manifest.id) else {
            return Err(invalid(
                candidate
                    .load_errors
                    .iter()
                    .map(|e| e.message.clone())
                    .collect::<Vec<_>>()
                    .join("; "),
            ));
        };
        if actual.source != ExtensionSource::User || json!(actual.manifest) != json!(p.manifest) {
            return Err(conflict(format!("{} 安装来源或内容已变化", p.manifest.id)));
        }
        if let Some(error) = candidate
            .load_errors
            .iter()
            .find(|e| e.manifest_path == actual.manifest_path)
        {
            return Err(invalid(error.message.clone()));
        }
    }
    Ok(())
}

/// 已提交的重命名按逆序回退。恢复目录位于发现根之外，永不覆盖用户文件。
fn transaction<T>(
    moves: &[(PathBuf, PathBuf)],
    finish: impl FnOnce() -> Result<T, PackageError>,
) -> Result<T, PackageError> {
    let mut applied = 0;
    let result = (|| {
        for (from, to) in moves {
            if to.symlink_metadata().is_ok() {
                return Err(conflict(format!("目标已存在：{}", to.display())));
            }
            fs::rename(from, to).map_err(|e| PackageError::io(to, e))?;
            applied += 1;
        }
        finish()
    })();
    if let Err(error) = &result {
        let mut failures = vec![];
        for (from, to) in moves[..applied].iter().rev() {
            if let Err(e) = fs::rename(to, from) {
                failures.push(format!("{} → {}：{e}", to.display(), from.display()));
            }
        }
        if !failures.is_empty() {
            return Err(PackageError::new(
                PackageErrorKind::Internal,
                format!("{}；回滚未完成：{}", error.message, failures.join("; ")),
            ));
        }
    }
    result
}

pub fn candidate(
    paths: &RuntimePaths,
    current: &Registry,
    removed: Option<&PackageId>,
) -> Result<Registry, PackageError> {
    let next = Registry::build(paths, &current.policy).map_err(|e| invalid(e.to_string()))?;
    let lost = current
        .packages
        .iter()
        .filter(|p| Some(&p.manifest.id) != removed && next.package(&p.manifest.id).is_none())
        .map(|p| p.manifest.id.to_string())
        .collect::<Vec<_>>();
    if !lost.is_empty()
        || next.load_errors.iter().any(|e| {
            !current
                .load_errors
                .iter()
                .any(|old| old.manifest_path == e.manifest_path && old.message == e.message)
        })
    {
        return Err(invalid(format!(
            "候选状态校验失败，未生效；受影响：{}；{}",
            lost.join(", "),
            next.load_errors
                .iter()
                .map(|e| e.message.clone())
                .collect::<Vec<_>>()
                .join("; ")
        )));
    }
    Ok(next)
}

pub fn install<T>(
    paths: &RuntimePaths,
    current: &Registry,
    plan: InstallPlan,
    confirmation: Option<&Value>,
    publish: impl FnOnce(Registry) -> Result<T, PackageError>,
) -> Result<(Value, T), PackageError> {
    if confirmation != Some(&plan.confirmation()) {
        return Err(conflict(
            "请先预览并确认完整安装计划；计划变更时需要重新确认",
        ));
    }
    let user = paths.user_extensions_dir();
    fs::create_dir_all(&user).map_err(|e| PackageError::io(&user, e))?;
    real_file_type(&user)?;
    let moves: Vec<_> = plan
        .records
        .iter()
        .map(|record| (record.root.clone(), user.join(record.manifest.id.as_str())))
        .collect();
    transaction(&moves, || {
        let next = candidate(paths, current, None)?;
        verify_install(&next, &plan)?;
        let root = &plan.records[0].manifest;
        let info = json!({"installed":true,"package_id":root.id,"version":root.version,"source":"user","root":user.join(root.id.as_str()),"plan":plan});
        Ok((info, publish(next)?))
    })
}

pub fn uninstall<T>(
    paths: &RuntimePaths,
    current: &Registry,
    id: &str,
    publish: impl FnOnce(Registry) -> Result<T, PackageError>,
) -> Result<(Value, T), PackageError> {
    let id = PackageId::parse(id).map_err(|e| invalid(e.to_string()))?;
    validate_path(id.as_str())?;
    let user = paths.user_extensions_dir();
    let target = user.join(id.as_str());
    let not_found = || {
        PackageError::new(
            PackageErrorKind::NotFound,
            format!("未找到可卸载的用户包 {id}"),
        )
    };
    let canonical = target.canonicalize().map_err(|_| not_found())?;
    real_file_type(&user)?;
    if !real_file_type(&target)?.is_dir()
        || canonical.parent() != Some(user.canonicalize().map_err(|_| not_found())?.as_path())
    {
        return Err(PackageError::new(
            PackageErrorKind::BadRequest,
            "只能卸载用户扩展目录下的实际包目录",
        ));
    }
    if current
        .package(&id)
        .is_none_or(|p| p.source != ExtensionSource::User || p.root != canonical)
    {
        return Err(not_found());
    }
    let dependents = current
        .packages
        .iter()
        .filter(|p| {
            p.manifest.id != id
                && p.manifest
                    .dependencies
                    .iter()
                    .any(|d| !d.optional && d.reference.package == id)
        })
        .map(|p| p.manifest.id.to_string())
        .collect::<Vec<_>>();
    if !dependents.is_empty() {
        return Err(conflict(format!(
            "{id} 仍被这些包依赖：{}",
            dependents.join(", ")
        )));
    }
    let preview = Registry::from_packages_with_policy(
        current
            .packages
            .iter()
            .filter(|p| p.manifest.id != id)
            .cloned()
            .collect(),
        vec![],
        current.policy.clone(),
    );
    if !preview.load_errors.is_empty() {
        return Err(conflict(
            preview
                .load_errors
                .iter()
                .map(|e| e.message.clone())
                .collect::<Vec<_>>()
                .join("; "),
        ));
    }
    let saved = paths
        .data_dir
        .join(format!(".uninstalled-{id}-{}", uuid::Uuid::new_v4()));
    transaction(&[(target.clone(), saved.clone())], || {
        let next = candidate(paths, current, Some(&id))?;
        Ok((
            json!({"uninstalled":true,"package_id":id,"removed_path":target,"recovery_path":saved}),
            publish(next)?,
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upload_paths_are_portable_and_confined() {
        for path in [
            "",
            "..",
            ".",
            "../x",
            "/root",
            "a//b",
            "a/../../x",
            r"a\b",
            "D:foo",
            "x:ads",
            "CON.js",
            "com1",
            "aux.",
            "x ",
            "a/.git/config",
            ".env.local",
            "node_modules/x",
        ] {
            assert!(validate_path(path).is_err(), "{path}");
        }
        assert!(validate_path("模块/问候.js").is_ok());
    }

    #[test]
    fn failed_preview_leaves_no_files_or_registration() {
        let dir = tempfile::tempdir().unwrap();
        let paths = RuntimePaths::new(dir.path(), dir.path());
        let registry = Registry::load(&paths);
        for files in [
            json!([]),
            json!([{"path":MANIFEST_FILE,"base64":"!!!"}]),
            json!([{"path":MANIFEST_FILE,"base64":STANDARD.encode("{}")}]),
        ] {
            let upload = serde_json::from_value(json!({"files":files})).unwrap();
            assert!(plan(&paths, &registry, vec![upload]).is_err());
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        }
    }

    #[test]
    fn rollback_keeps_original_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let from = dir.join("source");
        let to = dir.join("target");
        fs::write(&from, b"fixture").unwrap();
        let moves = vec![(from.clone(), to.clone())];
        let result: Result<(), _> = transaction(&moves, || Err(invalid("发布失败")));
        assert!(result.is_err());
        assert_eq!(fs::read(&from).unwrap(), b"fixture");
        assert!(!to.exists());
        let result = transaction(
            &[moves[0].clone(), (dir.join("absent"), dir.join("another"))],
            || Ok(()),
        );
        assert!(result.is_err());
        assert!(from.exists() && !to.exists());
    }
}
