use super::OpaqueId;
use crate::cas::ContentStore;

pub(super) fn execution() -> OpaqueId {
    format!("exec_{}", uuid::Uuid::new_v4().simple())
        .parse()
        .expect("执行 ID")
}

/// 作用域为首次运行或父调用的操作 ID，重试不增加轮次。
pub(super) fn operation(scope: &str, node: &str, round: u32) -> String {
    let digest =
        ContentStore::digest(&serde_json::to_vec(&(scope, node, round)).expect("标识序列化"));
    format!("op_{digest}")
}

#[test]
fn distinct_invocations() {
    let first = operation("run1", "outer", 1);
    assert_eq!(first, operation("run1", "outer", 1));
    for other in [
        operation("run2", "outer", 1),
        operation("run1", "outer", 2),
        operation("run1", "other", 1),
    ] {
        assert_ne!(operation(&first, "child", 1), operation(&other, "child", 1));
    }
}

/// 外部操作与节点状态分开。receipt 仅为执行器输出摘要，不是上游计费证明。
pub enum Operation<'a> {
    Begin {
        id: &'a str,
        run: &'a str,
        node: &'a str,
        execution: &'a str,
        target: &'a str,
        input_digest: &'a str,
    },
    End {
        id: &'a str,
        receipt: Option<String>,
    },
}
pub type Journal = std::sync::Arc<dyn Fn(Operation<'_>) -> crate::Result<()> + Send + Sync>;
pub(super) fn failure(e: crate::RuntimeError) -> (super::ExecutorFailure, bool) {
    (
        super::ExecutorFailure::new(
            kemo_contracts::executor::ExecutorErrorCode::InternalError,
            e.to_string(),
        ),
        false,
    )
}

pub fn requires_journal(
    registry: &super::Registry,
    reference: &kemo_contracts::ids::QualifiedRef,
) -> bool {
    reference.package.as_str() == "kemo.builtin.kemo-gateway"
        || reference.to_string() == "kemo.builtin.document-tools/literature"
        || registry
            .module(reference)
            .is_none_or(|m| m.source != crate::discovery::ExtensionSource::Builtin)
}
