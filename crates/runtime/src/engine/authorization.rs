use super::*;

pub(super) const GATE: &str = "kemo.builtin.text-tools/approve";

/// 票据只对不可变工作流快照上的本次尝试有效。仅列出数据/控制依赖，不把独立分支误称为受保护。
pub(super) fn scope(
    workflow: &ResolvedWorkflow,
    node: &ResolvedNode,
    operation: &str,
    round: u32,
    attempt: u32,
    input_digest: &str,
    text: Option<&str>,
) -> Value {
    let mut protected = BTreeSet::from([node.definition.id.clone()]);
    loop {
        let before = protected.len();
        for edge in &workflow.document.edges {
            if matches!(edge.kind.as_str(), "data" | "control")
                && protected.contains(&edge.source_node)
            {
                protected.insert(edge.target_node.clone());
            }
        }
        if protected.len() == before {
            break;
        }
    }
    protected.remove(&node.definition.id);
    let targets: Vec<_> = protected
        .iter()
        .filter_map(|id| workflow.node(id))
        .map(|target| {
            let config = &target.definition.config;
            json!({"node":target.definition.id,"module":target.module.reference.to_string(),
            "config_digest":digest(config),"file_name":config.get("file_name")})
        })
        .collect();
    json!({"workflow_id":workflow.document.id,"revision":workflow.document.revision,"workflow_digest":digest(&workflow.document),
        "operation_id":operation,"round":round,"attempt":attempt,"target":node.module.reference.to_string(),
        "input_digest":input_digest,
        "text_sha256":text,"targets":targets,
        "mode":if node.module.reference.to_string()!=GATE {"interaction"} else if node.definition.config["mode"]=="opinion" {"opinion"} else {"authorize"}})
}
fn digest(value: &impl serde::Serialize) -> String {
    ContentStore::digest(&serde_json::to_vec(value).expect("仅序列化契约值"))
}

pub(super) fn bind(mut scope: Value, ticket: &str, schema: &Value) -> Value {
    scope["interaction_id"] = json!(ticket);
    scope["request_digest"] = json!(digest(schema));
    scope["binding"] = json!(digest(&scope));
    scope
}

pub(super) fn approved(d: &Value) -> bool {
    d["approved"] == true
        && ["/approve", "/values/approve", "/values/approved"]
            .iter()
            .all(|p| d.pointer(p).is_none_or(|v| v == true))
        && d.get("value")
            .is_none_or(|v| matches!(v.as_str(), Some("approve" | "approved" | "yes")))
}

#[test]
fn conflicting_votes_are_never_an_authorization() {
    for decision in [
        json!({}),
        json!({"approved":true,"value":"deny"}),
        json!({"approved":true,"values":{"approve":false}}),
    ] {
        assert!(!approved(&decision));
    }
}
