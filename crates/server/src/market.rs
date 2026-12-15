//! 扩展市场（Phase 2 收尾 / Phase 3 前置）：本地市场目录 + 安装 / 卸载。
//!
//! 市场目录是一个 JSON 文件（默认 `<repo>/market/catalog.json`，可用
//! `KEMO_MARKET_CATALOG` 覆盖），列出可安装的注册包及其来源路径。安装即把
//! 目录复制到 `<data_dir>/extensions/<package_id>`（用户安装目录），安装后
//! 重新扫描注册中心；卸载只允许移除用户安装目录下的包，绝不触碰内置扩展。
//!
//! 安全边界：
//! - 清单版本必须与市场目录声明的版本一致；
//! - 来源路径必须是市场目录内的相对路径，拒绝 `..` 与符号链接；
//! - 已存在的同名包不覆盖（409），避免静默替换。

use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use kemo_contracts::ids::PackageId;
use kemo_contracts::manifest::PackageManifest;
use kemo_runtime::registry::Registry;
use kemo_runtime::RuntimePaths;

/// 市场目录文件的环境变量覆盖（相对路径按仓库根解析）。
pub const CATALOG_ENV: &str = "KEMO_MARKET_CATALOG";
/// 默认市场目录：`<repo>/market/catalog.json`。
pub const DEFAULT_CATALOG: &str = "market/catalog.json";

/// 市场目录文件。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogFile {
    #[serde(default)]
    pub schema_version: u32,
    #[serde(default)]
    pub entries: Vec<CatalogEntry>,
}

/// 一条市场条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogEntry {
    #[serde(default)]
    pub id: String,
    pub package_id: String,
    pub version: String,
    #[serde(default)]
    pub display: Value,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub verified: bool,
}

/// 市场错误分类（映射到 HTTP 状态码）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarketErrorKind {
    BadRequest,
    Conflict,
    Invalid,
    Policy,
    NotFound,
    Internal,
}

/// 市场操作错误。
#[derive(Debug, Clone)]
pub struct MarketError {
    pub kind: MarketErrorKind,
    pub message: String,
}

impl MarketError {
    pub(crate) fn new(kind: MarketErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    fn io(path: &Path, error: std::io::Error) -> Self {
        Self::new(
            MarketErrorKind::Internal,
            format!("I/O 失败（{}）：{error}", path.display()),
        )
    }
}

/// 市场目录实际路径。
pub fn catalog_path(paths: &RuntimePaths) -> PathBuf {
    match std::env::var_os(CATALOG_ENV) {
        Some(raw) if !raw.is_empty() => {
            let path = PathBuf::from(raw);
            if path.is_absolute() {
                path
            } else {
                paths.repo_root.join(path)
            }
        }
        _ => paths.repo_root.join(DEFAULT_CATALOG),
    }
}

/// 读取市场目录。
pub fn load_catalog(paths: &RuntimePaths) -> Result<CatalogFile, MarketError> {
    let path = catalog_path(paths);
    let raw = std::fs::read_to_string(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            MarketError::new(
                MarketErrorKind::NotFound,
                format!("未找到市场目录文件：{}", path.display()),
            )
        } else {
            MarketError::io(&path, error)
        }
    })?;
    let catalog: CatalogFile = serde_json::from_str(&raw).map_err(|error| {
        MarketError::new(
            MarketErrorKind::BadRequest,
            format!("市场目录 JSON 不合法：{error}"),
        )
    })?;
    if catalog.schema_version != 1 {
        return Err(MarketError::new(
            MarketErrorKind::BadRequest,
            format!(
                "市场目录 schema_version 必须为 1（当前 {}）",
                catalog.schema_version
            ),
        ));
    }
    Ok(catalog)
}

