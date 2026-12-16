//! 计划和工作流在同一事务中更新；只持久化下一次时刻，不在停机后补发积压任务。
use super::*;
use crate::workflow::WorkflowNode;
use chrono::{DateTime, Duration, Local, NaiveTime, TimeZone};
use serde::Deserialize;

pub fn is_timer(node: &WorkflowNode) -> bool {
    node.module
        .as_ref()
        .is_some_and(|m| crate::workflow::text_tool(m, "timer"))
}

pub(super) fn disable_timers(doc: &mut WorkflowDocument) {
    for node in &mut doc.nodes {
        if is_timer(node) && node.config.is_object() {
            node.config["enabled"] = serde_json::json!(false);
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum Schedule {
    Once { at: DateTime<Utc> },
    Daily { time: NaiveTime },
    Interval { minutes: u32 },
}

fn invalid(msg: &str) -> RuntimeError {
    RuntimeError::Resource(format!("时间触发：{msg}"))
}

impl Schedule {
    fn parse(config: &Value) -> Result<Self> {
        match config["mode"].as_str() {
            Some("daily") => {
                let time =
                    NaiveTime::parse_from_str(config["time"].as_str().unwrap_or_default(), "%H:%M")
                        .map_err(|_| invalid("请填写每天的时间 HH:mm"))?;
                Ok(Self::Daily { time })
            }
            Some("interval") => {
                let minutes = config["minutes"]
                    .as_u64()
                    .filter(|v| (1..=525600).contains(v))
                    .ok_or_else(|| invalid("间隔须为 1 至 525600 的整数分钟"))?;
                Ok(Self::Interval {
                    minutes: minutes as u32,
                })
            }
            Some("once") => {
                let at = config["at"]
                    .as_str()
                    .and_then(|s| s.parse().ok())
                    .ok_or_else(|| invalid("请选择执行日期和时间"))?;
                Ok(Self::Once { at })
            }
            _ => Err(invalid("请选择触发方式")),
        }
    }

    fn next(&self, now: DateTime<Utc>) -> Option<i64> {
        match self {
            Self::Once { at } => (*at > now).then(|| at.timestamp_millis()),
            Self::Interval { minutes } => {
                Some((now + Duration::minutes(i64::from(*minutes))).timestamp_millis())
            }
            Self::Daily { time } => {
                let today = now.with_timezone(&Local).date_naive();
                // 夏令时缺失的时刻跳过；重复时刻只选第一次。
                (0..=2)
                    .filter_map(|offset| {
                        Local
                            .from_local_datetime(&(today + Duration::days(offset)).and_time(*time))
                            .earliest()
                    })
                    .find(|at| *at > now)
                    .map(|at| at.timestamp_millis())
            }
        }
    }
}

#[derive(Serialize)]
pub struct TimerStatus {
    pub next_at: Option<i64>,
    pub last_run: Option<String>,
    pub notice: Option<String>,
}

#[derive(Debug)]
pub struct DueTimer {
    pub id: String,
    pub revision: u64,
    pub due: i64,
    spec: String,
}

impl Store {
    pub(super) fn sync_timer(&self, doc: &WorkflowDocument) -> Result<()> {
        let mut timers = doc
            .nodes
            .iter()
            .filter(|n| is_timer(n) && n.config["enabled"] == true);
        let Some(node) = timers.next() else {
            self.conn.execute(
                "DELETE FROM workflow_timers WHERE workflow_id=?1",
                [&doc.id],
            )?;
            return Ok(());
        };
        if timers.next().is_some() {
            return Err(invalid("一个工作流只能启用一个定时计划"));
        }
        let schedule = Schedule::parse(&node.config)?;
        let spec = serde_json::to_string(&schedule)?;
        let existing: Option<String> = self
            .conn
            .query_row(
                "SELECT spec FROM workflow_timers WHERE workflow_id=?1",
                [&doc.id],
                |row| row.get(0),
            )
            .optional()?;
        if existing.as_ref() == Some(&spec) {
            return Ok(());
        }
        let next = schedule
            .next(Utc::now())
            .ok_or_else(|| invalid("请选择未来的时间"))?;
        self.conn.execute("INSERT INTO workflow_timers(workflow_id,spec,next_at) VALUES(?1,?2,?3)
            ON CONFLICT(workflow_id) DO UPDATE SET spec=excluded.spec,next_at=excluded.next_at,last_run=NULL,notice=NULL",
            params![doc.id,spec,next])?;
        Ok(())
    }

    pub fn timer_status(&self, id: &str) -> Result<Option<TimerStatus>> {
        Ok(self.conn.query_row("SELECT next_at,last_run,notice FROM workflow_timers t JOIN workflow_resources r USING(workflow_id)
            WHERE t.workflow_id=?1 AND r.trash_root IS NULL", [id], |row| Ok(TimerStatus {next_at:row.get(0)?,last_run:row.get(1)?,notice:row.get(2)?})).optional()?)
    }

    pub fn due_timers(&self, now: i64) -> Result<Vec<DueTimer>> {
        let mut stmt = self.conn.prepare("SELECT t.workflow_id,w.revision,t.next_at,t.spec FROM workflow_timers t
            JOIN workflows w ON w.id=t.workflow_id JOIN workflow_resources r ON r.workflow_id=t.workflow_id
            WHERE t.next_at<=?1 AND r.trash_root IS NULL ORDER BY t.next_at LIMIT 64")?;
        let rows = stmt.query_map([now], |r| {
            Ok(DueTimer {
                id: r.get(0)?,
                revision: r.get(1)?,
                due: r.get(2)?,
                spec: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// 与 create_run / run.created 共用事务。异步预检期间保存、停用、移入回收站均使旧票失效。
    pub fn advance_timer(
        &self,
        timer: &DueTimer,
        run: Option<&OpaqueId>,
        error: Option<&str>,
    ) -> Result<bool> {
        let now = Utc::now();
        let spec: Schedule = serde_json::from_str(&timer.spec)?;
        let next = match spec {
            Schedule::Once { .. } => None,
            Schedule::Interval { minutes } => {
                let step = i64::from(minutes) * 60000;
                Some(timer.due + ((now.timestamp_millis() - timer.due).max(0) / step + 1) * step)
            }
            Schedule::Daily { .. } => spec.next(now),
        };
        let busy:bool = self.conn.query_row("SELECT EXISTS(SELECT 1 FROM runs WHERE workflow_id=?1 AND state IN ('created','running','waiting_interaction','paused','cancelling'))", [&timer.id], |row| row.get(0))?;
        let notice = if busy {
            Some("上次运行尚未结束，本次已跳过")
        } else if now.timestamp_millis() - timer.due >= 60000 {
            Some("已错过触发时间，本次不补跑")
        } else {
            error
        };
        let started = run.filter(|_| notice.is_none()).map(OpaqueId::as_str);
        let changed = self.conn.execute(
            "UPDATE workflow_timers SET next_at=?1,last_run=COALESCE(?2,last_run),notice=?3
            WHERE workflow_id=?4 AND next_at=?5 AND spec=?6 AND EXISTS(
            SELECT 1 FROM workflows w JOIN workflow_resources r ON r.workflow_id=w.id
            WHERE w.id=?4 AND w.revision=?7 AND r.trash_root IS NULL)",
            params![
                next,
                started,
                notice,
                timer.id,
                timer.due,
                timer.spec,
                timer.revision
            ],
        )?;
        Ok(changed == 1 && started.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> WorkflowDocument {
        serde_json::from_value(json!({"id":"flow","name":"触发测试","nodes":[
            {"id":"clock","module":"kemo.builtin.text-tools/timer","config":{"enabled":true,"mode":"interval","minutes":5}}
        ]})).unwrap()
    }

    #[test]
    fn restart_busy_stale_and_duplicate_tickets() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("test.db");
        let mut doc = fixture();
        let store = Store::open(&db).unwrap();
        store.save_workflow(&mut doc).unwrap();
        let now = Utc::now().timestamp_millis();
        store
            .conn
            .execute("UPDATE workflow_timers SET next_at=?1", [now])
            .unwrap();
        drop(store);
        let store = Store::open(&db).unwrap();
        let ticket = store.due_timers(now).unwrap().pop().unwrap();
        let run: OpaqueId = "run_t".parse().unwrap();
        store.save_workflow(&mut doc).unwrap();
        assert!(!store.advance_timer(&ticket, Some(&run), None).unwrap());
        let current = store.due_timers(now).unwrap().pop().unwrap();
        store
            .create_run(&run, &doc, RunState::WaitingInteraction, None)
            .unwrap();
        assert!(!store.advance_timer(&current, Some(&run), None).unwrap());
        let status = store.timer_status("flow").unwrap().unwrap();
        assert_eq!(status.next_at, Some(now + 300000));
        assert!(status.notice.unwrap().contains("尚未结束"));
        assert!(status.last_run.is_none());
        store
            .set_run_state(&run, RunState::Succeeded, None)
            .unwrap();
        store
            .conn
            .execute("UPDATE workflow_timers SET next_at=?1", [now])
            .unwrap();
        assert!(store.advance_timer(&current, Some(&run), None).unwrap());
        assert!(!store.advance_timer(&current, Some(&run), None).unwrap());
        assert_eq!(
            store
                .timer_status("flow")
                .unwrap()
                .unwrap()
                .last_run
                .as_deref(),
            Some("run_t")
        );
    }

    #[test]
    fn copies_and_restores_do_not_arm_background_work() {
        let store = Store::open_in_memory().unwrap();
        let mut doc = fixture();
        store.save_workflow(&mut doc).unwrap();
        let edit = |body| {
            store
                .edit_resources(serde_json::from_value(body).unwrap())
                .unwrap()
        };
        let copy = edit(json!({"action":"copy","ids":["flow"]})).remove(0);
        assert!(store.timer_status(&copy).unwrap().is_none());
        assert!(store.timer_status("flow").unwrap().is_some());
        edit(json!({"action":"trash","ids":["flow"],"expected":["flow"]}));
        assert!(store.due_timers(i64::MAX).unwrap().is_empty());
        edit(json!({"action":"restore","ids":["flow"]}));
        for id in [copy.as_str(), "flow"] {
            assert!(store.timer_status(id).unwrap().is_none());
            assert_eq!(
                store.workflow(id).unwrap().unwrap().nodes[0].config["enabled"],
                false
            );
        }
    }

    #[test]
    fn daily_has_a_future_slot_and_rejects_invalid_times() {
        let schedule = Schedule::parse(&json!({"mode":"daily","time":"09:30"})).unwrap();
        let now = Utc::now();
        let next = schedule.next(now).unwrap();
        assert!(next > now.timestamp_millis());
        assert_eq!(
            Local
                .timestamp_millis_opt(next)
                .unwrap()
                .format("%H:%M")
                .to_string(),
            "09:30"
        );
        assert!(Schedule::parse(&json!({"mode":"daily","time":"25:00"})).is_err());
    }
}
