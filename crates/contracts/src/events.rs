//! 运行时事件协议（镜像 `schemas/v1/events.schema.json`）。
//!
//! 事件按 run 归属，`seq` 在 run 内单调递增（从 1 开始）。持久化事件是事实源，
//! 客户端断线重连按 `since_seq` 回放；未持久化的瞬时 delta 不属于本协议。

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ids::OpaqueId;

/// 协议标识。
pub const PROTOCOL: &str = crate::EVENTS_PROTOCOL;

kemo_string_enum!(
    /// Run 状态。
    RunState {
        Created => "created",
        Running => "running",
        WaitingInteraction => "waiting_interaction",
        Paused => "paused",
        Succeeded => "succeeded",
        Failed => "failed",
        Cancelling => "cancelling",
        Cancelled => "cancelled",
        Interrupted => "interrupted",
    }
);

kemo_string_enum!(
    /// 节点执行状态。
    NodeState {
        Pending => "pending",
        Ready => "ready",
        Queued => "queued",
        Running => "running",
        WaitingInteraction => "waiting_interaction",
        Suspended => "suspended",
        Retrying => "retrying",
        Succeeded => "succeeded",
        Failed => "failed",
        Skipped => "skipped",
        Cancelling => "cancelling",
        Cancelled => "cancelled",
        Interrupted => "interrupted",
    }
);

kemo_string_enum!(
    /// 事件类型（22 种，必须与 `events.schema.json#/$defs/EventType` 完全一致）。
    EventType {
        RunCreated => "run.created",
        RunStateChanged => "run.state_changed",
        RunWaitingInteraction => "run.waiting_interaction",
        RunResumed => "run.resumed",
        RunFinished => "run.finished",
        NodeStateChanged => "node.state_changed",
        NodeStarted => "node.started",
        NodeProgress => "node.progress",
        NodeLog => "node.log",
        NodeArtifact => "node.artifact",
        NodeInteractionRequested => "node.interaction_requested",
        NodeInteractionResolved => "node.interaction_resolved",
        NodeSucceeded => "node.succeeded",
        NodeFailed => "node.failed",
        NodeSkipped => "node.skipped",
        NodeRetryScheduled => "node.retry_scheduled",
        NodeCacheHit => "node.cache_hit",
        CheckpointCreated => "checkpoint.created",
        BudgetExceeded => "budget.exceeded",
        LoopIteration => "loop.iteration",
        ControlSignal => "control.signal",
        Warning => "warning",
    }
);

/// 错误信息。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventErrorInfo {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

/// 事件信封。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    pub protocol: String,
    pub run_id: OpaqueId,
    /// 在 run 内单调递增，从 1 开始。
    pub seq: u64,
    pub event_id: OpaqueId,
    /// RFC 3339 UTC 时间戳。
    pub ts: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<OpaqueId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_id: Option<OpaqueId>,
    #[serde(rename = "type")]
    pub event_type: EventType,
    pub payload: Value,
}

impl Envelope {
    /// 构造事件信封（payload 必须是 JSON object，由调用方保证语义）。
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        run_id: OpaqueId,
        seq: u64,
        event_id: OpaqueId,
        ts: impl Into<String>,
        event_type: EventType,
        payload: Value,
    ) -> Self {
        Self {
            protocol: PROTOCOL.to_string(),
            run_id,
            seq,
            event_id,
            ts: ts.into(),
            node_id: None,
            execution_id: None,
            event_type,
            payload,
        }
    }

    /// 是否节点事件。
    pub fn is_node_event(&self) -> bool {
        self.event_type.as_str().starts_with("node.")
    }

    /// 边沿校验：协议、seq、payload 形状、节点事件必须带 node_id。
    pub fn validate(&self) -> Result<(), String> {
        if self.protocol != PROTOCOL {
            return Err(format!("事件协议不匹配：{}", self.protocol));
        }
        if self.seq == 0 {
            return Err("事件 seq 必须从 1 开始".to_string());
        }
        if !self.payload.is_object() {
            return Err("事件 payload 必须是 JSON object".to_string());
        }
        if self.is_node_event() && self.node_id.is_none() {
            return Err("节点事件必须携带 node_id".to_string());
        }
        Ok(())
    }
}

/// 解析一行事件 JSON。
pub fn decode_envelope(line: &str) -> Result<Envelope, serde_json::Error> {
    serde_json::from_str(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn envelope(event_type: EventType) -> Envelope {
        Envelope::new(
            "run_1".parse().unwrap(),
            1,
            "evt_1".parse().unwrap(),
            "2026-01-01T00:00:00Z",
            event_type,
            json!({}),
        )
    }

    #[test]
    fn validate_rejects_zero_seq() {
        let mut ev = envelope(EventType::RunCreated);
        ev.seq = 0;
        assert!(ev.validate().is_err());
    }

    #[test]
    fn node_event_requires_node_id() {
        let mut ev = envelope(EventType::NodeStarted);
        assert!(ev.is_node_event());
        assert!(ev.validate().is_err());
        ev.node_id = Some("node_1".parse().unwrap());
        assert!(ev.validate().is_ok());
    }

    #[test]
    fn unknown_event_type_is_preserved() {
        let raw = json!({
            "protocol": PROTOCOL,
            "run_id": "run_1",
            "seq": 3,
            "event_id": "evt_3",
            "ts": "2026-01-01T00:00:03Z",
            "type": "run.future_type",
            "payload": {}
        });
        let parsed: Envelope = serde_json::from_value(raw).unwrap();
        assert!(!parsed.event_type.is_known());
        assert_eq!(parsed.event_type.as_str(), "run.future_type");
        let encoded = serde_json::to_value(&parsed).unwrap();
        assert_eq!(encoded["type"], "run.future_type");
    }

    #[test]
    fn run_state_roundtrip_unknown() {
        let state: RunState = serde_json::from_str("\"future_state\"").unwrap();
        assert!(!state.is_known());
        assert_eq!(serde_json::to_string(&state).unwrap(), "\"future_state\"");
    }
}
