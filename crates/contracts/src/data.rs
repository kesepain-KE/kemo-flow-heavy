//! 数据与端口契约（镜像 `schemas/v1/data.schema.json`）。
//!
//! 静态连线校验与运行时验收的唯一依据：类型、维度、引用类型不做隐式转换。

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ids::QualifiedRef;

kemo_string_enum!(
    /// 基础类型。
    PrimitiveType {
        String => "string",
        Integer => "integer",
        Float => "float",
        Boolean => "boolean",
        Null => "null",
        Object => "object",
        Array => "array",
    }
);

kemo_string_enum!(
    /// 媒体类型（值必须是引用对象，不得内联二进制）。
    MediaType {
        Image => "image",
        Video => "video",
        Audio => "audio",
        File => "file",
    }
);

kemo_string_enum!(
    /// 引用类型（彼此之间不可隐式转换）。
    RefType {
        AssetRef => "asset_ref",
        ArtifactRef => "artifact_ref",
        SecretRef => "secret_ref",
        ConfigRef => "config_ref",
    }
);

kemo_string_enum!(
    /// 端口/值类型全集的扁平表示（draft `DataType` oneOf）。
    DataType {
        String => "string",
        Integer => "integer",
        Float => "float",
        Boolean => "boolean",
        Null => "null",
        Object => "object",
        Array => "array",
        Image => "image",
        Video => "video",
        Audio => "audio",
        File => "file",
        AssetRef => "asset_ref",
        ArtifactRef => "artifact_ref",
        SecretRef => "secret_ref",
        ConfigRef => "config_ref",
        Custom => "custom",
    }
);

impl DataType {
    pub fn is_media(&self) -> bool {
        matches!(self, Self::Image | Self::Video | Self::Audio | Self::File)
    }

    pub fn is_ref(&self) -> bool {
        matches!(
            self,
            Self::AssetRef | Self::ArtifactRef | Self::SecretRef | Self::ConfigRef
        )
    }

    pub fn is_primitive(&self) -> bool {
        matches!(
            self,
            Self::String
                | Self::Integer
                | Self::Float
                | Self::Boolean
                | Self::Null
                | Self::Object
                | Self::Array
        )
    }
}

kemo_string_enum!(
    /// 维度：`single` 与 `list` 不隐式互转。
    Dimension {
        Single => "single",
        List => "list",
    }
);

kemo_string_enum!(PortDirection { Input => "input", Output => "output" });
kemo_string_enum!(BindingKind { Data => "data", Control => "control", Config => "config" });
kemo_string_enum!(
    ControlSignal {
        Release => "release",
        Route => "route",
        Retry => "retry",
        Abort => "abort",
        Approve => "approve",
        Reject => "reject",
        Skip => "skip",
    }
);

/// 端口 ID：`^[A-Za-z_][A-Za-z0-9_]{0,63}$`。
pub fn valid_port_id(value: &str) -> bool {
    let mut chars = value.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && (1..=64).contains(&value.len())
        && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 端口约束。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PortConstraints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_types: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_extensions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub json_schema: Option<Value>,
    #[serde(rename = "enum", default, skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maximum: Option<f64>,
}

/// 端口声明。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Port {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub data_type: DataType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_type: Option<QualifiedRef>,
    pub dimension: Dimension,
    #[serde(default = "default_true")]
    pub required: bool,
    #[serde(rename = "default", default)]
    pub default_value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub constraints: Option<PortConstraints>,
}

fn default_true() -> bool {
    true
}

impl Default for Port {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: None,
            description: None,
            data_type: DataType::String,
            custom_type: None,
            dimension: Dimension::Single,
            required: true,
            default_value: None,
            constraints: None,
        }
    }
}

impl Port {
    /// 语义校验；返回人类可读的问题列表（空 = 通过）。
    pub fn validate(&self) -> Vec<String> {
        let mut issues = Vec::new();
        if !valid_port_id(&self.id) {
            issues.push(format!(
                "端口 ID {:?} 不合法（应为 [A-Za-z_][A-Za-z0-9_]{{0,63}}）",
                self.id
            ));
        }
        if let Some(label) = &self.label {
            if label.is_empty() || label.chars().count() > 80 {
                issues.push(format!("端口 {:?} 的 label 长度必须在 1..=80", self.id));
            }
        }
        if let Some(description) = &self.description {
            if description.chars().count() > 500 {
                issues.push(format!("端口 {:?} 的 description 超过 500 字符", self.id));
            }
        }
        if self.data_type == DataType::Custom && self.custom_type.is_none() {
            issues.push(format!(
                "端口 {:?} 声明 custom 类型但缺少 custom_type",
                self.id
            ));
        }
        if self.data_type != DataType::Custom && self.custom_type.is_some() {
            issues.push(format!(
                "端口 {:?} 仅在 data_type=custom 时可设置 custom_type",
                self.id
            ));
        }
        if self.data_type.is_media() {
            if let Some(default) = &self.default_value {
                if !default.is_object() {
                    issues.push(format!(
                        "端口 {:?} 为媒体类型，default 必须是引用对象而不是内联值",
                        self.id
                    ));
                }
            }
        }
        if let Some(c) = &self.constraints {
            if let (Some(min), Some(max)) = (c.min_length, c.max_length) {
                if min > max {
                    issues.push(format!("端口 {:?} 的 min_length 大于 max_length", self.id));
                }
            }
            if let (Some(min), Some(max)) = (c.minimum, c.maximum) {
                if min > max {
                    issues.push(format!("端口 {:?} 的 minimum 大于 maximum", self.id));
                }
            }
            if let Some(exts) = &c.file_extensions {
                for ext in exts {
                    if !(ext.starts_with('.')
                        && ext.len() > 1
                        && ext[1..].chars().all(|ch| ch.is_ascii_alphanumeric()))
                    {
                        issues.push(format!("端口 {:?} 的文件扩展名 {ext:?} 不合法", self.id));
                    }
                }
            }
        }
        issues
    }
}

