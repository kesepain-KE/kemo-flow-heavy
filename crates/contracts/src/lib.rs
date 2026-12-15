//! KEMO-FLOW-HEAVY P0 契约的 Rust 类型。
//!
//! 机器可读的唯一事实源是仓库根 `schemas/v1/*.schema.json`；本 crate 是其镜像，
//! 供 Rust 内核在加载/校验/执行时使用。两边由契约测试（同一份 fixtures）约束。
//!
//! | 契约 | schema | 本 crate |
//! | --- | --- | --- |
//! | Package Manifest | `manifest.schema.json` + `common.schema.json` | [`manifest`], [`ids`] |
//! | Data & Port | `data.schema.json` | [`data`] |
//! | Executor Protocol | `executor.schema.json` | [`executor`] |
//! | Runtime Event Protocol | `events.schema.json` | [`events`] |
//! | UI Registry & Bridge | `ui.schema.json` | [`ui`] |

#[macro_use]
mod macros;

pub mod data;
pub mod events;
pub mod executor;
pub mod ids;
pub mod manifest;
pub mod ui;

pub use ids::{
    valid_contribution_id, valid_opaque_id, valid_package_id, valid_semver, ContributionId,
    IdError, OpaqueId, PackageId, QualifiedRef, SemVer, VersionRange,
};
pub use manifest::{Contribution, ContributionKind, ManifestPolicy, PackageManifest};

/// 执行器协议标识。
pub const EXECUTOR_PROTOCOL: &str = "kemo.contracts/executor/v1";
/// 运行事件协议标识。
pub const EVENTS_PROTOCOL: &str = "kemo.contracts/events/v1";
/// 扩展 UI Bridge 协议标识。
pub const UI_BRIDGE_PROTOCOL: &str = "kemo.contracts/ui-bridge/v1";

/// KEMO Gateway 独占模式下唯一允许的官方注册包。
pub const EXCLUSIVE_GATEWAY_PACKAGE: &str = "kemo.builtin.kemo-gateway";
/// KEMO Gateway 独占模式下唯一允许的 api_adapter 贡献 ID。
pub const EXCLUSIVE_GATEWAY_ADAPTER: &str = "kemo-gateway";
/// KEMO Gateway 独占模式下唯一允许的 api_adapter 协议。
pub const EXCLUSIVE_GATEWAY_PROTOCOL: &str = "kemo-gateway-v2";
/// Kemo Protocol 线协议版本。
pub const EXCLUSIVE_GATEWAY_WIRE_VERSION: &str = "2.0";

/// v1 manifest 的 `schema_version` 固定值。
pub const MANIFEST_SCHEMA_VERSION: u32 = 1;
