//! 执行器协议（镜像 `schemas/v1/executor.schema.json`）。
//!
//! process 传输使用 NDJSON：stdout 每行一条 JSON 消息，stderr 仅作诊断。
//! 握手顺序：执行器先发 `hello`，核心回 `hello_ack`，随后才可派发 `execute`。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::data::{ControlSignal, DataValue, Port};
use crate::ids::{OpaqueId, QualifiedRef, SemVer};

/// 协议标识。
pub const PROTOCOL: &str = crate::EXECUTOR_PROTOCOL;

kemo_string_enum!(
    /// 执行器错误码。
    ExecutorErrorCode {
        ProtocolError => "EXECUTOR_PROTOCOL_ERROR",
        Crash => "EXECUTOR_CRASH",
        Timeout => "EXECUTOR_TIMEOUT",
        Unavailable => "EXECUTOR_UNAVAILABLE",
        InvalidInput => "INVALID_INPUT",
        InvalidOutput => "INVALID_OUTPUT",
        ConfigInvalid => "CONFIG_INVALID",
        PermissionDenied => "PERMISSION_DENIED",
        ResourceExhausted => "RESOURCE_EXHAUSTED",
        Cancelled => "CANCELLED",
        InteractionFailed => "INTERACTION_FAILED",
        ContractViolation => "CONTRACT_VIOLATION",
        InternalError => "INTERNAL_ERROR",
    }
);

/// 环境变量映射。
pub type EnvMap = BTreeMap<String, String>;

/// 执行器错误。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutorError {
    pub code: ExecutorErrorCode,
    pub message: String,
    pub retryable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
}

/// 执行器自报能力（宿主不得把未验证能力当作已生效）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutorCapabilities {
    #[serde(default)]
    pub streaming: bool,
    #[serde(default)]
    pub cancel: bool,
    #[serde(default)]
    pub interaction: bool,
    /// 执行器是否声明可常驻复用（由 `ExecutorManager::execute_resident` 复用进程）。
    #[serde(default)]
    pub resident: bool,
    #[serde(default)]
    pub artifacts: bool,
    #[serde(default)]
    pub resume: bool,
}

/// 宿主强制的执行器限制。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutorLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrency: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_log_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_line_bytes: Option<u64>,
}

/// 宿主物化出的只读资产。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MaterializedAsset {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

/// 执行器写出的暂存文件（相对 `context.output_dir`，不得越界）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StagedFile {
    pub staged_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

/// 执行绑定。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionBinding {
    pub executor: QualifiedRef,
    pub entry: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
}

/// 执行上下文。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionContext {
    pub workspace_path: String,
    /// 产物必须写入此目录。
    pub output_dir: String,
    pub temp_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<EnvMap>,
    /// 宿主按授权解析后的密钥环境变量；执行器不得写入日志、事件或产物。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secrets: Option<EnvMap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_vars: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assets: Option<BTreeMap<String, MaterializedAsset>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<ExecutorLimits>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_epoch_ms: Option<u64>,
}

/// 结果中的控制信号。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlOutput {
    pub signal: ControlSignal,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

/// 执行指标。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionMetrics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_input: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_output: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artifact_count: Option<u64>,
}

/// 执行器 → 核心：握手。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hello {
    pub protocol: String,
    pub executor: ExecutorIdentity,
    pub languages: Vec<String>,
    pub capabilities: ExecutorCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<ExecutorLimits>,
}

/// 执行器身份。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutorIdentity {
    pub id: QualifiedRef,
    pub version: SemVer,
}

/// 核心 → 执行器：握手应答。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloAck {
    pub protocol: String,
    pub limits: ExecutorLimits,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected_reason: Option<String>,
}

fn default_attempt() -> u32 {
    1
}

/// 核心 → 执行器：派发执行。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Execute {
    pub protocol: String,
    pub request_id: OpaqueId,
    pub run_id: OpaqueId,
    pub node_id: OpaqueId,
    #[serde(default = "default_attempt")]
    pub attempt: u32,
    pub binding: ExecutionBinding,
    /// 按端口 ID 分组；single 端口数组长度为 1，list 端口为多项。
    pub inputs: BTreeMap<String, Vec<DataValue>>,
    /// 宿主期望的输出端口声明，执行器返回的输出必须与之一致。
    pub outputs_contract: Vec<Port>,
    #[serde(default)]
    pub config: Value,
    /// 配置总线解析结果：config input id → 提供方配置（Phase 1）。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_inputs: BTreeMap<String, Value>,
    pub context: ExecutionContext,
}

