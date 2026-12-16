//! 运行时错误。

use std::path::PathBuf;

use kemo_contracts::manifest::ManifestError;

/// 运行时错误。
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("I/O 失败（{path}）：{source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("JSON 解析失败：{0}")]
    Json(#[from] serde_json::Error),
    #[error("注册包清单不合法：{0}")]
    Manifest(#[from] ManifestError),
    #[error("{0}")]
    Resource(String),
    #[error("工作流静态校验失败：{0}")]
    InvalidWorkflow(String),
    #[error("未找到：{0}")]
    NotFound(String),
    #[error("执行器失败：{0}")]
    Executor(String),
    #[error("持久化失败：{0}")]
    Store(#[from] rusqlite::Error),
    #[error("资产库失败：{0}")]
    Cas(String),
    #[error("运行已取消")]
    Cancelled,
    #[error("权限不足：注册包 {package} 未声明或不被允许 {permission}")]
    PermissionDenied { package: String, permission: String },
    #[error("运行管理器状态异常：{0}")]
    Engine(String),
}

impl RuntimeError {
    pub fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }

    pub fn not_found(what: impl Into<String>) -> Self {
        Self::NotFound(what.into())
    }
}

pub type Result<T> = std::result::Result<T, RuntimeError>;
