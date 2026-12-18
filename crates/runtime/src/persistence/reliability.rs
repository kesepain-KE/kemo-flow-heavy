use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS submissions(
 key_hash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs(run_id)
);
CREATE TABLE IF NOT EXISTS operations(
 operation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
 execution_id TEXT NOT NULL, target TEXT NOT NULL, input_digest TEXT NOT NULL,
 state TEXT NOT NULL, receipt TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS operations_state ON operations(state,updated_at);
CREATE INDEX IF NOT EXISTS operations_run ON operations(run_id);
";

impl Store {
    pub fn submission(&self, key: &str) -> Result<Option<(String, String)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT fingerprint,run_id FROM submissions WHERE key_hash=?1",
                [key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }
    pub fn register_submission(&self, key: &str, fingerprint: &str, id: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO submissions VALUES(?1,?2,?3)",
            params![key, fingerprint, id],
        )?;
        Ok(())
    }

    pub fn record_operation(&self, change: crate::engine::Operation<'_>) -> Result<()> {
        use crate::engine::Operation;
        let changed=match change{
            Operation::Begin{id,run,node,execution,target,input_digest}=>self.conn.execute(
              "INSERT INTO operations(operation_id,run_id,node_id,execution_id,target,input_digest,state,updated_at)
               VALUES(?1,?2,?3,?4,?5,?6,'in_flight',?7) ON CONFLICT(operation_id) DO NOTHING",
               params![id,run,node,execution,target,input_digest,now_rfc3339()])?,
            Operation::End{id,receipt}=>self.conn.execute(
              "UPDATE operations SET state=?2,receipt=?3,updated_at=?4 WHERE operation_id=?1 AND state='in_flight'",
               params![id,if receipt.is_some() {"completed"}else{"outcome_unknown"},receipt,now_rfc3339()])?,
        };
        if changed != 1 {
            return Err(RuntimeError::Engine(
                "外部操作已登记或需核对，禁止重复执行".into(),
            ));
        }
        Ok(())
    }

    pub fn seal_operations(&self, run: Option<&str>) -> Result<()> {
        self.conn.execute("UPDATE operations SET state='outcome_unknown',updated_at=?2 WHERE state='in_flight' AND (?1 IS NULL OR run_id=?1)",params![run,now_rfc3339()])?;
        Ok(())
    }

    pub fn operations(&self, run: Option<&str>) -> Result<Vec<Value>> {
        let mut stmt=self.conn.prepare("SELECT operation_id,run_id,node_id,execution_id,target,state,input_digest,receipt,updated_at FROM operations WHERE (run_id=?1 OR (?1 IS NULL AND state='outcome_unknown')) ORDER BY updated_at DESC,operation_id LIMIT 500")?;
        let rows=stmt.query_map([run],|r|Ok(serde_json::json!({
          "operation_id":r.get::<_,String>(0)?,"run_id":r.get::<_,String>(1)?,"node_id":r.get::<_,String>(2)?,
          "execution_id":r.get::<_,String>(3)?,"target":r.get::<_,String>(4)?,"state":r.get::<_,String>(5)?,
          "input_digest":r.get::<_,String>(6)?,"receipt":r.get::<_,Option<String>>(7)?,"updated_at":r.get::<_,String>(8)?
        })))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

impl Store {
    pub fn finish_execution(
        &self,
        event: &Envelope,
        outputs: &std::collections::BTreeMap<String, Vec<kemo_contracts::data::DataValue>>,
    ) -> Result<()> {
        let changed = self.conn.execute(
            "UPDATE node_runs SET state='succeeded',outputs_json=?5,finished_at=?6
            WHERE run_id=?1 AND node_id=?2 AND execution_id=?3 AND attempt=?4 AND state='running'",
            params![
                event.run_id.as_str(),
                event.node_id.as_ref().map(OpaqueId::as_str),
                event.execution_id.as_ref().map(OpaqueId::as_str),
                event.payload["attempt"].as_u64(),
                serde_json::to_string(outputs)?,
                event.ts
            ],
        )?;
        if changed != 1 {
            return Err(RuntimeError::Engine("成功提交与活动执行身份不匹配".into()));
        }
        Ok(())
    }
    pub fn close_attempts(&self, id: &str, cancelled: bool) -> Result<()> {
        self.conn.execute("UPDATE node_runs SET state=?2,finished_at=?3 WHERE run_id=?1 AND state IN ('running','waiting_interaction','retrying')",params![id,if cancelled{"cancelled"}else{"interrupted"},now_rfc3339()])?;
        self.seal_operations(Some(id))
    }
    pub fn pending_interaction(
        &self,
        run: &str,
        pending: &crate::executor::PendingInteractions,
    ) -> Result<Option<Envelope>> {
        let mut stmt=self.conn.prepare("SELECT event_json FROM events WHERE run_id=?1 AND json_extract(event_json,'$.type')='node.interaction_requested' ORDER BY seq DESC")?;
        let rows = stmt.query_map([run], |r| r.get::<_, String>(0))?;
        for row in rows {
            let event: Envelope = serde_json::from_str(&row?)?;
            if event.payload["interaction_id"]
                .as_str()
                .is_some_and(|id| pending.owns(run, id))
            {
                return Ok(Some(event));
            }
        }
        Ok(None)
    }
    pub fn recovery_parent(&self, id: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT parent_id FROM run_recovery WHERE child_id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()?)
    }
    pub fn unfinished_delivery(&self, id: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM operations o WHERE o.run_id=?1 AND o.state='completed'
            AND NOT EXISTS(SELECT 1 FROM node_runs n WHERE n.run_id=o.run_id AND n.state='succeeded'
            AND (o.execution_id=n.execution_id OR instr(o.execution_id,n.execution_id||'.')=1)))",
            [id],
            |r| r.get(0),
        )?)
    }
    pub fn unresolved(&self, id: &str) -> Result<bool> {
        Ok(self.conn.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE run_id=?1 AND state IN ('outcome_unknown','in_flight'))",[id],|row|row.get(0))?)
    }
    pub fn unknown_count(&self) -> Result<u64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM operations WHERE state='outcome_unknown'",
            [],
            |r| r.get(0),
        )?)
    }
    pub fn writable(&self) -> Result<()> {
        self.transaction(|| {
            self.conn
                .execute("UPDATE operations SET state=state WHERE 0", [])?;
            Ok(())
        })
    }
}

