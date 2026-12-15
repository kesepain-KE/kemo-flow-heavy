//! 节点级缓存（Phase 2）。
//!
//! 只有 manifest 中声明 `cacheable: true` 的模块会参与缓存。缓存键由
//! “包版本 + 模块引用 + 节点配置 + 配置输入 + 数据输入”组成的内容指纹决定，
//! 任意一项变化都会自然失效；缓存值包含输出、物化产物与控制信号。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use kemo_contracts::data::DataValue;
use kemo_contracts::executor::ControlOutput;

use crate::cas::MaterializedArtifact;

/// 缓存值格式版本；结构变化时必须递增，使旧缓存自然失效。
pub const CACHE_FORMAT_VERSION: u32 = 2;

/// 一次成功执行的缓存快照。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CachedNodeOutput {
    pub outputs: BTreeMap<String, Vec<DataValue>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<MaterializedArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control: Option<ControlOutput>,
}

/// 缓存后端抽象；服务端用 SQLite 实现，测试用内存实现。
pub trait NodeCacheStore: Send + Sync {
    fn get(&self, key: &str) -> Option<CachedNodeOutput>;
    fn put(&self, key: &str, value: &CachedNodeOutput);
}

/// 计算节点缓存键（sha256 十六进制）。
pub fn compute_key(
    module_ref: &str,
    package_id: &str,
    package_version: &str,
    config: &Value,
    config_inputs: &BTreeMap<String, Value>,
    inputs: &BTreeMap<String, Vec<DataValue>>,
) -> String {
    let payload = serde_json::json!({
        "v": CACHE_FORMAT_VERSION,
        "module": module_ref,
        "package": package_id,
        "version": package_version,
        "config": config,
        "config_inputs": config_inputs,
        "inputs": inputs,
    });
    let encoded = serde_json::to_vec(&payload).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(encoded);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use kemo_contracts::data::{DataType, DataValue, Dimension};
    use serde_json::json;

    fn text(value: &str) -> DataValue {
        DataValue {
            data_type: DataType::String,
            custom_type: None,
            dimension: Dimension::Single,
            value: Some(json!(value)),
        }
    }

    #[test]
    fn key_is_stable_and_sensitive() {
        let mut inputs = BTreeMap::new();
        inputs.insert("text_in".to_string(), vec![text("hello")]);
        let config = json!({"mode": "upper"});
        let empty = BTreeMap::new();
        let first = compute_key(
            "kemo.demo/x",
            "kemo.demo",
            "0.1.0",
            &config,
            &empty,
            &inputs,
        );
        let second = compute_key(
            "kemo.demo/x",
            "kemo.demo",
            "0.1.0",
            &config,
            &empty,
            &inputs,
        );
        assert_eq!(first, second);
        assert_eq!(first.len(), 64);
        let changed = compute_key(
            "kemo.demo/x",
            "kemo.demo",
            "0.1.1",
            &config,
            &empty,
            &inputs,
        );
        assert_ne!(first, changed);
    }
}
