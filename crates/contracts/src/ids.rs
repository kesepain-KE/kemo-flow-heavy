//! 标识与版本（镜像 `schemas/v1/common.schema.json`）。
//!
//! 所有标识在反序列化时即完成校验：非法清单在加载阶段失败，不会流入注册中心。

use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use std::str::FromStr;

/// 标识校验错误。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IdError {
    #[error("invalid `{kind}`: {value:?}")]
    Invalid { kind: &'static str, value: String },
    #[error("invalid qualified ref {0:?}, expected <package-id>/<contribution-id>")]
    InvalidQualifiedRef(String),
    #[error("invalid semver {0:?}")]
    InvalidSemVer(String),
}

fn is_lower_start(c: char) -> bool {
    c.is_ascii_lowercase()
}

fn is_id_char(c: char) -> bool {
    c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')
}

fn is_opaque_start(c: char) -> bool {
    c.is_ascii_alphanumeric()
}

fn is_opaque_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-')
}

/// `^[a-z][a-z0-9._-]{2,127}$`
pub fn valid_package_id(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if is_lower_start(c))
        && (3..=128).contains(&s.len())
        && s.chars().skip(1).all(is_id_char)
}

/// `^[a-z][a-z0-9._-]{0,63}$`
pub fn valid_contribution_id(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if is_lower_start(c))
        && (1..=64).contains(&s.len())
        && s.chars().skip(1).all(is_id_char)
}

/// `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`
pub fn valid_opaque_id(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if is_opaque_start(c))
        && (1..=128).contains(&s.len())
        && s.chars().skip(1).all(is_opaque_char)
}

/// 严格 SemVer 校验（`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$`）。
pub fn valid_semver(s: &str) -> bool {
    semver::Version::parse(s).is_ok()
}

macro_rules! id_type {
    ($(#[$meta:meta])* $name:ident, $kind:literal, $validate:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
        #[serde(transparent)]
        pub struct $name(String);

        impl $name {
            #[doc = "解析并校验标识；失败时返回 `IdError::Invalid`。"]
            pub fn parse(value: impl Into<String>) -> Result<Self, IdError> {
                let value = value.into();
                if $validate(&value) {
                    Ok(Self(value))
                } else {
                    Err(IdError::Invalid { kind: $kind, value })
                }
            }

            /// 已验证的原始字面量。
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl FromStr for $name {
            type Err = IdError;
            fn from_str(s: &str) -> Result<Self, Self::Err> {
                Self::parse(s)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let raw = String::deserialize(deserializer)?;
                Self::parse(raw).map_err(serde::de::Error::custom)
            }
        }

        impl TryFrom<String> for $name {
            type Error = IdError;
            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::parse(value)
            }
        }
    };
}

id_type!(
    /// 注册包全局唯一 ID，例如 `kemo.builtin.text-tools`。
    PackageId,
    "package id",
    valid_package_id
);
id_type!(
    /// 包内唯一贡献 ID，例如 `text-transform`。
    ContributionId,
    "contribution id",
    valid_contribution_id
);
id_type!(
    /// 运行期不透明 ID（run/node/event/artifact/secret 等）。
    OpaqueId,
    "opaque id",
    valid_opaque_id
);
id_type!(
    /// 严格语义化版本。
    SemVer,
    "semver",
    valid_semver
);

/// 裸完整版本表示精确匹配；区间允许用空格或逗号连接。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct VersionRange(String);

impl VersionRange {
    fn requirement(raw: &str) -> Result<semver::VersionReq, semver::Error> {
        let raw = raw.trim();
        if valid_semver(raw) {
            return semver::VersionReq::parse(&format!("={raw}"));
        }
        let normalized = raw
            .split(',')
            .map(|group| {
                let mut result = String::new();
                for part in group.split_whitespace() {
                    if !result.is_empty() && !result.ends_with(['=', '<', '>', '^', '~']) {
                        result.push(',');
                    }
                    result.push_str(part);
                }
                result
            })
            .collect::<Vec<_>>()
            .join(",");
        semver::VersionReq::parse(&normalized)
    }

    pub fn parse(value: impl Into<String>) -> Result<Self, IdError> {
        let value = value.into();
        if (1..=128).contains(&value.len()) && Self::requirement(&value).is_ok() {
            Ok(Self(value))
        } else {
            Err(IdError::Invalid {
                kind: "version range",
                value,
            })
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn matches(&self, version: &SemVer) -> bool {
        Self::requirement(&self.0)
            .expect("已校验范围")
            .matches(&semver::Version::parse(version.as_str()).expect("已校验版本"))
    }
}

impl<'de> Deserialize<'de> for VersionRange {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Self::parse(String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

/// 跨包能力引用：`<PackageId>/<ContributionId>`。
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct QualifiedRef {
    pub package: PackageId,
    pub contribution: ContributionId,
}

impl QualifiedRef {
    pub fn parse(value: &str) -> Result<Self, IdError> {
        let (package, contribution) = value
            .split_once('/')
            .ok_or_else(|| IdError::InvalidQualifiedRef(value.to_owned()))?;
        Ok(Self {
            package: PackageId::parse(package)?,
            contribution: ContributionId::parse(contribution)?,
        })
    }
}

impl fmt::Display for QualifiedRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.package, self.contribution)
    }
}

impl FromStr for QualifiedRef {
    type Err = IdError;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl Serialize for QualifiedRef {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for QualifiedRef {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_ids() {
        assert!(valid_package_id("kemo.builtin.text-tools"));
        assert!(!valid_package_id("Kemo"));
        assert!(!valid_package_id("ab"));
        assert!(!valid_package_id("kemo/x"));
    }

    #[test]
    fn contribution_and_refs() {
        assert!(valid_contribution_id("text-transform"));
        assert!(!valid_contribution_id("-bad"));
        let q = QualifiedRef::parse("kemo.builtin.executors/typescript").unwrap();
        assert_eq!(q.to_string(), "kemo.builtin.executors/typescript");
        assert!(QualifiedRef::parse("no-slash").is_err());
    }

    #[test]
    fn ranges() {
        let v = SemVer::parse("1.2.3").unwrap();
        for r in [
            "1.2.3",
            "=1.2.3",
            "^1.0.0",
            "~1.2.0",
            "*",
            " >=1.1.0 <2.0.0",
            ">= 1.0.0, < 2.0.0",
        ] {
            assert!(VersionRange::parse(r).unwrap().matches(&v), "{r}");
        }
        for r in ["1.2.2", "~1.1.0", "^0.1.0", "<1.2.3"] {
            assert!(!VersionRange::parse(r).unwrap().matches(&v), "{r}");
        }
        assert!(serde_json::from_str::<VersionRange>(r#""bad""#).is_err());
        assert!(!valid_semver("1.0.0-01"));
    }

    #[test]
    fn semver() {
        assert!(valid_semver("0.1.0"));
        assert!(valid_semver("1.2.3-rc.1+build.5"));
        assert!(!valid_semver("01.2.3"));
        assert!(!valid_semver("1.2"));
        assert!(!valid_semver("v1.2.3"));
    }

    #[test]
    fn opaque() {
        assert!(valid_opaque_id("run_01J8:abc.def"));
        assert!(!valid_opaque_id(""));
    }
}