/// 执行器 → 核心：日志。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Log {
    pub request_id: OpaqueId,
    pub level: LogLevel,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

kemo_string_enum!(
    /// 日志级别。
    LogLevel {
        Debug => "debug",
        Info => "info",
        Warn => "warn",
        Error => "error",
    }
);

/// 执行器 → 核心：进度。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Progress {
    pub request_id: OpaqueId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// 执行器 → 核心：交互请求。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionRequest {
    pub request_id: OpaqueId,
    pub interaction_id: OpaqueId,
    pub schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_decision: Option<Value>,
}

/// 核心 → 执行器：交互应答。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionResponse {
    pub request_id: OpaqueId,
    pub interaction_id: OpaqueId,
    pub decision: Value,
}

/// 执行器 → 核心：执行结果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExecutionResult {
    pub request_id: OpaqueId,
    /// 媒体/文件类型的 value 必须使用 [`StagedFile`]；宿主负责导入 CAS 并改写为 AssetRef。
    pub outputs: BTreeMap<String, Vec<DataValue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control: Option<ControlOutput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<ExecutionMetrics>,
}

/// 执行器 → 核心：执行失败。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorMessage {
    pub request_id: OpaqueId,
    pub error: ExecutorError,
}

/// 核心 → 执行器：取消。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cancel {
    pub request_id: OpaqueId,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
}

/// 执行器 → 核心：已取消。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cancelled {
    pub request_id: OpaqueId,
}

/// 核心 → 执行器：优雅退出。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Shutdown {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
}

/// 执行器 → 核心：退出确认。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ShutdownAck {}

/// 核心 → 执行器 消息。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CoreToExecutor {
    HelloAck(HelloAck),
    Execute(Box<Execute>),
    Cancel(Cancel),
    InteractionResponse(InteractionResponse),
    Shutdown(Shutdown),
}

/// 执行器 → 核心 消息。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExecutorToCore {
    Hello(Hello),
    Log(Log),
    Progress(Progress),
    InteractionRequest(InteractionRequest),
    Result(ExecutionResult),
    Error(ErrorMessage),
    Cancelled(Cancelled),
    ShutdownAck(ShutdownAck),
}

/// 序列化一条 NDJSON 消息（不含换行）。
pub fn encode_line<T: Serialize>(message: &T) -> Result<String, serde_json::Error> {
    serde_json::to_string(message)
}

/// 解析一条 NDJSON 消息。
pub fn decode_executor_line(line: &str) -> Result<ExecutorToCore, serde_json::Error> {
    serde_json::from_str(line)
}

/// 解析核心消息（测试/适配器用）。
pub fn decode_core_line(line: &str) -> Result<CoreToExecutor, serde_json::Error> {
    serde_json::from_str(line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn executor_hello_roundtrip() {
        let hello = ExecutorToCore::Hello(Hello {
            protocol: PROTOCOL.to_string(),
            executor: ExecutorIdentity {
                id: "kemo.builtin.executors/typescript".parse().unwrap(),
                version: "0.1.0".parse().unwrap(),
            },
            languages: vec!["typescript".into()],
            capabilities: ExecutorCapabilities {
                streaming: true,
                cancel: true,
                ..Default::default()
            },
            limits: None,
        });
        let line = encode_line(&hello).unwrap();
        let parsed = decode_executor_line(&line).unwrap();
        assert_eq!(parsed, hello);
        assert!(line.contains("\"type\":\"hello\""));
    }

    #[test]
    fn execute_has_default_attempt() {
        let raw = json!({
            "type": "execute",
            "protocol": PROTOCOL,
            "request_id": "req_1",
            "run_id": "run_1",
            "node_id": "node_1",
            "binding": { "executor": "kemo.builtin.executors/typescript", "entry": "echo.ts" },
            "inputs": { "text": [{ "data_type": "string", "dimension": "single", "value": "hello" }] },
            "outputs_contract": [],
            "config": {},
            "context": { "workspace_path": "ws", "output_dir": "out", "temp_dir": "tmp" }
        });
        let message: CoreToExecutor = serde_json::from_value(raw.clone()).unwrap();
        match &message {
            CoreToExecutor::Execute(execute) => assert_eq!(execute.attempt, 1),
            other => panic!("unexpected {other:?}"),
        }
        let encoded = encode_line(&message).unwrap();
        let mut expected = raw;
        expected["attempt"] = json!(1);
        assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), expected);
        assert_eq!(decode_core_line(&encoded).unwrap(), message);
    }
}
