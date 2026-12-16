//! KEMO-FLOW-HEAVY 宿主 Server：HTTP API、工作流持久化、运行调度与事件轮询。
//!
//! Phase 0 范围：
//! - `/api/health`、`/api/contracts/versions`、`/api/schemas/{name}`
//! - 注册包发现/重载：`GET /api/extensions`、`POST /api/extensions/reload`
//! - 工作流 CRUD 与静态校验
//! - 运行创建/查询/事件轮询/取消
//!
//! 运行在后台 `tokio` 任务中执行：`Engine` 发出的事件逐条写入 SQLite，
//! 同时更新 `runs` 与 `node_runs` 投影表；前端用 `since_seq` 增量轮询。

pub mod http;
pub mod packages;

use std::path::PathBuf;

pub use http::{serve, AppState, SharedState};

/// 由命令行/daemon 传入的启动配置。
#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub repo_root: PathBuf,
    pub data_dir: PathBuf,
    pub host: String,
    pub port: u16,
}

impl ServerConfig {
    pub fn new(repo_root: impl Into<PathBuf>) -> Self {
        let repo_root = repo_root.into();
        Self {
            data_dir: repo_root.join("data"),
            repo_root,
            host: "127.0.0.1".to_string(),
            port: 8790,
        }
    }
}
