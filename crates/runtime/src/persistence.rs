//! SQLite 持久化：工作流定义、运行记录、节点执行记录与运行事件流。
//!
//! 事件表是运行状态的事实源；`runs.state` 与 `node_runs.state` 是便于查询的投影。
//! 连接按调用方持有（每个 HTTP 请求/每个后台任务一个连接），SQLite WAL 允许多读者单写者。

mod recovery;
mod reliability;
pub mod resources;
pub mod timers;
pub use recovery::Recovery;

use std::path::Path;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

use kemo_contracts::events::{Envelope, EventType, NodeState, RunState};
use kemo_contracts::ids::OpaqueId;

use crate::cache::CachedNodeOutput;
use crate::error::{Result, RuntimeError};
use crate::workflow::WorkflowDocument;

/// 显式区分整次运行与单个文件，避免漏传 seq 时误操作整个文件夹。
#[derive(Debug, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ArtifactTarget {
    File {
        workflow_id: String,
        run_id: String,
        seq: u64,
    },
    Run {
        workflow_id: String,
        run_id: String,
    },
}

/// 当前时间（RFC 3339，UTC，毫秒）。
pub fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// 工作流摘要。
#[derive(Debug, Clone, Serialize)]
pub struct WorkflowSummary {
    pub id: String,
    pub name: String,
    pub revision: u64,
    pub node_count: usize,
    pub edge_count: usize,
    pub updated_at: String,
}

/// 运行记录。
#[derive(Debug, Clone)]
pub struct RunRecord {
    pub run_id: OpaqueId,
    pub workflow_id: String,
    pub workflow_revision: u64,
    pub state: RunState,
    pub created_at: String,
    pub updated_at: String,
    pub error: Option<Value>,
    pub snapshot: Option<Value>,
}

/// 运行摘要。
#[derive(Debug, Clone, Serialize)]
pub struct RunSummary {
    pub run_id: OpaqueId,
    pub workflow_id: String,
    pub workflow_revision: u64,
    pub state: RunState,
    pub created_at: String,
    pub updated_at: String,
}