/// 列出市场条目并标注安装状态。
pub fn market_json(paths: &RuntimePaths, registry: &Registry) -> Result<Value, MarketError> {
    let catalog = load_catalog(paths)?;
    let entries: Vec<Value> = catalog
        .entries
        .iter()
        .map(|entry| {
            let installed = PackageId::parse(entry.package_id.as_str())
                .ok()
                .and_then(|id| registry.package(&id));
            json!({
                "id": entry.id,
                "package_id": entry.package_id,
                "version": entry.version,
                "display": entry.display,
                "description": entry.description,
                "publisher": entry.publisher,
                "permissions": entry.permissions,
                "tags": entry.tags,
                "verified": entry.verified,
                "installed": installed.is_some(),
                "installed_version": installed.map(|record| record.manifest.version.to_string()),
                "source": installed.map(|record| record.source.as_str()),
                "trust": installed.map(|record| record.source.trust_level()),
            })
        })
        .collect();
    Ok(json!({
        "catalog_path": catalog_path(paths).display().to_string(),
        "entries": entries,
    }))
}

fn source_package(
    paths: &RuntimePaths,
    entry: &CatalogEntry,
) -> Result<(PathBuf, PackageManifest), MarketError> {
    let package_id = PackageId::parse(entry.package_id.as_str()).map_err(|error| {
        MarketError::new(
            MarketErrorKind::BadRequest,
            format!("市场条目 package_id 不合法：{error}"),
        )
    })?;

    let catalog_file = catalog_path(paths);
    let catalog_dir = catalog_file.parent().unwrap_or_else(|| Path::new("."));
    let relative = Path::new(entry.path.as_str());
    if entry.path.is_empty()
        || relative.is_absolute()
        || relative.components().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
    {
        return Err(MarketError::new(
            MarketErrorKind::BadRequest,
            format!("市场条目路径必须是市场目录内的相对路径：{}", entry.path),
        ));
    }
    let mut source = catalog_dir.to_path_buf();
    for part in relative.components() {
        source.push(part);
        if source.is_symlink() {
            return Err(invalid("市场源目录不能经过符号链接"));
        }
    }
    let source = std::fs::canonicalize(&source).map_err(|error| {
        MarketError::new(
            MarketErrorKind::BadRequest,
            format!("市场条目源目录不可用（{}）：{error}", source.display()),
        )
    })?;
    let parent = catalog_dir
        .canonicalize()
        .map_err(|e| MarketError::io(catalog_dir, e))?;
    if !source.is_dir()
        || source == parent
        || !source.starts_with(parent)
        || paths.data_dir.starts_with(&source)
    {
        return Err(MarketError::new(
            MarketErrorKind::BadRequest,
            format!("市场条目源路径不是目录：{}", source.display()),
        ));
    }

    // 清单校验：包 ID 与版本必须与市场目录一致，避免安装到非预期包。
    let manifest_path = source.join("kemo.manifest.json");
    if manifest_path.is_symlink() {
        return Err(invalid("市场清单不能是符号链接"));
    }
    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|error| MarketError::io(&manifest_path, error))?;
    let manifest: PackageManifest = serde_json::from_str(&raw).map_err(|error| {
        MarketError::new(
            MarketErrorKind::BadRequest,
            format!("注册包清单不合法（{}）：{error}", manifest_path.display()),
        )
    })?;
    if manifest.id != package_id {
        return Err(MarketError::new(
            MarketErrorKind::BadRequest,
            format!("清单包 ID {} 与市场条目 {} 不一致", manifest.id, package_id),
        ));
    }
    if manifest.version.to_string() != entry.version {
        return Err(MarketError::new(
            MarketErrorKind::BadRequest,
            format!(
                "清单版本 {} 与市场条目声明 {} 不一致",
                manifest.version, entry.version
            ),
        ));
    }

    manifest.validate().map_err(|e| invalid(e.to_string()))?;
    Ok((source, manifest))
}

use kemo_runtime::discovery::{load_package, ExtensionSource, PackageRecord};
use std::collections::BTreeSet;
use std::fs::{self, File};

