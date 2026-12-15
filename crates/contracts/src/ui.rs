//! UI 契约（镜像 `schemas/v1/ui.schema.json`）。
//!
//! 扩展 UI 通过 Bridge 与宿主通信；默认无文件系统、数据库、密钥与进程权限。

use serde::{Deserialize, Serialize};
use serde_json::Value;

kemo_string_enum!(
    /// 允许的挂载点。
    MountPoint {
        NodeBody => "node_body",
        Inspector => "inspector",
        RuntimeView => "runtime_view",
        ConsoleTab => "console_tab",
        GlobalPanel => "global_panel",
        Page => "page",
        Dialog => "dialog",
    }
);

kemo_string_enum!(
    /// UI 挂载实现方式。
    UiMountKind {
        Declarative => "declarative",
        Component => "component",
    }
);

kemo_string_enum!(
    /// 扩展 UI 可声明的 Bridge 能力（声明不等于授权）。
    UiCapability {
        ReadConfig => "read_config",
        WriteConfig => "write_config",
        ReadPorts => "read_ports",
        ReadRuntime => "read_runtime",
        AssetsRead => "assets_read",
        RuntimeSubscribe => "runtime_subscribe",
        InteractionSubmit => "interaction_submit",
        OpenDialog => "open_dialog",
        RunNode => "run_node",
    }
);

/// 单个 UI 挂载声明。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UiMount {
    pub mount: MountPoint,
    pub kind: UiMountKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<crate::QualifiedRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub props: Option<Value>,
}

impl UiMount {
    /// 语义校验；空问题列表 = 通过。
    pub fn validate(&self) -> Vec<String> {
        let mut issues = Vec::new();
        if let Some(title) = &self.title {
            if title.chars().count() > 80 {
                issues.push("UI 挂载 title 超过 80 字符".to_string());
            }
        }
        if let Some(priority) = self.priority {
            if priority > 100 {
                issues.push("UI 挂载 priority 必须在 0..=100".to_string());
            }
        }
        match self.kind {
            UiMountKind::Component => {
                if self.entry.is_some() == self.component.is_some()
                    || self
                        .entry
                        .as_ref()
                        .is_some_and(|s| s.is_empty() || s.chars().count() > 300)
                {
                    issues.push("component 挂载必须在有效 entry 和 component 引用中二选一".into());
                }
                if self
                    .props
                    .as_ref()
                    .is_some_and(|p| !p.is_object() || self.component.is_none())
                {
                    issues.push("只有引用组件可声明对象形式的 props".into());
                }
                if self.schema.is_some() {
                    issues.push("component 挂载不应再声明 schema".to_string());
                }
            }
            UiMountKind::Declarative => {
                if self.component.is_some() || self.props.is_some() || self.entry.is_some() {
                    issues.push("声明式挂载不能绑定组件".into());
                }
                if !self.schema.as_ref().is_some_and(Value::is_object) {
                    issues.push("declarative 挂载需要对象形式的 schema".to_string());
                }
            }
            UiMountKind::Other(_) => {
                // 契约新增的挂载方式：当前宿主降级为不支持（告警），不视为非法。
            }
        }
        issues
    }
}

/// 扩展 UI 组件贡献的元数据。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UiComponentMeta {
    pub entry: String,
    pub mounts: Vec<MountPoint>,
    pub bridge: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub props_schema: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<UiCapability>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_mount_kinds() {
        let good = UiMount {
            mount: MountPoint::Inspector,
            kind: UiMountKind::Declarative,
            title: None,
            schema: Some(serde_json::json!({"type": "object"})),
            entry: None,
            priority: Some(50),
            component: None,
            props: None,
        };
        assert!(good.validate().is_empty());

        let bad = UiMount {
            kind: UiMountKind::Component,
            entry: None,
            ..good.clone()
        };
        assert!(!bad.validate().is_empty());
    }
}