/// 节点执行记录。
#[derive(Debug, Clone)]
pub struct NodeRunRecord {
    pub run_id: OpaqueId,
    pub node_id: String,
    pub execution_id: OpaqueId,
    pub attempt: u32,
    pub state: NodeState,
    pub inputs: Option<Value>,
    pub outputs: Option<Value>,
    pub error: Option<Value>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

/// 资产库记录：内容寻址存储在 CAS，这里只保存元数据与来源。
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AssetRecord {
    pub asset_id: String,
    pub sha256: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    pub size_bytes: u64,
    pub source: String,
    pub created_at: String,
}

/// 存储句柄。
#[derive(Debug)]
pub struct Store {
    conn: Connection,
}

impl Store {
    /// 打开（或创建）数据库并完成迁移。
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| RuntimeError::io(parent, error))?;
        }
        let conn = Connection::open(path).map_err(RuntimeError::Store)?;
        let store = Self { conn };
        store.configure()?;
        store.migrate()?;
        Ok(store)
    }

    /// 内存数据库（测试/预览用）。
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().map_err(RuntimeError::Store)?;
        let store = Self { conn };
        store.configure()?;
        store.migrate()?;
        Ok(store)
    }

    fn configure(&self) -> Result<()> {
        self.conn
            .pragma_update(None, "journal_mode", "WAL")
            .map_err(RuntimeError::Store)?;
        self.conn
            .pragma_update(None, "foreign_keys", "ON")
            .map_err(RuntimeError::Store)?;
        self.conn
            .busy_timeout(std::time::Duration::from_millis(5000))
            .map_err(RuntimeError::Store)?;
        Ok(())
    }

    fn migrate(&self) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute_batch(
            "
                CREATE TABLE IF NOT EXISTS workflows (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    document_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS workflow_resources (
                    id TEXT PRIMARY KEY,
                    workflow_id TEXT UNIQUE REFERENCES workflows(id) ON DELETE CASCADE,
                    folder_name TEXT,
                    parent_id TEXT REFERENCES workflow_resources(id),
                    original_parent TEXT,
                    trash_root TEXT,
                    deleted_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    CHECK ((workflow_id IS NULL AND folder_name IS NOT NULL)
                        OR (workflow_id IS NOT NULL AND id = workflow_id AND folder_name IS NULL))
                );
                CREATE INDEX IF NOT EXISTS idx_resources_parent ON workflow_resources(parent_id);
                CREATE TRIGGER IF NOT EXISTS resource_after_insert AFTER INSERT ON workflows
                BEGIN
                    INSERT INTO workflow_resources(id,workflow_id,created_at,updated_at)
                    VALUES(new.id,new.id,new.created_at,new.updated_at);
                END;
                INSERT INTO workflow_resources(id,workflow_id,created_at,updated_at)
                    SELECT id,id,created_at,updated_at FROM workflows w
                    WHERE NOT EXISTS(SELECT 1 FROM workflow_resources r WHERE r.workflow_id=w.id);

                CREATE TABLE IF NOT EXISTS workflow_timers (
                    workflow_id TEXT PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
                    spec TEXT NOT NULL,
                    next_at INTEGER,
                    last_run TEXT,
                    notice TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_timers_next ON workflow_timers(next_at);
                CREATE TABLE IF NOT EXISTS runs (
                    run_id TEXT PRIMARY KEY,
                    workflow_id TEXT NOT NULL,
                    workflow_revision INTEGER NOT NULL,
                    snapshot_json TEXT,
                    state TEXT NOT NULL,
                    error_json TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS run_recovery (
                    parent_id TEXT PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE,
                    child_id TEXT UNIQUE REFERENCES runs(run_id),
                    reason TEXT
                );

                CREATE TABLE IF NOT EXISTS node_runs (
                    run_id TEXT NOT NULL,
                    node_id TEXT NOT NULL,
                    execution_id TEXT NOT NULL,
                    attempt INTEGER NOT NULL,
                    state TEXT NOT NULL,
                    inputs_json TEXT,
                    outputs_json TEXT,
                    error_json TEXT,
                    started_at TEXT,
                    finished_at TEXT,
                    PRIMARY KEY (run_id, node_id, attempt)
                );

                CREATE TABLE IF NOT EXISTS events (
                    run_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    event_json TEXT NOT NULL,
                    PRIMARY KEY (run_id, seq)
                );

                CREATE TABLE IF NOT EXISTS artifact_trash (
                    run_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    PRIMARY KEY (run_id, seq),
                    FOREIGN KEY (run_id, seq) REFERENCES events(run_id, seq) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS node_cache (
                    cache_key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS assets (
                    asset_id TEXT PRIMARY KEY,
                    sha256 TEXT NOT NULL,
                    mime_type TEXT NOT NULL,
                    file_name TEXT,
                    size_bytes INTEGER NOT NULL,
                    source TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_runs_workflow ON runs(workflow_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_assets_created ON assets(created_at DESC);
                ",
        )
        .map_err(RuntimeError::Store)?;
        tx.execute_batch(reliability::SCHEMA)?;
        tx.commit()?;
        Ok(())
    }

    // ---- 工作流 -----------------------------------------------------------

    /// 保存工作流：revision 自增（首次为 1），返回新的 revision。
    pub fn save_workflow(&self, document: &mut WorkflowDocument) -> Result<u64> {
        if self.conn.is_autocommit() {
            return self.transaction(|| self.save_workflow(document));
        }
        let existing: Option<(u64, bool)> = self
            .conn
            .query_row(
                "SELECT w.revision,r.trash_root IS NOT NULL FROM workflows w
                 JOIN workflow_resources r ON r.workflow_id=w.id WHERE w.id=?1",
                params![document.id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(RuntimeError::Store)?;
        let now = now_rfc3339();
        let revision = match existing {
            Some((_, true)) => {
                return Err(RuntimeError::Resource(
                    "工作流已移入回收站，请先恢复".into(),
                ))
            }
            Some((value, false)) => value + 1,
            None => 1,
        };
        document.revision = revision;
        document.updated_at = Some(now.clone());
        if document.created_at.is_none() {
            document.created_at = Some(now.clone());
        }
        let document_json = serde_json::to_string(document)?;
        let created_at = document.created_at.clone().unwrap_or_else(|| now.clone());
        self.conn
            .execute(
                "INSERT INTO workflows (id, name, revision, document_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    revision = excluded.revision,
                    document_json = excluded.document_json,
                    updated_at = excluded.updated_at",
                params![
                    document.id,
                    document.name,
                    revision,
                    document_json,
                    created_at,
                    now
                ],
            )
            .map_err(RuntimeError::Store)?;
        self.sync_timer(document)?;
        Ok(revision)
    }

    pub fn workflow(&self, id: &str) -> Result<Option<WorkflowDocument>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT document_json FROM workflows w JOIN workflow_resources r ON w.id=r.workflow_id WHERE w.id = ?1 AND r.trash_root IS NULL",
                params![id],
                |row| row.get(0),
            )
            .optional()
            .map_err(RuntimeError::Store)?;
        match raw {
            Some(json) => Ok(Some(serde_json::from_str(&json)?)),
            None => Ok(None),
        }
    }

    pub fn list_workflows(&self) -> Result<Vec<WorkflowSummary>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT w.id, w.name, w.revision, w.document_json, w.updated_at FROM workflows w JOIN workflow_resources r ON w.id=r.workflow_id WHERE r.trash_root IS NULL ORDER BY w.updated_at DESC, w.id",
            )
            .map_err(RuntimeError::Store)?;
        let rows = statement
            .query_map([], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                let revision: u64 = row.get(2)?;
                let document_json: String = row.get(3)?;
                let updated_at: String = row.get(4)?;
                Ok((id, name, revision, document_json, updated_at))
            })
            .map_err(RuntimeError::Store)?;
        let mut summaries = Vec::new();
        for row in rows {
            let (id, name, revision, document_json, updated_at) =
                row.map_err(RuntimeError::Store)?;
            let (node_count, edge_count) = serde_json::from_str::<WorkflowDocument>(&document_json)
                .map(|document| (document.nodes.len(), document.edges.len()))
                .unwrap_or((0, 0));
            summaries.push(WorkflowSummary {
                id,
                name,
                revision,
                node_count,
                edge_count,
                updated_at,
            });
        }
        Ok(summaries)
    }

    pub fn delete_workflow(&self, id: &str) -> Result<bool> {
        if self.workflow(id)?.is_none() {
            return Ok(false);
        }
        self.edit_resources(resources::ResourceEdit::Trash {
            ids: vec![id.into()],
            expected: vec![id.into()],
        })?;
        Ok(true)
    }

    // ---- 运行 -------------------------------------------------------------

    pub fn create_run(
        &self,
        run_id: &OpaqueId,
        workflow: &WorkflowDocument,
        state: RunState,
        snapshot: Option<&Value>,
    ) -> Result<()> {
        let now = now_rfc3339();
        let snapshot_json = match snapshot {
            Some(value) => Some(serde_json::to_string(value)?),
            None => None,
        };
        self.conn
            .execute(
                "INSERT INTO runs (run_id, workflow_id, workflow_revision, snapshot_json, state, error_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?6)",
                params![
                    run_id.as_str(),
                    workflow.id,
                    workflow.revision,
                    snapshot_json,
                    state.as_str(),
                    now
                ],
            )
            .map_err(RuntimeError::Store)?;
        Ok(())
    }

    pub fn set_run_state(
        &self,
        run_id: &OpaqueId,
        state: RunState,
        error: Option<&Value>,
    ) -> Result<()> {
        let now = now_rfc3339();
        let error_json = match error {
            Some(value) => Some(serde_json::to_string(value)?),
            None => None,
        };
        self.conn
            .execute(
                "UPDATE runs SET state = ?2, error_json = COALESCE(?3, error_json), updated_at = ?4
                 WHERE run_id = ?1 AND NOT (state = 'cancelling' AND ?2 IN ('running','waiting_interaction','paused'))",
                params![run_id.as_str(), state.as_str(), error_json, now],
            )
            .map_err(RuntimeError::Store)?;
        Ok(())
    }

    pub fn run(&self, run_id: &str) -> Result<Option<RunRecord>> {
        let row = self
            .conn
            .query_row(
                "SELECT run_id, workflow_id, workflow_revision, snapshot_json, state, error_json, created_at, updated_at
                 FROM runs WHERE run_id = ?1",
                params![run_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, u64>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, Option<String>>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                    ))
                },
            )
            .optional()
            .map_err(RuntimeError::Store)?;
        let Some((
            run_id_raw,
            workflow_id,
            workflow_revision,
            snapshot_json,
            state,
            error_json,
            created_at,
            updated_at,
        )) = row
        else {
            return Ok(None);
        };
        Ok(Some(RunRecord {
            run_id: run_id_raw
                .parse()
                .map_err(|_| RuntimeError::Engine("运行 ID 不合法".into()))?,
            workflow_id,
            workflow_revision,
            state: state_from_str(&state),
            created_at,
            updated_at,
            error: error_json.and_then(|raw| serde_json::from_str(raw.as_str()).ok()),
            snapshot: snapshot_json.and_then(|raw| serde_json::from_str(raw.as_str()).ok()),
        }))
    }

    pub fn list_runs(&self, limit: u32) -> Result<Vec<RunSummary>> {
        self.list_workflow_runs(None, limit)
    }

    pub fn list_workflow_runs(
        &self,
        workflow_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<RunSummary>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT run_id, workflow_id, workflow_revision, state, created_at, updated_at
                 FROM runs WHERE ?2 IS NULL OR workflow_id = ?2 ORDER BY created_at DESC, run_id DESC LIMIT ?1",
            )
            .map_err(RuntimeError::Store)?;
        let rows = statement
            .query_map(params![limit, workflow_id], |row| {
                Ok(RunSummary {
                    run_id: row
                        .get::<_, String>(0)?
                        .parse()
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    workflow_id: row.get(1)?,
                    workflow_revision: row.get(2)?,
                    state: state_from_str(&row.get::<_, String>(3)?),
                    created_at: row.get(4)?,
                    updated_at: row.get(5)?,
                })
            })
            .map_err(RuntimeError::Store)?;
        let mut summaries = Vec::new();
        for row in rows {
            let mut summary = row.map_err(RuntimeError::Store)?;
            summary.run_id = summary
                .run_id
                .as_str()
                .parse()
                .map_err(|_| RuntimeError::Engine("运行 ID 不合法".into()))?;
            summaries.push(summary);
        }
        Ok(summaries)
    }

    // ---- 节点执行 ---------------------------------------------------------

    pub fn upsert_node_run(&self, record: &NodeRunRecord) -> Result<()> {
        let inputs_json = record
            .inputs
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let outputs_json = record
            .outputs
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let error_json = record
            .error
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let changed=self.conn
            .execute(
                "INSERT INTO node_runs (run_id, node_id, execution_id, attempt, state, inputs_json, outputs_json, error_json, started_at, finished_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(run_id, node_id, attempt) DO UPDATE SET
                    state = excluded.state,
                    inputs_json = COALESCE(excluded.inputs_json, node_runs.inputs_json),
                    outputs_json = COALESCE(excluded.outputs_json, node_runs.outputs_json),
                    error_json = COALESCE(excluded.error_json, node_runs.error_json),
                    started_at = COALESCE(excluded.started_at, node_runs.started_at),
                    finished_at = COALESCE(excluded.finished_at, node_runs.finished_at) WHERE node_runs.execution_id=excluded.execution_id",
                params![
                    record.run_id.as_str(),
                    record.node_id,
                    record.execution_id.as_str(),
                    record.attempt,
                    record.state.as_str(),
                    inputs_json,
                    outputs_json,
                    error_json,
                    record.started_at,
                    record.finished_at
                ],
            )
            .map_err(RuntimeError::Store)?;
        if changed != 1 {
            return Err(RuntimeError::Engine("同一尝试的执行身份冲突".into()));
        }
        Ok(())
    }

    pub fn update_execution(&self, event: &Envelope, state: NodeState) -> Result<()> {
        let (Some(id), Some(ex)) = (&event.node_id, &event.execution_id) else {
            return Ok(());
        };
        let finished = matches!(state, NodeState::Failed | NodeState::Cancelled);
        self.conn.execute("UPDATE node_runs SET state=?4, error_json=COALESCE(?5,error_json), finished_at=COALESCE(?6,finished_at)
            WHERE run_id=?1 AND node_id=?2 AND execution_id=?3",
            params![event.run_id.as_str(),id.as_str(),ex.as_str(),state.as_str(),event.payload.get("error").map(Value::to_string),finished.then_some(&event.ts)])?;
        Ok(())
    }

    /// 对外投影和恢复都只读最新尝试；旧尝试保留用于对账。
    pub fn node_runs(&self, run_id: &OpaqueId) -> Result<Vec<NodeRunRecord>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT run_id, node_id, execution_id, attempt, state, inputs_json, outputs_json, error_json, started_at, finished_at
                 FROM node_runs n WHERE run_id = ?1 AND attempt=(SELECT MAX(x.attempt) FROM node_runs x WHERE x.run_id=n.run_id AND x.node_id=n.node_id) ORDER BY started_at, node_id, attempt",
            )
            .map_err(RuntimeError::Store)?;
        let rows = statement
            .query_map(params![run_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, u32>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                ))
            })
            .map_err(RuntimeError::Store)?;
        let mut records = Vec::new();
        for row in rows {
            let (
                run_id_raw,
                node_id,
                execution_id,
                attempt,
                state,
                inputs_json,
                outputs_json,
                error_json,
                started_at,
                finished_at,
            ) = row.map_err(RuntimeError::Store)?;
            records.push(NodeRunRecord {
                run_id: run_id_raw
                    .parse()
                    .map_err(|_| RuntimeError::Engine("运行 ID 不合法".into()))?,
                node_id,
                execution_id: execution_id
                    .parse()
                    .map_err(|_| RuntimeError::Engine("执行 ID 不合法".into()))?,
                attempt,
                state: node_state_from_str(&state),
                inputs: inputs_json.and_then(|raw| serde_json::from_str(raw.as_str()).ok()),
                outputs: outputs_json.and_then(|raw| serde_json::from_str(raw.as_str()).ok()),
                error: error_json.and_then(|raw| serde_json::from_str(raw.as_str()).ok()),
                started_at,
                finished_at,
            });
        }
        Ok(records)
    }

    // ---- 事件 -------------------------------------------------------------

    /// 追加一条事件；`seq` 冲突视为重复写入并忽略（便于重试）。
    pub fn append_event(&self, envelope: &Envelope) -> Result<bool> {
        let event_json = serde_json::to_string(envelope)?;
        let affected = self
            .conn
            .execute(
                "INSERT OR IGNORE INTO events (run_id, seq, event_json) VALUES (?1, ?2, ?3)",
                params![envelope.run_id.as_str(), envelope.seq, event_json],
            )
            .map_err(RuntimeError::Store)?;
        Ok(affected > 0)
    }

    /// 产物属于运行而非上传记录。只按工作流查询产物事件，不加载快照和普通日志。
    pub fn workflow_artifacts(
        &self,
        workflow_id: &str,
        node: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<Envelope>> {
        self.artifact_page(workflow_id, node, limit, offset, false)
    }

    pub fn artifact_page(
        &self,
        workflow_id: &str,
        node: Option<&str>,
        limit: u32,
        offset: u32,
        trashed: bool,
    ) -> Result<Vec<Envelope>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT e.event_json FROM runs r JOIN events e ON e.run_id = r.run_id
             WHERE r.workflow_id = ?1 AND json_extract(e.event_json, '$.type') = 'node.artifact'
               AND (?2 IS NULL OR json_extract(e.event_json, '$.node_id') = ?2)
               AND EXISTS (SELECT 1 FROM artifact_trash t WHERE t.run_id=e.run_id AND t.seq=e.seq) = ?5
             ORDER BY r.created_at DESC, r.run_id DESC, e.seq DESC LIMIT ?3 OFFSET ?4",
            )
            .map_err(RuntimeError::Store)?;
        let rows = statement
            .query_map(params![workflow_id, node, limit, offset, trashed], |row| {
                row.get::<_, String>(0)
            })
            .map_err(RuntimeError::Store)?;
        rows.map(|row| Ok(serde_json::from_str(&row.map_err(RuntimeError::Store)?)?))
            .collect()
    }

    /// 回收只改变产物列表的可见性，保留不可变事件和可被多次引用的 CAS 内容。
    pub fn set_artifact_trash(&self, items: &[ArtifactTarget], trashed: bool) -> Result<usize> {
        if items.is_empty() || items.len() > 1000 {
            return Err(RuntimeError::Resource(
                "每次请选择 1–1000 个文件或运行文件夹".into(),
            ));
        }
        self.transaction(|| {
            let mut find = self.conn.prepare(
                "SELECT e.seq FROM runs r JOIN events e ON e.run_id = r.run_id
                 WHERE r.workflow_id = ?1 AND r.run_id = ?2 AND e.seq BETWEEN ?3 AND ?4
                   AND json_extract(e.event_json, '$.type') = 'node.artifact'",
            )?;
            let mut edit = self.conn.prepare(if trashed {
                "INSERT OR IGNORE INTO artifact_trash (run_id,seq) VALUES (?1,?2)"
            } else {
                "DELETE FROM artifact_trash WHERE run_id = ?1 AND seq = ?2"
            })?;
            let mut changed = 0;
            for item in items {
                let (workflow, run, seq) = match item {
                    ArtifactTarget::File {
                        workflow_id,
                        run_id,
                        seq,
                    } => (workflow_id, run_id, Some(*seq)),
                    ArtifactTarget::Run {
                        workflow_id,
                        run_id,
                    } => (workflow_id, run_id, None),
                };
                let mut rows = find.query(params![
                    workflow,
                    run,
                    seq.unwrap_or(0),
                    seq.unwrap_or(i64::MAX as u64)
                ])?;
                let mut found = false;
                while let Some(row) = rows.next()? {
                    found = true;
                    changed += edit.execute(params![run, row.get::<_, u64>(0)?])?;
                }
                if !found {
                    return Err(RuntimeError::not_found("工作流下没有对应的运行产物"));
                }
            }
            Ok(changed)
        })
    }

    pub fn artifact_event(&self, run_id: &str, seq: u64) -> Result<Option<Envelope>> {
        let raw: Option<String> = self.conn.query_row(
            "SELECT event_json FROM events WHERE run_id = ?1 AND seq = ?2 AND json_extract(event_json, '$.type') = 'node.artifact'",
            params![run_id, seq], |row| row.get(0),
        ).optional().map_err(RuntimeError::Store)?;
        Ok(raw.map(|value| serde_json::from_str(&value)).transpose()?)
    }

    pub fn events_since(&self, run_id: &str, since_seq: u64) -> Result<Vec<Envelope>> {
        self.event_page(run_id, since_seq, -1)
    }

    pub fn event_page(&self, run_id: &str, since_seq: u64, limit: i64) -> Result<Vec<Envelope>> {
        let mut statement = self.conn.prepare("SELECT event_json FROM events WHERE run_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3")
            .map_err(RuntimeError::Store)?;
        let rows = statement
            .query_map(params![run_id, since_seq, limit], |row| {
                row.get::<_, String>(0)
            })
            .map_err(RuntimeError::Store)?;
        let mut events = Vec::new();
        for row in rows {
            let raw = row.map_err(RuntimeError::Store)?;
            events.push(serde_json::from_str(&raw)?);
        }
        Ok(events)
    }

    pub fn event_count(&self, run_id: &str) -> Result<u64> {
        self.conn
            .query_row(
                "SELECT COUNT(*) FROM events WHERE run_id = ?1",
                params![run_id],
                |row| row.get(0),
            )
            .map_err(RuntimeError::Store)
    }

    /// 最新事件类型（调试/API 用）。
    pub fn last_event(&self, run_id: &str) -> Result<Option<(u64, EventType)>> {
        let row = self
            .conn
            .query_row(
                "SELECT seq, event_json FROM events WHERE run_id = ?1 ORDER BY seq DESC LIMIT 1",
                params![run_id],
                |row| Ok((row.get::<_, u64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(RuntimeError::Store)?;
        Ok(match row {
            Some((seq, raw)) => {
                let envelope: Envelope = serde_json::from_str(&raw)?;
                Some((seq, envelope.event_type))
            }
            None => None,
        })
    }

    // ---- 节点级缓存 -------------------------------------------------------

    /// 读取节点缓存；不存在或反序列化失败都返回 `None`（缓存视为可重建派生数据）。
    pub fn cache_get(&self, cache_key: &str) -> Result<Option<CachedNodeOutput>> {
        let raw: Option<String> = self
            .conn
            .query_row(
                "SELECT value_json FROM node_cache WHERE cache_key = ?1",
                params![cache_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(RuntimeError::Store)?;
        match raw {
            None => Ok(None),
            Some(encoded) => match serde_json::from_str(&encoded) {
                Ok(value) => Ok(Some(value)),
                Err(_) => Ok(None),
            },
        }
    }

    /// 写入节点缓存（同键覆盖）。
    pub fn cache_put(&self, cache_key: &str, value: &CachedNodeOutput) -> Result<()> {
        let encoded = serde_json::to_string(value)?;
        self.conn
            .execute(
                "INSERT INTO node_cache (cache_key, value_json, created_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(cache_key) DO UPDATE SET value_json = excluded.value_json, created_at = excluded.created_at",
                params![cache_key, encoded, now_rfc3339()],
            )
            .map_err(RuntimeError::Store)?;
        Ok(())
    }

    /// 写入资产元数据（同 asset_id 覆盖，内容不可变因此等价于幂等）。
    pub fn asset_put(&self, asset: &AssetRecord) -> Result<()> {
        self.conn
            .execute(
                "INSERT INTO assets (asset_id, sha256, mime_type, file_name, size_bytes, source, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(asset_id) DO UPDATE SET
                     mime_type = excluded.mime_type,
                     file_name = COALESCE(excluded.file_name, assets.file_name),
                     size_bytes = excluded.size_bytes,
                     source = excluded.source",
                params![
                    asset.asset_id,
                    asset.sha256,
                    asset.mime_type,
                    asset.file_name,
                    asset.size_bytes as i64,
                    asset.source,
                    asset.created_at
                ],
            )
            .map_err(RuntimeError::Store)?;
        Ok(())
    }

    /// 读取资产元数据。
    pub fn asset_get(&self, asset_id: &str) -> Result<Option<AssetRecord>> {
        let mut statement = self
            .conn
            .prepare(
                "SELECT asset_id, sha256, mime_type, file_name, size_bytes, source, created_at
                 FROM assets WHERE asset_id = ?1",
            )
            .map_err(RuntimeError::Store)?;
        let mut rows = statement
            .query(params![asset_id])
            .map_err(RuntimeError::Store)?;
        match rows.next().map_err(RuntimeError::Store)? {
            None => Ok(None),
            Some(row) => Ok(Some(AssetRecord {
                asset_id: row.get(0).map_err(RuntimeError::Store)?,
                sha256: row.get(1).map_err(RuntimeError::Store)?,
                mime_type: row.get(2).map_err(RuntimeError::Store)?,
                file_name: row.get(3).map_err(RuntimeError::Store)?,
                size_bytes: row.get::<_, i64>(4).map_err(RuntimeError::Store)? as u64,
                source: row.get(5).map_err(RuntimeError::Store)?,
                created_at: row.get(6).map_err(RuntimeError::Store)?,
            })),
        }
    }

    /// 列出最近写入的资产元数据。
    pub fn asset_list(&self, limit: u32) -> Result<Vec<AssetRecord>> {
        self.read_assets(
            "SELECT asset_id, sha256, mime_type, file_name, size_bytes, source, created_at
                 FROM assets ORDER BY created_at DESC LIMIT ?1",
            limit.clamp(1, 500) as i64,
        )
    }
    pub fn gc_page(&self, cursor: &str) -> Result<Vec<AssetRecord>> {
        self.read_assets("SELECT asset_id,sha256,mime_type,file_name,size_bytes,source,created_at FROM assets WHERE asset_id>?1 ORDER BY asset_id LIMIT 128",cursor)
    }
    fn read_assets(&self, sql: &str, limit: impl rusqlite::ToSql) -> Result<Vec<AssetRecord>> {
        let mut statement = self.conn.prepare(sql).map_err(RuntimeError::Store)?;
        let mut rows = statement
            .query(params![limit])
            .map_err(RuntimeError::Store)?;
        let mut assets = Vec::new();
        while let Some(row) = rows.next().map_err(RuntimeError::Store)? {
            assets.push(AssetRecord {
                asset_id: row.get(0).map_err(RuntimeError::Store)?,
                sha256: row.get(1).map_err(RuntimeError::Store)?,
                mime_type: row.get(2).map_err(RuntimeError::Store)?,
                file_name: row.get(3).map_err(RuntimeError::Store)?,
                size_bytes: row.get::<_, i64>(4).map_err(RuntimeError::Store)? as u64,
                source: row.get(5).map_err(RuntimeError::Store)?,
                created_at: row.get(6).map_err(RuntimeError::Store)?,
            });
        }
        Ok(assets)
    }

    /// 资产库占用字节数（按 `assets` 表统计）。
    pub fn asset_total_size(&self) -> Result<u64> {
        let mut statement = self
            .conn
            .prepare("SELECT COALESCE(SUM(size_bytes), 0) FROM assets")
            .map_err(RuntimeError::Store)?;
        let mut rows = statement.query([]).map_err(RuntimeError::Store)?;
        let total = match rows.next().map_err(RuntimeError::Store)? {
            Some(row) => row.get::<_, i64>(0).map_err(RuntimeError::Store)?,
            None => 0,
        };
        Ok(total.max(0) as u64)
    }

    /// 删除资产元数据（CAS 实体由调用方清理）。
    pub fn asset_delete(&self, asset_id: &str) -> Result<bool> {
        let affected = self
            .conn
            .execute("DELETE FROM assets WHERE asset_id = ?1", params![asset_id])
            .map_err(RuntimeError::Store)?;
        Ok(affected > 0)
    }

    /// 判断资产是否仍被工作流、运行快照、节点输出或事件引用（JSON 文本包含匹配）。
    pub fn asset_referenced(&self, asset_id: &str) -> Result<bool> {
        let pattern = format!("%{asset_id}%");
        let queries = [
            "SELECT 1 FROM workflows WHERE document_json LIKE ?1 LIMIT 1",
            "SELECT 1 FROM runs WHERE snapshot_json LIKE ?1 LIMIT 1",
            "SELECT 1 FROM node_runs WHERE outputs_json LIKE ?1 LIMIT 1",
            "SELECT 1 FROM events WHERE event_json LIKE ?1 LIMIT 1",
            "SELECT 1 FROM node_cache WHERE value_json LIKE ?1 LIMIT 1",
        ];
        for sql in queries {
            let mut statement = self.conn.prepare(sql).map_err(RuntimeError::Store)?;
            let mut rows = statement
                .query(params![pattern])
                .map_err(RuntimeError::Store)?;
            if rows.next().map_err(RuntimeError::Store)?.is_some() {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

fn state_from_str(raw: &str) -> RunState {
    RunState::from_known(raw).unwrap_or_else(|| RunState::Other(raw.to_string()))
}

fn node_state_from_str(raw: &str) -> NodeState {
    NodeState::from_known(raw).unwrap_or_else(|| NodeState::Other(raw.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_workflow_with_incrementing_revision() {
        let store = Store::open_in_memory().unwrap();
        let mut document = WorkflowDocument {
            schema_version: 1,
            id: "wf_test".into(),
            name: "测试".into(),
            description: None,
            revision: 0,
            created_at: None,
            updated_at: None,
            nodes: Vec::new(),
            edges: Vec::new(),
            metadata: Default::default(),
            shared_config: Default::default(),
        };
        assert_eq!(store.save_workflow(&mut document).unwrap(), 1);
        assert_eq!(store.save_workflow(&mut document).unwrap(), 2);
        assert_eq!(document.revision, 2);
        let loaded = store.workflow("wf_test").unwrap().unwrap();
        assert_eq!(loaded.name, "测试");
        assert_eq!(loaded.revision, 2);
        assert_eq!(store.list_workflows().unwrap().len(), 1);
        assert!(store.delete_workflow("wf_test").unwrap());
        assert!(store.workflow("wf_test").unwrap().is_none());
    }

    #[test]
    fn persists_runs_events_and_node_records() {
        let store = Store::open_in_memory().unwrap();
        let run_id: OpaqueId = "run_test".parse().unwrap();
        let mut document = WorkflowDocument {
            schema_version: 1,
            id: "wf_test".into(),
            name: "测试".into(),
            description: None,
            revision: 1,
            created_at: None,
            updated_at: None,
            nodes: Vec::new(),
            edges: Vec::new(),
            metadata: Default::default(),
            shared_config: Default::default(),
        };
        store.save_workflow(&mut document).unwrap();
        store
            .create_run(&run_id, &document, RunState::Running, None)
            .unwrap();
        let envelope = Envelope::new(
            run_id.clone(),
            1,
            "evt_1".parse().unwrap(),
            now_rfc3339(),
            EventType::RunCreated,
            serde_json::json!({"workflow_id": "wf_test", "revision": 1}),
        );
        assert!(store.append_event(&envelope).unwrap());
        assert!(!store.append_event(&envelope).unwrap());
        assert_eq!(store.event_count("run_test").unwrap(), 1);
        assert_eq!(store.events_since("run_test", 0).unwrap().len(), 1);
        assert_eq!(store.events_since("run_test", 1).unwrap().len(), 0);
        assert_eq!(store.last_event("run_test").unwrap().unwrap().0, 1);
        assert!(store.artifact_event("run_test", 1).unwrap().is_none());
        for seq in 2..=4 {
            let mut artifact = Envelope::new(
                run_id.clone(),
                seq,
                format!("evt_{seq}").parse().unwrap(),
                now_rfc3339(),
                EventType::NodeArtifact,
                serde_json::json!({ "file_name": "结果.md" }),
            );
            artifact.node_id = Some(if seq == 3 { "other" } else { "export" }.parse().unwrap());
            store.append_event(&artifact).unwrap();
        }
        let page = store
            .workflow_artifacts("wf_test", Some("export"), 1, 1)
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].seq, 2);
        assert_eq!(
            store
                .workflow_artifacts("wf_test", None, 10, 0)
                .unwrap()
                .len(),
            3
        );
        assert!(store
            .workflow_artifacts("another", None, 10, 0)
            .unwrap()
            .is_empty());

        store
            .set_run_state(&run_id, RunState::Succeeded, None)
            .unwrap();
        let run = store.run("run_test").unwrap().unwrap();
        assert_eq!(run.state, RunState::Succeeded);

        store
            .upsert_node_run(&NodeRunRecord {
                run_id: run_id.clone(),
                node_id: "n1".into(),
                execution_id: "exec_1".parse().unwrap(),
                attempt: 1,
                state: NodeState::Succeeded,
                inputs: Some(serde_json::json!({"text": []})),
                outputs: Some(serde_json::json!({"text": [{"data_type": "string"}]})),
                error: None,
                started_at: Some(now_rfc3339()),
                finished_at: Some(now_rfc3339()),
            })
            .unwrap();
        let nodes = store.node_runs(&run_id).unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].state, NodeState::Succeeded);
        let mut conflicting = nodes[0].clone();
        conflicting.execution_id = "unrelated".parse().unwrap();
        assert!(store.upsert_node_run(&conflicting).is_err());
        assert_eq!(
            store.node_runs(&run_id).unwrap()[0].execution_id.as_str(),
            "exec_1"
        );
    }

    #[test]
    fn artifact_trash_is_atomic_and_not_limited_to_the_loaded_page() {
        let store = Store::open_in_memory().unwrap();
        let run: OpaqueId = "run_many".parse().unwrap();
        store.conn.execute(
            "INSERT INTO runs (run_id,workflow_id,workflow_revision,state,created_at,updated_at)
             VALUES ('run_many','wf_test',1,'succeeded','2026-01-01','2026-01-01')",
            [],
        ).unwrap();
        for seq in 1..=52 {
            let kind = if seq == 1 {
                EventType::RunCreated
            } else {
                EventType::NodeArtifact
            };
            store
                .append_event(&Envelope::new(
                    run.clone(),
                    seq,
                    format!("evt_{seq}").parse().unwrap(),
                    now_rfc3339(),
                    kind,
                    serde_json::json!({"asset_id":"shared"}),
                ))
                .unwrap();
        }
        let file = |seq| ArtifactTarget::File {
            workflow_id: "wf_test".into(),
            run_id: "run_many".into(),
            seq,
        };
        let folder = |id: &str| ArtifactTarget::Run {
            workflow_id: id.into(),
            run_id: "run_many".into(),
        };
        let page = |trash| store.artifact_page("wf_test", None, 40, 0, trash).unwrap();
        assert!(store.set_artifact_trash(&[file(2), file(1)], true).is_err());
        assert!(store
            .set_artifact_trash(&[file(2), folder("wrong")], true)
            .is_err());
        assert!(page(true).is_empty());
        assert_eq!(
            store
                .set_artifact_trash(&[file(52), folder("wf_test")], true)
                .unwrap(),
            51
        );
        assert!(page(false).is_empty());
        assert_eq!(page(true).len(), 40);
        assert_eq!(
            store
                .artifact_page("wf_test", None, 40, 40, true)
                .unwrap()
                .len(),
            11
        );
        assert_eq!(store.event_count("run_many").unwrap(), 52);
        assert!(store.artifact_event("run_many", 2).unwrap().is_some());
        assert_eq!(store.set_artifact_trash(&[file(2)], false).unwrap(), 1);
        assert_eq!(page(false)[0].seq, 2);
        assert_eq!(
            store
                .set_artifact_trash(&[folder("wf_test")], false)
                .unwrap(),
            50
        );
        assert!(page(true).is_empty());
    }

    #[test]
    fn persists_node_cache_values() {
        use kemo_contracts::data::{DataType, DataValue, Dimension};

        let store = Store::open_in_memory().unwrap();
        let mut outputs = std::collections::BTreeMap::new();
        outputs.insert(
            "out".to_string(),
            vec![DataValue {
                data_type: DataType::String,
                custom_type: None,
                dimension: Dimension::Single,
                value: Some(serde_json::json!("HELLO")),
            }],
        );
        let value = CachedNodeOutput {
            outputs,
            artifacts: Vec::new(),
            control: None,
        };
        assert!(store.cache_get("key_a").unwrap().is_none());
        store.cache_put("key_a", &value).unwrap();
        let loaded = store.cache_get("key_a").unwrap().unwrap();
        assert_eq!(loaded, value);
        store.cache_put("key_a", &value).unwrap();
    }

    #[test]
    fn persists_asset_metadata() {
        let store = Store::open_in_memory().unwrap();
        let asset = AssetRecord {
            asset_id: "sha256:9f2c".to_string(),
            sha256: "9f2c".to_string(),
            mime_type: "image/png".to_string(),
            file_name: Some("预览.png".to_string()),
            size_bytes: 68,
            source: "upload".to_string(),
            created_at: now_rfc3339(),
        };
        assert!(store.asset_get("sha256:9f2c").unwrap().is_none());
        store.asset_put(&asset).unwrap();
        let loaded = store.asset_get("sha256:9f2c").unwrap().unwrap();
        assert_eq!(loaded.mime_type, "image/png");
        assert_eq!(loaded.file_name.as_deref(), Some("预览.png"));
        assert_eq!(store.asset_list(10).unwrap().len(), 1);
    }

    #[test]
    fn reports_asset_totals_references_and_deletion() {
        let store = Store::open_in_memory().unwrap();
        let asset = AssetRecord {
            asset_id: "sha256:abc123".to_string(),
            sha256: "abc123".to_string(),
            mime_type: "image/png".to_string(),
            file_name: Some("a.png".to_string()),
            size_bytes: 70,
            source: "upload".to_string(),
            created_at: now_rfc3339(),
        };
        store.asset_put(&asset).unwrap();
        assert_eq!(store.asset_total_size().unwrap(), 70);
        assert!(!store.asset_referenced("sha256:abc123").unwrap());

        let mut workflow = serde_json::from_str::<serde_json::Value>(
            r#"{"id":"wf","name":"demo","nodes":[{"id":"a","type":"module","label":"A","position":{"x":0,"y":0},"config":{"asset_id":"sha256:abc123"}}],"edges":[]}"#,
        )
        .unwrap();
        let mut document: crate::workflow::WorkflowDocument =
            serde_json::from_value(workflow.take()).unwrap();
        store.save_workflow(&mut document).unwrap();
        assert!(store.asset_referenced("sha256:abc123").unwrap());

        assert!(store.asset_delete("sha256:abc123").unwrap());
        assert!(store.asset_get("sha256:abc123").unwrap().is_none());
        assert_eq!(store.asset_total_size().unwrap(), 0);
        assert!(!store.asset_delete("sha256:abc123").unwrap());
    }
}