fn invalid(message: impl Into<String>) -> MarketError {
    MarketError::new(MarketErrorKind::Invalid, message)
}
fn conflict(message: impl Into<String>) -> MarketError {
    MarketError::new(MarketErrorKind::Conflict, message)
}

/// 服务持有写租约；离线 CLI 不能与另一个宿主同时修改同一扩展目录。
pub fn lease(paths: &RuntimePaths, exclusive: bool) -> Result<File, MarketError> {
    fs::create_dir_all(&paths.data_dir).map_err(|e| MarketError::io(&paths.data_dir, e))?;
    let path = paths.data_dir.join(".registry.lock");
    let file = File::options()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|e| MarketError::io(&path, e))?;
    if exclusive {
        fs2::FileExt::try_lock_exclusive(&file)
    } else {
        fs2::FileExt::try_lock_shared(&file)
    }
    .map_err(|e| conflict(format!("数据目录已被占用，请使用运行中宿主的 API：{e}")))?;
    Ok(file)
}

#[derive(Debug, Serialize)]
pub struct InstallPlan {
    pub install: Vec<Value>,
    pub satisfied: BTreeSet<String>,
    pub optional: BTreeSet<String>,
    #[serde(skip)]
    records: Vec<PackageRecord>,
}

impl InstallPlan {
    pub fn confirmation(&self) -> Value {
        json!(self.install)
    }
}

pub fn plan(
    paths: &RuntimePaths,
    current: &Registry,
    entry_id: &str,
) -> Result<InstallPlan, MarketError> {
    let catalog = load_catalog(paths)?;
    let root = catalog
        .entries
        .iter()
        .find(|e| e.id == entry_id || e.package_id == entry_id)
        .ok_or_else(|| {
            MarketError::new(MarketErrorKind::NotFound, format!("找不到条目 {entry_id}"))
        })?;
    let mut result = InstallPlan {
        install: vec![],
        satisfied: BTreeSet::new(),
        optional: BTreeSet::new(),
        records: vec![],
    };
    let mut pending = vec![root];
    let mut selected = BTreeSet::new();
    while let Some(entry) = pending.pop() {
        if !selected.insert(&entry.package_id) {
            continue;
        }
        let (source, m) = source_package(paths, entry)?;
        if current.package(&m.id).is_some()
            || paths.user_extensions_dir().join(m.id.as_str()).exists()
        {
            return Err(conflict(format!("{} 已安装或被同名包占用", m.id)));
        }
        m.validate_with_policy(&current.policy.manifest_policy())
            .map_err(|e| MarketError::new(MarketErrorKind::Policy, e.to_string()))?;
        for dep in &m.dependencies {
            let id = &dep.reference.package;
            if id == &m.id {
                continue;
            }
            if current.check_dependency(dep).is_ok() {
                result.satisfied.insert(dep.reference.to_string());
            } else if dep.optional {
                result
                    .optional
                    .insert(format!("{} {}", dep.reference, dep.version.as_str()));
            } else if current.package(id).is_some() {
                return Err(conflict(current.check_dependency(dep).unwrap_err()));
            } else {
                let next = catalog
                    .entries
                    .iter()
                    .find(|e| {
                        e.package_id == id.as_str()
                            && kemo_contracts::SemVer::parse(&e.version)
                                .is_ok_and(|v| dep.version.matches(&v))
                    })
                    .ok_or_else(|| {
                        conflict(format!(
                            "{} → {}：市场缺少兼容版本 {}",
                            m.id,
                            dep.reference,
                            dep.version.as_str()
                        ))
                    })?;
                pending.push(next);
            }
        }
        let record =
            load_package(&source, ExtensionSource::User).map_err(|e| invalid(e.message))?;
        result.install.push(json!({"id":entry.id,"package_id":m.id,"version":m.version,"permissions":m.permissions}));
        result.records.push(record);
    }
    let mut records = current.packages.clone();
    records.extend(result.records.iter().cloned());
    let candidate = Registry::from_packages_with_policy(records, vec![], current.policy.clone());
    verify_install(&candidate, &result)?;
    Ok(result)
}

