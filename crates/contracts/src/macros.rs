//! 契约枚举宏：已知值 ↔ 字符串，未知值降级保留（v1 内新增枚举值消费方不得崩溃）。

macro_rules! kemo_string_enum {
    ($(#[$doc:meta])* $name:ident { $($variant:ident => $lit:literal),* $(,)? }) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub enum $name {
            $($variant,)*
            /// 契约新增而本实现未知的值；消费方必须降级（忽略/告警），不得崩溃。
            Other(String),
        }

        impl $name {
            /// 契约字面量。
            pub fn as_str(&self) -> &str {
                match self {
                    $(Self::$variant => $lit,)*
                    Self::Other(raw) => raw.as_str(),
                }
            }

            /// 已知值构造；未知值返回 `None`。
            pub fn from_known(value: &str) -> Option<Self> {
                match value {
                    $($lit => Some(Self::$variant),)*
                    _ => None,
                }
            }

            /// 是否为 v1 契约中的已定义值。
            pub fn is_known(&self) -> bool {
                !matches!(self, Self::Other(_))
            }
        }

        impl std::fmt::Display for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let raw = String::deserialize(deserializer)?;
                Ok(Self::from_known(&raw).unwrap_or(Self::Other(raw)))
            }
        }
    };
}
