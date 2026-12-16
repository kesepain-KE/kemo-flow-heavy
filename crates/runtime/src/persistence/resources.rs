//! 资源树独立于工作流文档。移动不改变 revision，回收站仍保留定义和资产引用。
use super::{now_rfc3339, Store};
use crate::error::{Result, RuntimeError};
use crate::workflow::{WorkflowDocument, MAX_EDGES, MAX_NODES, WORKFLOW_SCHEMA_VERSION};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const MAX_DEPTH: usize = 64;

#[derive(Debug, Serialize)]
pub struct Resource {
    pub id: String,
    pub name: String,
    pub folder: bool,
    pub parent_id: Option<String>,
    pub trash_root: Option<String>,
    pub deleted_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub revision: u64,
    pub node_count: usize,
    pub edge_count: usize,
    #[serde(skip)]
    original_parent: Option<String>,
}

/// 父目录在包内的下标只能指向前面的文件夹，不接受外部目录 ID。
#[derive(Debug, Serialize, Deserialize)]
pub struct BundleItem {
    pub parent: Option<usize>,
    #[serde(flatten)]
    pub content: Content,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Content {
    Folder { name: String },
    Workflow { document: Box<WorkflowDocument> },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResourceEdit {
    Folder {
        name: String,
        parent: Option<String>,
    },
    Rename {
        id: String,
        name: String,
    },
    Move {
        ids: Vec<String>,
        parent: Option<String>,
    },
    Copy {
        ids: Vec<String>,
        parent: Option<String>,
    },
    Import {
        items: Vec<BundleItem>,
        parent: Option<String>,
    },
    Trash {
        ids: Vec<String>,
        expected: Vec<String>,
    },
    Restore {
        ids: Vec<String>,
    },
    RestoreTo {
        ids: Vec<String>,
        parent: Option<String>,
    },
    Purge {
        ids: Vec<String>,
        expected: Vec<String>,
    },
}

fn invalid(message: &str) -> RuntimeError {
    RuntimeError::Resource(message.into())
}

fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > 255
        || matches!(name, "." | "..")
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err(invalid(
            "名称不能为空、超过 255 字或包含路径分隔符和控制字符",
        ));
    }
    Ok(name)
}

struct Tree<'a> {
    by_id: HashMap<&'a str, &'a Resource>,
    rows: &'a [Resource],
}

impl<'a> Tree<'a> {
    fn new(rows: &'a [Resource]) -> Self {
        Self {
            rows,
            by_id: rows.iter().map(|r| (r.id.as_str(), r)).collect(),
        }
    }

    fn get(&self, id: &str) -> Result<&'a Resource> {
        self.by_id
            .get(id)
            .copied()
            .ok_or_else(|| invalid("项目已变动，请刷新列表"))
    }

    fn depth(&self, parent: Option<&str>) -> Result<usize> {
        let mut parent = parent;
        let mut depth = 0;
        while let Some(id) = parent {
            let row = self.get(id)?;
            depth += 1;
            if !row.folder || row.trash_root.is_some() || depth >= MAX_DEPTH {
                return Err(invalid("目标不是可用文件夹，或目录层级过深"));
            }
            parent = row.parent_id.as_deref();
        }
        Ok(depth)
    }

    // 归并父子同时选中的情况；按父先子后排列，供复制、回收和逆序清理共用。
    fn selection(&self, ids: &[String], trash: bool) -> Result<Vec<&'a Resource>> {
        if ids.is_empty() {
            return Err(invalid("未选择项目"));
        }
        let mut selected = HashSet::new();
        for id in ids {
            let row = self.get(id)?;
            if row.trash_root.is_some() != trash || (trash && row.parent_id.is_some()) {
                return Err(invalid("项目所在位置已改变，请刷新列表"));
            }
            selected.insert(row.id.as_str());
        }
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        for id in ids {
            let row = self.get(id)?;
            let mut parent = row.parent_id.as_deref();
            while let Some(p) = parent {
                if selected.contains(p) {
                    break;
                }
                parent = self.get(p)?.parent_id.as_deref();
            }
            if parent.is_none() && seen.insert(row.id.as_str()) {
                result.push(row);
            }
        }
        let mut start = 0;
        while start < result.len() {
            let end = result.len();
            let parents: HashSet<_> = result[start..]
                .iter()
                .filter(|r| r.folder)
                .map(|r| r.id.as_str())
                .collect();
            if parents.is_empty() {
                break;
            }
            for row in self.rows {
                if row
                    .parent_id
                    .as_deref()
                    .is_some_and(|p| parents.contains(p))
                    && seen.insert(row.id.as_str())
                {
                    result.push(row);
                }
            }
            start = end;
        }
        Ok(result)
    }
}