fn verify_install(candidate: &Registry, plan: &InstallPlan) -> Result<(), MarketError> {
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
    finish: impl FnOnce() -> Result<T, MarketError>,
) -> Result<T, MarketError> {
    let mut applied = 0;
    let result = (|| {
        for (from, to) in moves {
            if to.exists() {
                return Err(conflict(format!("目标已存在：{}", to.display())));
            }
            fs::rename(from, to).map_err(|e| MarketError::io(to, e))?;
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
            return Err(MarketError::new(
                MarketErrorKind::Internal,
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
) -> Result<Registry, MarketError> {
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
    publish: impl FnOnce(Registry) -> Result<T, MarketError>,
) -> Result<(Value, T), MarketError> {
    if (plan.records.len() > 1 || confirmation.is_some())
        && confirmation != Some(&plan.confirmation())
    {
        return Err(conflict(
            "请先预览并确认完整安装计划；计划变更时需要重新确认",
        ));
    }
    let user = paths.user_extensions_dir();
    fs::create_dir_all(&user).map_err(|e| MarketError::io(&user, e))?;
    let staging = paths
        .data_dir
        .join(format!(".install-{}", uuid::Uuid::new_v4()));
    let mut moves = vec![];
    for record in &plan.records {
        let id = record.manifest.id.as_str();
        let staged = staging.join(id);
        copy_tree(&record.root, &staged)?;
        moves.push((staged, user.join(id)));
    }
    transaction(&moves, || {
        let next = candidate(paths, current, None)?;
        verify_install(&next, &plan)?;
        let root = &plan.records[0].manifest;
        let info = json!({"installed":true,"entry_id":plan.install[0]["id"],"package_id":root.id,"version":root.version,"source":"user","root":user.join(root.id.as_str()),"plan":plan});
        Ok((info, publish(next)?))
    })
}

pub fn uninstall<T>(
    paths: &RuntimePaths,
    current: &Registry,
    id: &str,
    publish: impl FnOnce(Registry) -> Result<T, MarketError>,
) -> Result<(Value, T), MarketError> {
    let id = PackageId::parse(id).map_err(|e| invalid(e.to_string()))?;
    let user = paths.user_extensions_dir();
    let target = user.join(id.as_str());
    let not_found = || {
        MarketError::new(
            MarketErrorKind::NotFound,
            format!("未找到可卸载的用户包 {id}"),
        )
    };
    let canonical = target.canonicalize().map_err(|_| not_found())?;
    if target.is_symlink()
        || canonical.parent() != Some(user.canonicalize().map_err(|_| not_found())?.as_path())
    {
        return Err(MarketError::new(
            MarketErrorKind::BadRequest,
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

/// 递归复制目录；拒绝符号链接与特殊文件。
fn copy_tree(source: &Path, target: &Path) -> Result<(), MarketError> {
    std::fs::create_dir_all(target).map_err(|error| MarketError::io(target, error))?;
    let entries = std::fs::read_dir(source).map_err(|error| MarketError::io(source, error))?;
    for entry in entries {
        let entry = entry.map_err(|error| MarketError::io(source, error))?;
        let file_type = entry
            .file_type()
            .map_err(|error| MarketError::io(&entry.path(), error))?;
        if file_type.is_symlink() {
            return Err(MarketError::new(
                MarketErrorKind::BadRequest,
                format!("市场包不允许符号链接：{}", entry.path().display()),
            ));
        }
        let from = entry.path();
        let to = target.join(entry.file_name());
        if file_type.is_dir() {
            copy_tree(&from, &to)?;
        } else if file_type.is_file() {
            std::fs::copy(&from, &to).map_err(|error| MarketError::io(&to, error))?;
        } else {
            return Err(MarketError::new(
                MarketErrorKind::BadRequest,
                format!("市场包含不支持的文件类型：{}", from.display()),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_keeps_original_files() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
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
