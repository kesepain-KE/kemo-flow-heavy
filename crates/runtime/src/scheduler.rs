//! 资源调度：模块级并发治理（Phase 2）。
//!
//! 内核按模块清单的 `limits.max_concurrency`（1–32）为每个模块建立全局信号量；
//! 同一模块（`QualifiedRef`）的所有执行——跨运行、跨分支、跨回环——共享同一配额。
//! 未声明上限的模块不受治理器限制，沿用运行级 `max_parallel` 调度。

use std::collections::HashMap;
use std::sync::Arc;

use kemo_contracts::ids::QualifiedRef;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::registry::Registry;

/// 模块级并发治理器。
#[derive(Debug, Default)]
pub struct ModuleGovernor {
    semaphores: HashMap<String, Arc<Semaphore>>,
}

impl ModuleGovernor {
    /// 从注册表快照构建：只收纳声明了 `limits.max_concurrency` 的模块。
    pub fn from_registry(registry: &Registry) -> Self {
        let mut semaphores = HashMap::new();
        for module in registry.modules() {
            let Some(limit) = module
                .meta
                .limits
                .as_ref()
                .and_then(|limits| limits.max_concurrency)
            else {
                continue;
            };
            let permits = limit.clamp(1, 32) as usize;
            semaphores.insert(
                module.reference.to_string(),
                Arc::new(Semaphore::new(permits)),
            );
        }
        Self { semaphores }
    }

    /// 调用方已验证现有模块上限未变，跨代复用仍在占用的许可。
    pub fn reusing(registry: &Registry, previous: &Self) -> Self {
        let mut next = Self::from_registry(registry);
        for (key, limit) in &mut next.semaphores {
            if let Some(existing) = previous.semaphores.get(key) {
                *limit = existing.clone();
            }
        }
        next
    }

    /// 获取模块执行许可；未声明并发上限的模块返回 `None`（不限制）。
    ///
    /// 许可在调用方作用域结束（drop）时自动归还。
    pub async fn acquire(&self, module_ref: &QualifiedRef) -> Option<OwnedSemaphorePermit> {
        let semaphore = self.semaphores.get(&module_ref.to_string())?.clone();
        semaphore.acquire_owned().await.ok()
    }

    /// 当前受并发治理的模块数量（诊断/快照用）。
    pub fn limited_modules(&self) -> usize {
        self.semaphores.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn governor_is_empty_without_limits() {
        // 未接注册表时默认为空治理器；这里只验证默认构造与空查询行为。
        let governor = ModuleGovernor::default();
        assert_eq!(governor.limited_modules(), 0);
    }
}
