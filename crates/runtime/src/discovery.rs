//! 扩展发现：只读取清单，不执行扩展代码。

use std::path::{Path, PathBuf};

use kemo_contracts::manifest::PackageManifest;

use crate::error::RuntimeError;

/// 清单文件名（位于扩展包根目录）。
pub const MANIFEST_FILE: &str = "kemo.manifest.json";

/// 扩展来源/信任层。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ExtensionSource {
    /// `KEMO_EXTENSION_PATHS` 指向的开发目录。
    Dev,
    /// 应用数据目录下的用户安装扩展。
    User,
    /// 随框架分发的内置扩展。
    Builtin,
}

impl ExtensionSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::User => "user",
            Self::Builtin => "builtin",
        }
    }

    /// 权限裁决使用的信任层（声明 ≠ 授权）。
    pub fn trust_level(self) -> &'static str {
        match self {
            Self::Dev => "development",
            Self::User => "user",
            Self::Builtin => "builtin",
        }
    }
}

/// 一个扩展扫描根。
#[derive(Debug, Clone)]
pub struct ExtensionRoot {
    pub path: PathBuf,
    pub source: ExtensionSource,
}

/// 已发现的注册包（清单已解析并通过语义校验）。
#[derive(Debug, Clone)]
pub struct PackageRecord {
    pub manifest: PackageManifest,
    pub manifest_path: PathBuf,
    pub root: PathBuf,
    pub source: ExtensionSource,
    pub warnings: Vec<String>,
}

/// 单个包加载失败（不阻断其它包）。
#[derive(Debug, Clone)]
pub struct PackageLoadError {
    pub manifest_path: PathBuf,
    pub message: String,
}

/// 读取并校验单个包目录。
pub fn load_package(
    root: &Path,
    source: ExtensionSource,
) -> Result<PackageRecord, PackageLoadError> {
    // 统一为绝对路径：执行器的 cwd 与入口参数都基于包根，相对路径会在子进程中二次解析。
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let manifest_path = root.join(MANIFEST_FILE);
    let raw = std::fs::read_to_string(&manifest_path).map_err(|error| PackageLoadError {
        manifest_path: manifest_path.clone(),
        message: format!("读取清单失败：{error}"),
    })?;
    let manifest = PackageManifest::from_json_str(&raw).map_err(|error| PackageLoadError {
        manifest_path: manifest_path.clone(),
        message: format!("清单解析失败：{error}"),
    })?;
    let warnings = manifest
        .validate()
        .map_err(|error| PackageLoadError {
            manifest_path: manifest_path.clone(),
            message: format!("清单校验失败：{error}"),
        })?
        .into_iter()
        .map(|warning| match &warning.contribution {
            Some(contribution) => format!("[{contribution}] {}", warning.message),
            None => warning.message,
        })
        .collect();
    Ok(PackageRecord {
        manifest,
        manifest_path,
        root: root.to_path_buf(),
        source,
        warnings,
    })
}

fn manifest_dirs(path: &Path) -> Vec<PathBuf> {
    if path.join(MANIFEST_FILE).is_file() {
        return vec![path.to_path_buf()];
    }
    let Ok(entries) = std::fs::read_dir(path) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(std::result::Result::ok)
        .map(|entry| entry.path())
        .filter(|candidate| candidate.is_dir() && candidate.join(MANIFEST_FILE).is_file())
        .collect();
    dirs.sort();
    dirs
}

/// 扫描所有根，返回（成功包，失败记录）。同名包由注册中心去重。
pub fn discover_packages(roots: &[ExtensionRoot]) -> (Vec<PackageRecord>, Vec<PackageLoadError>) {
    let mut packages = Vec::new();
    let mut errors = Vec::new();
    for root in roots {
        if !root.path.is_dir() {
            continue;
        }
        for dir in manifest_dirs(&root.path) {
            match load_package(&dir, root.source) {
                Ok(record) => packages.push(record),
                Err(error) => errors.push(error),
            }
        }
    }
    (packages, errors)
}

/// 路径规范化后的读取（供测试与 CLI 使用）。
pub fn read_manifest_raw(path: &Path) -> Result<String, RuntimeError> {
    std::fs::read_to_string(path).map_err(|error| RuntimeError::io(path, error))
}
