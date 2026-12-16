//! 先索引全部静态贡献，再传播不可用状态。只有明确的必需包依赖要求拓扑顺序。
use super::*;
use kemo_contracts::ui::UiMount;
use std::collections::BTreeSet;

impl Registry {
    fn kind(&self, r: &QualifiedRef) -> Option<&'static str> {
        if self.modules.contains_key(r) {
            Some("module")
        } else if self.executors.contains_key(r) {
            Some("executor")
        } else if self.scripts.contains_key(r) {
            Some("script")
        } else if self.agent_runtimes.contains_key(r) {
            Some("agent_runtime")
        } else if self.api_adapters.contains_key(r) {
            Some("api_adapter")
        } else if self.models.contains_key(r) {
            Some("model")
        } else if self.ui_components.contains_key(r) {
            Some("ui_component")
        } else {
            None
        }
    }

    fn require_kind(&self, r: &QualifiedRef, expected: &str) -> std::result::Result<(), String> {
        match self.kind(r) {
            Some(k) if k == expected => Ok(()),
            Some(k) => Err(format!("{r} 需要 {expected}，实际为 {k}")),
            None => Err(format!("缺少 {expected} 贡献 {r}")),
        }
    }

    fn check_record(&self, record: &PackageRecord) -> std::result::Result<(), String> {
        let m = &record.manifest;
        if let Some(compat) = &m.compat {
            if !compat
                .kemo
                .matches(&SemVer::parse(crate::FRAMEWORK_VERSION).expect("框架版本"))
            {
                return Err(format!(
                    "需要 KEMO {}，实际 {}",
                    compat.kemo.as_str(),
                    crate::FRAMEWORK_VERSION
                ));
            }
        }
        for dep in m.dependencies.iter().filter(|d| !d.optional) {
            self.check_dependency(dep)?;
        }
        for c in &m.contributions {
            let r = QualifiedRef {
                package: m.id.clone(),
                contribution: c.id.clone(),
            };
            if let Some(module) = self.modules.get(&r) {
                if let Some(imp) = &module.meta.implementation {
                    for runtime in imp.runtime_choices.values() {
                        self.require_kind(runtime, "agent_runtime")?;
                    }
                    for (target, kind) in [
                        (&imp.executor, "executor"),
                        (&imp.runtime, "agent_runtime"),
                        (&imp.script, "script"),
                    ] {
                        if let Some(target) = target {
                            self.require_kind(target, kind)?;
                        }
                    }
                }
            }
            if let Some(script) = self.scripts.get(&r) {
                self.require_kind(&script.meta.executor, "executor")?;
            }
            if let Some(agent) = self.agent_runtimes.get(&r) {
                self.require_kind(&agent.meta.execution.executor, "executor")?;
            }
            if let Some(adapter) = self.api_adapters.get(&r) {
                self.require_kind(&adapter.meta.execution.executor, "executor")?;
            }
            if let Some(ui) = self.ui_components.get(&r) {
                let path = &ui.meta.entry;
                ensure_safe_relative(path).map_err(|e| e.to_string())?;
                let root = record
                    .root
                    .join("ui")
                    .canonicalize()
                    .map_err(|e| format!("{r} UI 目录：{e}"))?;
                let entry = record
                    .root
                    .join(path)
                    .canonicalize()
                    .map_err(|e| format!("{r} UI 入口：{e}"))?;
                if !path.starts_with("ui/")
                    || !root.starts_with(&record.root)
                    || !entry.starts_with(root)
                    || !entry.is_file()
                {
                    return Err(format!("{r} 的 UI 入口不可用：{path}"));
                }
                if let Some(schema) = &ui.meta.props_schema {
                    jsonschema::validator_for(schema)
                        .map_err(|e| format!("{r} props_schema：{e}"))?;
                }
            }
            if self.kind(&r).is_none() {
                continue;
            }
            if let Some(raw) = c.field("ui") {
                let mounts: Option<Vec<UiMount>> =
                    serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
                for mount in mounts.iter().flatten() {
                    let errors = mount.validate();
                    if !errors.is_empty() {
                        return Err(format!("{r}：{}", errors.join("; ")));
                    }
                    let Some(target) = &mount.component else {
                        continue;
                    };
                    if target.package != m.id
                        && !m.dependencies.iter().any(|d| &d.reference == target)
                    {
                        return Err(format!("跨包组件 {target} 需要显式声明 dependencies"));
                    }
                    if let Some(dep) = m
                        .dependencies
                        .iter()
                        .find(|d| &d.reference == target && d.optional)
                    {
                        if self.check_dependency(dep).is_err() {
                            continue;
                        }
                    }
                    self.require_kind(target, "ui_component")?;
                    let ui = &self.ui_components[target].meta;
                    if !ui.mounts.contains(&mount.mount) {
                        return Err(format!("{target} 不允许挂载到 {}", mount.mount.as_str()));
                    }
                    if let Some(schema) = &ui.props_schema {
                        let props = mount.props.clone().unwrap_or_else(|| json!({}));
                        jsonschema::validate(schema, &props)
                            .map_err(|e| format!("{target} props 无效：{e}"))?;
                    }
                }
            }
        }
        Ok(())
    }

    pub fn check_dependency(
        &self,
        dep: &kemo_contracts::manifest::Dependency,
    ) -> std::result::Result<(), String> {
        let r = &dep.reference;
        let need = dep.version.as_str();
        let Some(provider) = self.package(&r.package) else {
            return Err(format!("缺少依赖 {r}，需要 {need}"));
        };
        let actual = &provider.manifest.version;
        if !dep.version.matches(actual) {
            return Err(format!("{r} 版本不兼容，需要 {need}，实际 {actual}"));
        }
        self.kind(r)
            .map(|_| ())
            .ok_or_else(|| format!("包已存在但缺少贡献 {r}"))
    }

    pub(super) fn check_dependencies(&mut self) {
        let mut rejected = required_cycles(&self.packages);
        let mut failures = BTreeMap::<PackageId, String>::new();
        loop {
            for record in &self.packages {
                if let Err(error) = self.check_record(record) {
                    let reason = record
                        .manifest
                        .dependencies
                        .iter()
                        .filter(|d| !d.optional)
                        .find_map(|d| failures.get(&d.reference.package))
                        .map_or(error, Clone::clone);
                    rejected.entry(record.manifest.id.clone()).or_insert(reason);
                }
            }
            if rejected.is_empty() {
                break;
            }
            self.packages.retain(|p| {
                let id = &p.manifest.id;
                if let Some(reason) = rejected.get(id) {
                    failures.insert(id.clone(), format!("{id} → {reason}"));
                    self.load_errors.push(PackageLoadError {
                        manifest_path: p.manifest_path.clone(),
                        message: format!("{id} → {reason}"),
                    });
                    false
                } else {
                    true
                }
            });
            self.modules
                .retain(|r, _| !rejected.contains_key(&r.package));
            self.executors
                .retain(|r, _| !rejected.contains_key(&r.package));
            self.scripts
                .retain(|r, _| !rejected.contains_key(&r.package));
            self.agent_runtimes
                .retain(|r, _| !rejected.contains_key(&r.package));
            self.models
                .retain(|r, _| !rejected.contains_key(&r.package));
            self.api_adapters
                .retain(|r, _| !rejected.contains_key(&r.package));
            self.ui_components
                .retain(|r, _| !rejected.contains_key(&r.package));
            rejected.clear();
        }
        for record in &self.packages {
            for dep in record.manifest.dependencies.iter().filter(|d| d.optional) {
                if let Err(reason) = self.check_dependency(dep) {
                    self.warnings
                        .push(format!("{} 可选依赖：{reason}", record.manifest.id));
                }
            }
        }
    }

    pub(super) fn resolved_ui(
        &self,
        owner: &PackageId,
        mounts: Option<&[UiMount]>,
    ) -> Option<Vec<Value>> {
        let m = &self.package(owner)?.manifest;
        Some(
            mounts?
                .iter()
                .filter_map(|mount| {
                    let mut value = json!(mount);
                    if let Some(r) = &mount.component {
                        if m.dependencies.iter().any(|d| {
                            &d.reference == r && d.optional && self.check_dependency(d).is_err()
                        }) {
                            return None;
                        }
                        let ui = self.ui_components.get(r)?;
                        value["resource_package"] = json!(ui.package_id);
                        value["resource_version"] = json!(ui.package_version);
                        value["entry"] = json!(ui.meta.entry);
                        value["capabilities"] = json!(ui.meta.capabilities);
                    }
                    Some(value)
                })
                .collect(),
        )
    }
}

