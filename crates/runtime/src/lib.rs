//! KEMO-FLOW-HEAVY 核心运行时。
//!
//! 本 crate 提供框架的“小内核”：扩展发现与注册、工作流静态校验、带边界的图调度、
//! SQLite 持久化、内容寻址资产库（CAS）以及执行器进程协议管理。
//! 前端、Tauri 外壳和第三方扩展都通过 HTTP/事件协议访问它，不直接依赖内部类型。

pub mod cache;
pub mod cas;
pub mod config;
pub mod discovery;
pub mod engine;
pub mod error;
pub mod executor;
pub mod gateway_catalog;
pub mod gateway_policy;
pub mod persistence;
pub mod registry;
pub mod scheduler;
pub mod workflow;

pub use config::{AppConfig, ConfigError, ConfigSource};
pub use error::{Result, RuntimeError};
pub use gateway_policy::{GatewayPolicyConfig, GatewayPolicyError};

use std::path::{Path, PathBuf};

/// 传给解释器的脚本入口使用普通绝对路径。
/// Windows canonicalize 返回的 `\\?\` 前缀会被部分 Node 入口误解析为 UNC。
pub fn interpreter_entry_path(entry: &Path) -> String {
    let path = entry.to_string_lossy();
    path.strip_prefix(r"\\?\")
        .unwrap_or(path.as_ref())
        .to_owned()
}

/// 框架版本（由 workspace 统一）。
pub const FRAMEWORK_VERSION: &str = env!("CARGO_PKG_VERSION");

/// 运行时目录布局。
///
/// 源码目录与运行数据目录严格分离：SQLite、工作区、CAS、用户扩展都位于 `data_dir`。
#[derive(Debug, Clone)]
pub struct RuntimePaths {
    /// 仓库根（内置扩展与 schema 所在处）；测试/嵌入时可指向任意目录。
    pub repo_root: PathBuf,
    /// 应用数据目录。
    pub data_dir: PathBuf,
    /// 开发态扩展路径。
    pub dev_extension_paths: Vec<PathBuf>,
}

impl RuntimePaths {
    pub fn new(repo_root: impl AsRef<Path>, data_dir: impl AsRef<Path>) -> Self {
        let _ = std::fs::create_dir_all(data_dir.as_ref());
        let root = repo_root.as_ref();
        let paths = std::env::var_os("KEMO_EXTENSION_PATHS")
            .map(|v| {
                std::env::split_paths(&v)
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(|p| root.join(p))
                    .collect()
            })
            .unwrap_or_default();
        Self::build(root, data_dir.as_ref(), paths)
    }

    pub fn from_config(repo_root: impl AsRef<Path>, config: &AppConfig) -> Self {
        Self::build(
            repo_root.as_ref(),
            &config.server.data_dir,
            config.runtime.extension_paths.clone(),
        )
    }

    pub fn for_desktop(config: &AppConfig) -> Self {
        Self::build(
            &config.repo_root,
            &config.desktop.data_dir,
            config.runtime.extension_paths.clone(),
        )
    }

    fn build(root: &Path, data: &Path, dev_extension_paths: Vec<PathBuf>) -> Self {
        // 执行器的 cwd 不同于宿主，所有数据路径都必须是绝对路径。
        Self {
            repo_root: std::fs::canonicalize(root).unwrap_or_else(|_| root.to_owned()),
            data_dir: std::fs::canonicalize(data).unwrap_or_else(|_| data.to_owned()),
            dev_extension_paths,
        }
    }

    pub fn workflows_dir(&self) -> PathBuf {
        self.data_dir.join("workflows")
    }

    pub fn workspaces_dir(&self) -> PathBuf {
        self.data_dir.join("workspaces")
    }

    pub fn cas_dir(&self) -> PathBuf {
        self.data_dir.join("cas")
    }

    pub fn database_path(&self) -> PathBuf {
        self.data_dir.join("kemo.db")
    }

    pub fn builtin_extensions_dir(&self) -> PathBuf {
        self.repo_root.join("extensions").join("builtin")
    }

    pub fn user_extensions_dir(&self) -> PathBuf {
        self.data_dir.join("extensions")
    }

    /// 扩展扫描顺序（优先级从高到低）：开发路径 → 用户安装 → 内置。
    pub fn extension_roots(&self) -> Vec<discovery::ExtensionRoot> {
        let mut roots: Vec<discovery::ExtensionRoot> = self
            .dev_extension_paths
            .iter()
            .cloned()
            .map(|path| discovery::ExtensionRoot {
                path,
                source: discovery::ExtensionSource::Dev,
            })
            .collect();
        roots.push(discovery::ExtensionRoot {
            path: self.user_extensions_dir(),
            source: discovery::ExtensionSource::User,
        });
        roots.push(discovery::ExtensionRoot {
            path: self.repo_root.join("extensions"),
            source: discovery::ExtensionSource::Builtin,
        });
        roots.push(discovery::ExtensionRoot {
            path: self.builtin_extensions_dir(),
            source: discovery::ExtensionSource::Builtin,
        });
        roots
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_paths_are_absolute_even_when_relative() {
        let data_dir = std::env::temp_dir().join(format!("kemo-path-test-{}", std::process::id()));
        let paths = RuntimePaths::new(".", &data_dir);
        assert!(paths.repo_root.is_absolute(), "repo_root 必须是绝对路径");
        assert!(paths.data_dir.is_absolute(), "data_dir 必须是绝对路径");
        let _ = std::fs::remove_dir_all(&data_dir);
    }
}
