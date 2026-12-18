//! 仅在宿主持有数据目录独占锁后处理遗留运行。原运行终态、恢复意图及父子关系均可跨重启追溯。
use super::*;
use serde_json::json;

#[derive(Debug, Serialize)]
pub struct Recovery {
    pub parent_id: String,
    pub workflow_id: String,
    pub child_id: Option<String>,
    pub reason: Option<String>,
}

impl Store {
    pub fn transaction<T>(&self, apply: impl FnOnce() -> Result<T>) -> Result<T> {
        let tx = self.conn.unchecked_transaction()?;
        let result = apply()?;
        tx.commit()?;
        Ok(result)
    }

    pub fn request_cancel(&self, id: &str) -> Result<bool> {
        Ok(self.conn.execute(
            "UPDATE runs SET state='cancelling', updated_at=?2
             WHERE run_id=?1 AND state IN ('created','running','waiting_interaction','paused','cancelling')",
            params![id, now_rfc3339()],
        )? == 1)
    }

    /// 同一次事务中封存父运行、补齐事件，并登记待决恢复。二次断电不会丢失恢复意图。
    pub fn reconcile_runs(&self) -> Result<Vec<String>> {
        self.transaction(|| {
            self.seal_operations(None)?;
            let mut query = self.conn.prepare(
                "SELECT run_id,state FROM runs WHERE state IN ('created','running','waiting_interaction','paused','cancelling')"
            )?;
            let rows = query.query_map([], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?
                .collect::<std::result::Result<Vec<_>,_>>()?;
            for (id, old) in rows {
                self.seal_abandoned_run(&id, &old)?;
            }
            let mut stmt = self.conn.prepare(
                "SELECT parent_id FROM run_recovery WHERE child_id IS NULL AND reason IS NULL ORDER BY rowid")?;
            let pending = stmt.query_map([], |row|row.get(0))?.collect::<std::result::Result<Vec<_>,_>>()?;
            Ok(pending)
        })
    }

    fn seal_abandoned_run(&self, id: &str, old: &str) -> Result<()> {
        let run_id: OpaqueId = id
            .parse()
            .map_err(|_| RuntimeError::Engine("运行 ID 不合法".into()))?;
        let now = now_rfc3339();
        // run.state_changed 和 run.finished 之间也可能断电。以最后已提交的终态为准，
        // 只补缺少的事件；损坏的事件不应阻断其他任务的状态修复。
        let (mut seq, raw, duration_ms): (u64, Option<String>, i64) = self.conn.query_row(
            "SELECT COALESCE(e.seq,0), e.event_json, COALESCE(CAST(ROUND(
               (julianday(CASE WHEN json_valid(e.event_json) THEN json_extract(e.event_json,'$.ts') END)
                - julianday(r.created_at))*86400000) AS INTEGER),0)
             FROM runs r LEFT JOIN events e ON e.run_id = r.run_id
             WHERE r.run_id=?1 ORDER BY e.seq DESC LIMIT 1",
            [id],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
        )?;
        let last = raw
            .and_then(|s| serde_json::from_str::<Envelope>(&s).ok())
            .filter(|e| e.run_id == run_id && e.seq == seq);
        let terminal = last
            .as_ref()
            .and_then(|e| match e.event_type {
                EventType::RunStateChanged => e.payload["to"].as_str(),
                EventType::RunFinished => e.payload["state"].as_str(),
                _ => None,
            })
            .and_then(RunState::from_known)
            .filter(|s| {
                matches!(
                    s,
                    RunState::Succeeded | RunState::Failed | RunState::Cancelled
                )
            });
        let state = terminal.clone().unwrap_or(if old == "cancelling" {
            RunState::Cancelled
        } else {
            RunState::Interrupted
        });
        let interrupted = state == RunState::Interrupted;
        let error = if interrupted {
            Some(
                json!({"code":"host_interrupted","message":"宿主退出，原运行已中断","retryable":false}),
            )
        } else {
            last.as_ref()
                .and_then(|event| event.payload.get("error"))
                .cloned()
        };
        self.set_run_state(&run_id, state.clone(), error.as_ref())?;
        self.conn.execute(
            "UPDATE node_runs SET state=?2, finished_at=?3 WHERE run_id=?1
             AND state IN ('pending','ready','queued','running','waiting_interaction','retrying','suspended','cancelling')",
            params![id, if state == RunState::Cancelled {"cancelled"} else {"interrupted"}, now],
        )?;
        if interrupted {
            let reason = (old == "paused").then_some("原任务已暂停，请手动确认");
            self.conn.execute(
                "INSERT INTO run_recovery(parent_id,reason) VALUES(?1,?2)",
                params![id, reason],
            )?;
        }
        if terminal.is_some() && last.is_some_and(|e| e.event_type == EventType::RunFinished) {
            return Ok(());
        }
        let mut finished = json!({"state":state.as_str(),"duration_ms":duration_ms.max(0)});
        if let Some(error) = error {
            finished["error"] = error;
        }
        let mut missing = Vec::new();
        if terminal.is_none() {
            missing.push((
                EventType::RunStateChanged,
                json!({"from":old,"to":state.as_str(),"reason":"host_restart"}),
            ));
        }
        missing.push((EventType::RunFinished, finished));
        for (kind, payload) in missing {
            seq += 1;
            let event = Envelope::new(
                run_id.clone(),
                seq,
                format!("evt_{seq}").parse().expect("事件 ID"),
                now.clone(),
                kind,
                payload,
            );
            if !self.append_event(&event)? {
                return Err(RuntimeError::Engine("中断事件序号冲突".into()));
            }
        }
        Ok(())
    }

    pub fn defer_recovery(&self, id: &str, reason: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE run_recovery SET reason=?2 WHERE parent_id=?1 AND child_id IS NULL",
            params![id, reason],
        )?;
        Ok(())
    }

    // 调用者须与子运行、继承节点和 run.created 一起提交。
    pub fn link_recovery(&self, parent: &str, child: &str) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO run_recovery(parent_id) VALUES(?1)",
            [parent],
        )?;
        let changed = self.conn.execute(
            "UPDATE run_recovery SET child_id=?2, reason=NULL WHERE parent_id=?1 AND child_id IS NULL",
            params![parent,child])?;
        if changed != 1 {
            return Err(RuntimeError::Engine("该检查点已有恢复任务".into()));
        }
        Ok(())
    }

    pub fn recoveries(&self, parent: Option<&str>) -> Result<Vec<Recovery>> {
        let mut query = self.conn.prepare(
            "SELECT x.parent_id,r.workflow_id,x.child_id,x.reason FROM run_recovery x
             JOIN runs r ON x.parent_id=r.run_id
             WHERE (x.parent_id=?1 OR (?1 IS NULL AND x.child_id IS NULL AND x.reason IS NOT NULL))
             ORDER BY r.updated_at DESC,x.rowid DESC",
        )?;
        let rows = query.query_map([parent], |r| {
            Ok(Recovery {
                parent_id: r.get(0)?,
                workflow_id: r.get(1)?,
                child_id: r.get(2)?,
                reason: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn insert(store: &Store, id: &str, state: RunState) {
        let workflow = serde_json::from_value(json!({"id":"wf_test","name":"隔离测试"})).unwrap();
        store
            .create_run(&id.parse().unwrap(), &workflow, state, None)
            .unwrap();
    }

    #[test]
    fn acknowledged_cancel_and_paused_runs_never_auto_resume() {
        let store = Store::open_in_memory().unwrap();
        insert(&store, "run_stop", RunState::Created);
        insert(&store, "run_paused", RunState::Paused);
        insert(&store, "run_done", RunState::Succeeded);
        assert!(store.request_cancel("run_stop").unwrap());
        store
            .set_run_state(&"run_stop".parse().unwrap(), RunState::Running, None)
            .unwrap();
        assert!(store.reconcile_runs().unwrap().is_empty());
        assert!(store.reconcile_runs().unwrap().is_empty());
        assert_eq!(
            store.run("run_stop").unwrap().unwrap().state,
            RunState::Cancelled
        );
        assert_eq!(store.event_count("run_stop").unwrap(), 2);
        assert_eq!(store.event_count("run_done").unwrap(), 0);
        assert_eq!(store.recoveries(None).unwrap()[0].parent_id, "run_paused");
    }

    #[test]
    fn a_committed_terminal_transition_is_never_replayed() {
        let store = Store::open_in_memory().unwrap();
        for state in ["succeeded", "failed", "cancelled"] {
            let id = format!("run_{state}");
            insert(&store, &id, RunState::Running);
            let event = Envelope::new(
                id.parse().unwrap(),
                1,
                "evt_1".parse().unwrap(),
                now_rfc3339(),
                EventType::RunStateChanged,
                json!({"from":"running","to":state}),
            );
            store.append_event(&event).unwrap();
            assert!(store.reconcile_runs().unwrap().is_empty());
            let events = store.events_since(&id, 0).unwrap();
            assert_eq!(events.len(), 2);
            assert_eq!(events[1].event_type, EventType::RunFinished);
            assert_eq!(events[1].payload["state"], state);
            assert!(events[1].payload["duration_ms"].is_u64());
            assert_eq!(store.run(&id).unwrap().unwrap().state.as_str(), state);
        }
    }

    #[test]
    fn malformed_last_event_does_not_block_other_runs() {
        let store = Store::open_in_memory().unwrap();
        insert(&store, "run_bad", RunState::Running);
        insert(&store, "run_good", RunState::Running);
        store
            .conn
            .execute("INSERT INTO events VALUES ('run_bad',1,'broken')", [])
            .unwrap();
        assert_eq!(store.reconcile_runs().unwrap().len(), 2);
        for id in ["run_bad", "run_good"] {
            assert_eq!(store.run(id).unwrap().unwrap().state, RunState::Interrupted);
            assert_eq!(
                store.last_event(id).unwrap().unwrap().1,
                EventType::RunFinished
            );
        }
    }

    #[test]
    fn recovery_survives_another_crash_and_rolls_back_partial_children() {
        let store = Store::open_in_memory().unwrap();
        insert(&store, "run_first", RunState::Running);
        let event = Envelope::new(
            "run_first".parse().unwrap(),
            41,
            "evt_41".parse().unwrap(),
            now_rfc3339(),
            EventType::RunCreated,
            json!({}),
        );
        store.append_event(&event).unwrap();
        assert_eq!(store.reconcile_runs().unwrap(), ["run_first"]);
        let interrupted: Result<()> = store.transaction(|| {
            insert(&store, "run_child", RunState::Created);
            store.link_recovery("run_first", "run_child")?;
            Err(RuntimeError::Cancelled)
        });
        assert!(interrupted.is_err());
        assert!(store.run("run_child").unwrap().is_none());
        assert_eq!(store.reconcile_runs().unwrap(), ["run_first"]);
        assert_eq!(
            store.last_event("run_first").unwrap(),
            Some((43, EventType::RunFinished))
        );
        assert_eq!(store.event_count("run_first").unwrap(), 3);
    }
}