impl Store {
    pub fn resources(&self) -> Result<Vec<Resource>> {
        let mut stmt = self.conn.prepare(
            "SELECT r.id, COALESCE(r.folder_name,w.name), r.workflow_id IS NULL,
                r.parent_id, r.trash_root, r.deleted_at, r.created_at, COALESCE(w.updated_at,r.updated_at) AS modified,
                COALESCE(w.revision,0), COALESCE(json_array_length(w.document_json,'$.nodes'),0),
                COALESCE(json_array_length(w.document_json,'$.edges'),0), r.original_parent
             FROM workflow_resources r LEFT JOIN workflows w ON w.id=r.workflow_id
             ORDER BY modified DESC, r.id")?;
        let rows = stmt.query_map([], |r| {
            Ok(Resource {
                id: r.get(0)?,
                name: r.get(1)?,
                folder: r.get(2)?,
                parent_id: r.get(3)?,
                trash_root: r.get(4)?,
                deleted_at: r.get(5)?,
                created_at: r.get(6)?,
                updated_at: r.get(7)?,
                revision: r.get(8)?,
                node_count: r.get(9)?,
                edge_count: r.get(10)?,
                original_parent: r.get(11)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn create_in_folder(
        &self,
        doc: &mut WorkflowDocument,
        parent: Option<&str>,
    ) -> Result<u64> {
        let tx = self.conn.unchecked_transaction()?;
        if parent.is_some() {
            Tree::new(&self.resources()?).depth(parent)?;
        }
        let revision = self.save_workflow(doc)?;
        self.place(&doc.id, parent)?;
        tx.commit()?;
        Ok(revision)
    }

    fn place(&self, id: &str, parent: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE workflow_resources SET parent_id=?2 WHERE id=?1",
            params![id, parent],
        )?;
        Ok(())
    }

    fn new_folder(&self, name: &str, parent: Option<&str>) -> Result<String> {
        let id = format!("dir-{}", Uuid::new_v4().simple());
        self.conn.execute(
            "INSERT INTO workflow_resources (id,folder_name,parent_id,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
            params![id,valid_name(name)?,parent,now_rfc3339()])?;
        Ok(id)
    }

    pub fn export_resources(&self, ids: &[String]) -> Result<Vec<BundleItem>> {
        let tx = self.conn.unchecked_transaction()?;
        let rows = self.resources()?;
        let selection = Tree::new(&rows).selection(ids, false)?;
        let items = self.bundle(&selection)?;
        tx.commit()?;
        Ok(items)
    }

    fn bundle(&self, rows: &[&Resource]) -> Result<Vec<BundleItem>> {
        let mut indexes = HashMap::new();
        let mut items = Vec::new();
        for row in rows {
            let parent = row
                .parent_id
                .as_ref()
                .and_then(|id| indexes.get(id))
                .copied();
            let content = if row.folder {
                Content::Folder {
                    name: row.name.clone(),
                }
            } else {
                Content::Workflow {
                    document: Box::new(
                        self.workflow(&row.id)?
                            .ok_or_else(|| invalid("工作流不存在"))?,
                    ),
                }
            };
            indexes.insert(&row.id, items.len());
            items.push(BundleItem { parent, content });
        }
        Ok(items)
    }

    fn import_items(
        &self,
        items: Vec<BundleItem>,
        parent: Option<&str>,
        depth: usize,
        copy: bool,
    ) -> Result<Vec<String>> {
        if items.is_empty() {
            return Err(invalid("没有可导入的项目"));
        }
        let mut folders = HashMap::<usize, (String, usize)>::new();
        let mut ids = Vec::new();
        for (i, item) in items.into_iter().enumerate() {
            let (dst, level) = if let Some(index) = item.parent {
                let (id, d) = folders
                    .get(&index)
                    .ok_or_else(|| invalid("导入包中的父目录无效"))?;
                (Some(id.as_str()), *d)
            } else {
                (parent, depth)
            };
            if level >= MAX_DEPTH {
                return Err(invalid("目录层级过深"));
            }
            let suffix = if copy && item.parent.is_none() {
                " - 副本"
            } else {
                ""
            };
            let id = match item.content {
                Content::Folder { name } => {
                    let id = self.new_folder(&format!("{name}{suffix}"), dst)?;
                    folders.insert(i, (id.clone(), level + 1));
                    id
                }
                Content::Workflow { mut document } => {
                    if document.schema_version != WORKFLOW_SCHEMA_VERSION
                        || document.nodes.len() > MAX_NODES
                        || document.edges.len() > MAX_EDGES
                        || document.name.trim().is_empty()
                    {
                        return Err(invalid("工作流版本、名称或节点/连线数量不合法"));
                    }
                    document.id = format!("wf-{}", Uuid::new_v4().simple());
                    document.name.push_str(suffix);
                    document.created_at = None;
                    // 外部导入和复制的图不能自动获得后台运行授权。
                    super::timers::disable_timers(&mut document);
                    self.save_workflow(&mut document)?;
                    self.place(&document.id, dst)?;
                    document.id
                }
            };
            if item.parent.is_none() {
                ids.push(id);
            }
        }
        Ok(ids)
    }

    pub fn edit_resources(&self, edit: ResourceEdit) -> Result<Vec<String>> {
        use ResourceEdit::*;
        let tx = self.conn.unchecked_transaction()?;
        let rows = self.resources()?;
        let tree = Tree::new(&rows);
        let copy = matches!(edit, Copy { .. });
        let purge = matches!(edit, Purge { .. });
        let target = if let RestoreTo { parent, .. } = &edit {
            Some(parent.clone())
        } else {
            None
        };
        let result = match edit {
            Folder { name, parent } => {
                tree.depth(parent.as_deref())?;
                vec![self.new_folder(&name, parent.as_deref())?]
            }
            Rename { id, name } => {
                let name = valid_name(&name)?;
                let row = tree.get(&id)?;
                if row.trash_root.is_some() {
                    return Err(invalid("请先恢复项目"));
                }
                if row.folder {
                    self.conn.execute(
                        "UPDATE workflow_resources SET folder_name=?2,updated_at=?3 WHERE id=?1",
                        params![id, name, now_rfc3339()],
                    )?;
                } else {
                    let mut doc = self.workflow(&id)?.ok_or_else(|| invalid("工作流不存在"))?;
                    doc.name = name.into();
                    self.save_workflow(&mut doc)?;
                }
                vec![id]
            }
            Import { items, parent } => {
                let depth = tree.depth(parent.as_deref())?;
                self.import_items(items, parent.as_deref(), depth, false)?
            }
            Move { ids, parent } | Copy { ids, parent } => {
                let depth = tree.depth(parent.as_deref())?;
                let selected = tree.selection(&ids, false)?;
                if selected.iter().any(|r| Some(&r.id) == parent.as_ref()) {
                    return Err(invalid("目标不能是自身或子目录"));
                }
                if copy {
                    self.import_items(self.bundle(&selected)?, parent.as_deref(), depth, true)?
                } else {
                    let mut levels = HashMap::new();
                    let mut moved = Vec::new();
                    for row in selected {
                        let level = row.parent_id.as_ref().and_then(|p| levels.get(p)).copied();
                        if level.is_none() {
                            self.place(&row.id, parent.as_deref())?;
                            moved.push(row.id.clone());
                        }
                        let level = level.unwrap_or(depth) + 1;
                        if level > MAX_DEPTH {
                            return Err(invalid("目录层级过深"));
                        }
                        levels.insert(&row.id, level);
                    }
                    moved
                }
            }
            Trash { ids, expected } | Purge { ids, expected } => {
                let selected = tree.selection(&ids, purge)?;
                let expected: HashSet<_> = expected.iter().collect();
                if selected.len() != expected.len()
                    || selected.iter().any(|r| !expected.contains(&r.id))
                {
                    return Err(invalid("目录内容已经改变，请刷新后重新确认"));
                }
                let now = now_rfc3339();
                let mut roots = HashMap::new();
                for row in &selected {
                    if !row.folder && self.conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM runs WHERE workflow_id=?1 AND state NOT IN ('succeeded','cancelled','failed','interrupted'))",
                        [&row.id], |r| r.get::<_,bool>(0))? {
                        return Err(invalid("工作流仍有未结束的运行，不能删除"));
                    }
                    if !purge {
                        // 还原不等于重新授权：入回收站前原子停用计划。
                        if !row.folder && self.timer_status(&row.id)?.is_some() {
                            if let Some(mut doc) = self.workflow(&row.id)? {
                                super::timers::disable_timers(&mut doc);
                                self.save_workflow(&mut doc)?;
                            }
                        }
                        let root = row
                            .parent_id
                            .as_ref()
                            .and_then(|p| roots.get(p))
                            .copied()
                            .unwrap_or(&row.id);
                        roots.insert(&row.id, root);
                        self.conn.execute(
                            "UPDATE workflow_resources SET trash_root=?2,deleted_at=?3,
                            original_parent=CASE WHEN id=?2 THEN parent_id END,
                            parent_id=CASE WHEN id=?2 THEN NULL ELSE parent_id END WHERE id=?1",
                            params![row.id, root, now],
                        )?;
                    }
                }
                if purge {
                    for row in selected.iter().rev() {
                        let sql = if row.folder {
                            "DELETE FROM workflow_resources WHERE id=?1"
                        } else {
                            "DELETE FROM workflows WHERE id=?1"
                        };
                        self.conn.execute(sql, [&row.id])?;
                    }
                }
                selected.iter().map(|r| r.id.clone()).collect()
            }
            Restore { ids } | RestoreTo { ids, .. } => {
                let selected = tree.selection(&ids, true)?;
                let mut levels = HashMap::new();
                for row in selected {
                    let level = if let Some(p) = &row.parent_id {
                        *levels.get(p).ok_or_else(|| invalid("回收站目录不完整"))?
                    } else {
                        let parent = match &target {
                            Some(p) => p.as_deref(),
                            None => row
                                .original_parent
                                .as_deref()
                                .filter(|id| tree.get(id).is_ok_and(|r| r.trash_root.is_none())),
                        };
                        let depth = tree.depth(parent)?;
                        self.place(&row.id, parent)?;
                        depth
                    };
                    if level >= MAX_DEPTH {
                        return Err(invalid("目标层级过深，请恢复到根目录"));
                    }
                    levels.insert(&row.id, level + 1);
                    self.conn.execute("UPDATE workflow_resources SET trash_root=NULL,deleted_at=NULL,original_parent=NULL WHERE id=?1",[&row.id])?;
                }
                ids
            }
        };
        tx.commit()?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    fn edit(s: &Store, body: Value) -> Result<Vec<String>> {
        s.edit_resources(serde_json::from_value(body).unwrap())
    }
    fn folder(s: &Store, parent: Option<&str>) -> String {
        edit(s, json!({"action":"folder","name":"目录","parent":parent}))
            .unwrap()
            .remove(0)
    }
    fn workflow(id: &str) -> WorkflowDocument {
        serde_json::from_value(json!({"id":id,"name":"重名","metadata":{"note":"保留"}})).unwrap()
    }

    #[test]
    fn upgrades_existing_duplicate_names_without_rewriting_documents() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("old.db");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT, revision INTEGER, document_json TEXT, created_at TEXT, updated_at TEXT)").unwrap();
        for id in ["wf-1", "wf-2"] {
            db.execute(
                "INSERT INTO workflows VALUES(?1,'重名',3,?2,'a','b')",
                params![id, json!({"id":id,"name":"重名","revision":3}).to_string()],
            )
            .unwrap();
        }
        drop(db);
        let s = Store::open(&path).unwrap();
        assert_eq!(s.resources().unwrap().len(), 2);
        let dir = folder(&s, None);
        edit(&s, json!({"action":"move","ids":["wf-1"],"parent":dir})).unwrap();
        drop(s);
        let s = Store::open(&path).unwrap();
        assert_eq!(s.workflow("wf-1").unwrap().unwrap().revision, 3);
        let rows = s.resources().unwrap();
        let tree = Tree::new(&rows);
        assert_eq!(tree.get("wf-1").unwrap().parent_id.as_ref(), Some(&dir));
        assert!(tree.get("wf-2").unwrap().parent_id.is_none());
    }

    #[test]
    fn tree_copy_move_and_bad_import_are_atomic() {
        let s = Store::open_in_memory().unwrap();
        let a = folder(&s, None);
        let b = folder(&s, Some(&a));
        s.create_in_folder(&mut workflow("wf"), Some(&b)).unwrap();
        for target in [&a, &b, "wf", "missing"] {
            assert!(edit(&s, json!({"action":"move","ids":[a],"parent":target})).is_err());
        }
        let mut items = s.export_resources(&[a.clone(), b.clone()]).unwrap();
        assert_eq!(items.len(), 3);
        items[2].parent = Some(10);
        assert!(s
            .edit_resources(ResourceEdit::Import {
                items,
                parent: None
            })
            .is_err());
        assert_eq!(s.resources().unwrap().len(), 3);
        let copies = edit(&s, json!({"action":"copy","ids":[b,a,"wf"]})).unwrap();
        assert_eq!(copies.len(), 1);
        let items = s.export_resources(&copies).unwrap();
        assert_eq!(items[2].parent, Some(1));
        let Content::Workflow { document } = &items[2].content else {
            panic!()
        };
        assert_ne!(document.id, "wf");
        assert_eq!(document.metadata["note"], "保留");
        assert_eq!(document.revision, 1);
    }

    #[test]
    fn running_workflow_aborts_entire_trash_transaction() {
        let s = Store::open_in_memory().unwrap();
        let dir = folder(&s, None);
        let mut doc = workflow("running");
        s.create_in_folder(&mut doc, Some(&dir)).unwrap();
        let run_id = "run_1234".parse().unwrap();
        s.create_run(
            &run_id,
            &doc,
            kemo_contracts::events::RunState::Running,
            None,
        )
        .unwrap();
        assert!(edit(
            &s,
            json!({"action":"trash","ids":[dir],"expected":[dir,"running"]})
        )
        .is_err());
        assert!(s
            .resources()
            .unwrap()
            .iter()
            .all(|r| r.trash_root.is_none()));
        s.set_run_state(&run_id, kemo_contracts::events::RunState::Succeeded, None)
            .unwrap();
        assert!(s.delete_workflow("running").unwrap());
        assert_eq!(s.list_workflow_runs(Some("running"), 100).unwrap().len(), 1);
        assert!(s.list_workflow_runs(Some("other"), 100).unwrap().is_empty());
    }

    #[test]
    fn trash_checks_membership_and_preserves_independently_deleted_children() {
        let s = Store::open_in_memory().unwrap();
        let a = folder(&s, None);
        let b = folder(&s, Some(&a));
        s.create_in_folder(&mut workflow("wf"), Some(&b)).unwrap();
        s.create_in_folder(&mut workflow("other"), Some(&a))
            .unwrap();
        s.delete_workflow("other").unwrap();
        let all = json!([a, b, "wf"]);
        assert!(edit(&s, json!({"action":"trash","ids":[a],"expected":[a,b]})).is_err());
        let purge = json!({"action":"purge","ids":[a],"expected":all});
        assert!(edit(&s, purge.clone()).is_err());
        let trash = json!({"action":"trash","ids":[a],"expected":all});
        edit(&s, trash.clone()).unwrap();
        assert!(s.workflow("wf").unwrap().is_none());
        assert!(s.save_workflow(&mut workflow("wf")).is_err());
        assert!(s.list_workflows().unwrap().is_empty());
        edit(&s, json!({"action":"restore","ids":[a]})).unwrap();
        assert_eq!(s.list_workflows().unwrap().len(), 1);
        assert_eq!(s.workflow("wf").unwrap().unwrap().revision, 1);
        edit(&s, trash).unwrap();
        edit(&s, purge).unwrap();
        edit(&s, json!({"action":"restore","ids":["other"]})).unwrap();
        assert_eq!(s.resources().unwrap().len(), 1);
        assert!(s.resources().unwrap()[0].parent_id.is_none());
        assert!(s.workflow("other").unwrap().is_some());
    }
}