#[test]
fn external_uncertainty_is_durable_and_never_replayed() {
    use crate::engine::Operation;
    let store = Store::open_in_memory().unwrap();
    let begin = || {
        store.record_operation(Operation::Begin {
            id: "op",
            run: "run",
            node: "a",
            execution: "ex",
            target: "gateway",
            input_digest: "digest",
        })
    };
    begin().unwrap();
    assert!(begin().is_err());
    store.seal_operations(None).unwrap();
    assert_eq!(store.unknown_count().unwrap(), 1);
    assert!(begin().is_err());
    assert!(store
        .record_operation(Operation::End {
            id: "op",
            receipt: Some("late".into())
        })
        .is_err());
}

#[test]
fn page_does_not_decode_corrupt_tail() {
    let store = Store::open_in_memory().unwrap();
    let id = "run_page".parse().unwrap();
    let doc = serde_json::from_value(serde_json::json!({"id":"wf","name":"page"})).unwrap();
    store
        .create_run(&id, &doc, RunState::Created, None)
        .unwrap();
    store
        .append_event(&Envelope::new(
            id,
            1,
            "event".parse().unwrap(),
            now_rfc3339(),
            EventType::RunCreated,
            Value::Null,
        ))
        .unwrap();
    store
        .conn
        .execute("INSERT INTO events VALUES('run_page',2,'invalid')", [])
        .unwrap();
    assert_eq!(store.event_page("run_page", 0, 1).unwrap().len(), 1);
    assert!(store.events_since("run_page", 0).is_err());
}