/// 静态连线兼容结论。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortCompatibility {
    /// 可以连接。
    Compatible,
    /// 静态无法判定（例如 object 的 json_schema 仅部分支持），运行时再校验。
    Unknown(String),
    /// 不可连接。
    Incompatible(String),
}

/// 静态连线校验（数据端口）。
pub fn check_port_compatibility(source: &Port, target: &Port) -> PortCompatibility {
    if source.dimension != target.dimension {
        return PortCompatibility::Incompatible(format!(
            "维度不一致：{} → {}",
            source.dimension, target.dimension
        ));
    }
    if source.data_type != target.data_type {
        return PortCompatibility::Incompatible(format!(
            "类型不一致：{} → {}",
            source.data_type, target.data_type
        ));
    }
    if source.data_type == DataType::Custom && source.custom_type != target.custom_type {
        return PortCompatibility::Incompatible(format!(
            "custom 类型不一致：{} → {}",
            source
                .custom_type
                .as_ref()
                .map(ToString::to_string)
                .unwrap_or_default(),
            target
                .custom_type
                .as_ref()
                .map(ToString::to_string)
                .unwrap_or_default()
        ));
    }
    match source.data_type {
        DataType::Object | DataType::Array => {
            PortCompatibility::Unknown("结构化数据需要在运行时按 json_schema 校验".into())
        }
        _ => PortCompatibility::Compatible,
    }
}

/// 内容寻址资产引用（`sha256:<hex>`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssetRef {
    pub asset_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

/// 运行产物引用。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactRef {
    pub run_id: String,
    pub node_id: String,
    pub port_id: String,
    pub artifact_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
}

/// 密钥引用（只保存引用，明文永不进入契约对象）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecretRef {
    pub secret_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

/// 配置引用（可锁定快照版本，避免运行期漂移）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigRef {
    pub config_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// 运行时数据封套：`value` 依据 `data_type`/`dimension` 解释；媒体与引用类型必须给 Ref 对象。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DataValue {
    pub data_type: DataType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_type: Option<QualifiedRef>,
    pub dimension: Dimension,
    #[serde(default)]
    pub value: Option<Value>,
}

impl DataValue {
    /// 语义校验；空问题列表 = 通过。
    pub fn validate(&self) -> Vec<String> {
        let mut issues = Vec::new();
        if self.data_type == DataType::Custom && self.custom_type.is_none() {
            issues.push("data_type=custom 时缺少 custom_type".into());
        }
        if self.data_type.is_media() {
            let ok = self.value.as_ref().is_some_and(|v| {
                v.is_object()
                    && ["asset_id", "run_id", "artifact_id"]
                        .iter()
                        .any(|k| v.get(*k).is_some())
            });
            if !ok {
                issues.push("媒体/引用类型必须内联对应的 Ref 对象".into());
            }
        }
        issues
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn port(id: &str, data_type: DataType, dimension: Dimension) -> Port {
        Port {
            id: id.into(),
            data_type,
            dimension,
            ..Default::default()
        }
    }

    #[test]
    fn dimension_mismatch_is_incompatible() {
        let a = port("out", DataType::String, Dimension::Single);
        let b = port("in", DataType::String, Dimension::List);
        assert!(matches!(
            check_port_compatibility(&a, &b),
            PortCompatibility::Incompatible(_)
        ));
    }

    #[test]
    fn object_is_unknown_at_static_time() {
        let a = port("out", DataType::Object, Dimension::Single);
        let b = port("in", DataType::Object, Dimension::Single);
        assert!(matches!(
            check_port_compatibility(&a, &b),
            PortCompatibility::Unknown(_)
        ));
    }

    #[test]
    fn custom_requires_custom_type() {
        let mut p = port("out", DataType::Custom, Dimension::Single);
        p.custom_type = Some("kemo.builtin.types/url".parse().unwrap());
        assert!(p.validate().is_empty());
        p.custom_type = None;
        assert!(!p.validate().is_empty());
    }
}