fn required_cycles(records: &[PackageRecord]) -> BTreeMap<PackageId, String> {
    let graph: BTreeMap<_, _> = records
        .iter()
        .map(|p| {
            (
                &p.manifest.id,
                p.manifest
                    .dependencies
                    .iter()
                    .filter(|d| !d.optional && d.reference.package != p.manifest.id)
                    .map(|d| &d.reference.package)
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    let mut done = BTreeSet::new();
    let mut errors = BTreeMap::new();
    for &root in graph.keys() {
        let mut path = Vec::new();
        let mut stack = vec![(root, false)];
        while let Some((id, exit)) = stack.pop() {
            if exit {
                path.pop();
                done.insert(id);
                continue;
            }
            if done.contains(id) {
                continue;
            }
            if let Some(i) = path.iter().position(|p| *p == id) {
                let chain = path[i..]
                    .iter()
                    .copied()
                    .chain([id])
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(" → ");
                errors.insert(id.clone(), format!("必需依赖环：{chain}"));
                continue;
            }
            path.push(id);
            stack.push((id, true));
            if let Some(edges) = graph.get(id) {
                stack.extend(edges.iter().map(|&next| (next, false)));
            }
        }
    }
    errors
}

#[cfg(test)]
mod tests {
    use super::*;
    fn package(id: &str, deps: Value) -> PackageRecord {
        let root = PathBuf::from(id);
        PackageRecord{
            manifest:serde_json::from_value(json!({
                "schema_version":1,"id":id,"version":"1.1.0","display":{"name":id},"dependencies":deps,
                "contributions":[{"kind":"module","id":"item","module_type":"prompt","contract":{"ports":{"inputs":[],"outputs":[]}}}]
            })).unwrap(),
            manifest_path:root.join("kemo.manifest.json"),root,source:ExtensionSource::Dev,warnings:vec![]
        }
    }
    fn dependency(id: &str) -> Value {
        json!([{"ref":format!("{id}/item"),"version":"^1.0.0"}])
    }
    #[test]
    fn transitive_and_optional() {
        let a = package("demo.a", dependency("demo.b"));
        let b = package("demo.b", dependency("demo.c"));
        let c = package("demo.c", json!([]));
        let mut d = package("demo.d", dependency("demo.c"));
        d.manifest.dependencies[0].optional = true;
        let ok = Registry::from_packages(vec![a.clone(), b.clone(), c], vec![]);
        assert_eq!(ok.module_count(), 3);
        let failed = Registry::from_packages(vec![a, b, d], vec![]);
        assert_eq!(failed.module_count(), 1);
        assert_eq!(failed.load_errors.len(), 2);
        assert!(failed.warnings.iter().any(|w| w.contains("可选依赖")));
    }
    #[test]
    fn rejects_cycles_version_and_missing_contribution() {
        let a = package("demo.a", dependency("demo.b"));
        let b = package("demo.b", dependency("demo.a"));
        let cycle = Registry::from_packages(vec![a.clone(), b], vec![]);
        assert_eq!(cycle.module_count(), 0);
        assert!(cycle
            .load_errors
            .iter()
            .any(|e| e.message.contains("依赖环")));
        for (reference, version) in [("demo.b/item", "^2.0.0"), ("demo.b/absent", "*")] {
            let bad = package("demo.a", json!([{"ref":reference,"version":version}]));
            let registry = Registry::from_packages(vec![bad, package("demo.b", json!([]))], vec![]);
            assert_eq!(registry.module_count(), 1);
            assert!(registry.load_errors[0].message.contains(reference));
        }
    }
    #[test]
    fn checks_reference_kind_and_framework() {
        let mut a = package("demo.a", json!([]));
        a.manifest.contributions[0].extra.insert(
            "implementation".into(),
            json!({"type":"executor","executor":"demo.a/item","entry":"run.js"}),
        );
        let mut b = package("demo.b", json!([]));
        b.manifest.compat = Some(serde_json::from_value(json!({"kemo":">=99.0.0"})).unwrap());
        let failed = Registry::from_packages(vec![a, b], vec![]);
        assert_eq!(failed.load_errors.len(), 2);
        assert_eq!(failed.module_count(), 0);
    }
}
