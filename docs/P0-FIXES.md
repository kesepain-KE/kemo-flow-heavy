# P0 缺陷修复与工程规范统一方案

日期：2026-12-13  
状态：已完成  
结果：本地质量门禁与 31/31 E2E 套件通过；GitHub Actions 尚未实际触发  
范围：`E:\code\kemo-flow-heavy`

## 1. 目标

修复静态审计已确认的缺陷，统一本地与 CI 的基础质量入口。本批不拆分 `http.rs`、`engine.rs`、`executor.rs`、`App.tsx` 等超大文件，避免功能修复与结构性重构相互干扰。

验收信号：

- 回环作用域校验覆盖含配置模块的工作流。
- `CoreToExecutor` 不再触发 Clippy `large_enum_variant`。
- Studio 运行轮询不存在同一运行的重叠请求。
- `cargo fmt --check`、严格 Clippy、Studio 类型检查通过。
- E2E 有一个统一入口，CI 使用同一入口。
- 执行器 NDJSON 的序列化形状保持不变。

## 2. 已确认问题

### P0-1：配置模块导致回环作用域校验被跳过

位置：`crates/runtime/src/workflow.rs`

拓扑排序只处理可执行节点：

```rust
let executable = nodes
    .iter()
    .filter(|(_, node)| !node.module.is_config_provider)
    .collect();
```

但回环作用域校验使用：

```rust
if order.len() == nodes.len() {
```

工作流含配置模块时，`order.len()` 必然小于 `nodes.len()`，因此回环作用域计算和空作用域报错被跳过。

修复：将比较对象改为 `executable.len()`，并补充以下回归测试：

1. 配置模块与合法回环同时存在时，作用域仍被正确计算。
2. 配置模块与空作用域回环同时存在时，静态校验明确失败。

### P0-2：大型协议枚举

位置：`crates/contracts/src/executor.rs`

`CoreToExecutor::Execute(Execute)` 使整个枚举达到至少 592 字节，严格 Clippy 失败。

修复：改为 `Execute(Box<Execute>)`，同步修改构造点和测试解构点。Serde 对外标签与字段结构不变，NDJSON 协议不受影响。

该改动会改变 Rust 调用方的枚举构造方式，属于源码 API 调整；当前版本为 0.1.0，不涉及已发布 major 兼容承诺。

### P0-3：Studio 运行轮询可能重叠

位置：`apps/studio/src/App.tsx`

当前 `setInterval` 每 700ms 触发一次异步 `tick`，没有等待上一次请求结束。慢请求会重叠，可能造成事件游标竞争和旧响应覆盖新状态。

修复：改为递归 `setTimeout`，每次 `pollRun` 结束后再安排下一次；终态或组件卸载后停止。保留现有终态补拉逻辑。

### P0-4：格式与工程入口不一致

- `cargo fmt --check` 存在全仓差异。
- README 要求 pnpm 11，CI 固定 pnpm 9。
- E2E 只有 `studio.mjs` 的默认入口，其余脚本依赖手工执行。
- CI 未运行格式、严格 Clippy 和完整 E2E。

修复：

- 在功能修复后单独执行 `cargo fmt --all`。
- 在根 `package.json` 声明 `packageManager: pnpm@11.17.0`，CI 从该字段安装 pnpm。
- 新增 `tools/e2e/run-all.mjs`，顺序执行 31 个 `.mjs` 套件，写入 `out/` 日志并输出汇总。
- 根脚本增加 `fmt:check`、`clippy`、`check`、`test:e2e`。
- CI 增加格式检查、严格 Clippy、Studio 类型检查和完整 E2E。

## 3. 明确不做

- 不拆分超大生产文件。
- 不修改执行器 NDJSON 字段、事件协议或数据库结构。
- 不调整默认端口。
- 不重建桌面安装器。
- 不清理或重置 `data-kemo/`。
- 不修改扩展包的业务实现。

## 4. 验证矩阵

| 验证 | 命令或入口 | 通过标准 |
| --- | --- | --- |
| Rust 单元测试 | `cargo test --workspace` | 新增回归测试后全部通过 |
| 格式 | `cargo fmt --all -- --check` | 无差异 |
| 严格 Clippy | `cargo clippy --workspace --all-targets -- -D warnings` | 退出码 0 |
| Studio 类型 | `pnpm --filter @kemo/studio typecheck` | 退出码 0 |
| Studio 构建 | `pnpm --filter @kemo/studio build` | 退出码 0 |
| Studio 冒烟 | `pnpm test:e2e` | 31 个套件全部通过 |
| 协议兼容 | contracts 测试 | `execute` 序列化/反序列化等价 |

完整 E2E 使用 `127.0.0.1:8790` 上运行的宿主。执行前构建最新 `kemo.exe` 与 Studio；执行后核对健康状态和套件汇总，不把进程启动当作验收成功。

## 5. 交付物

- `crates/runtime/src/workflow.rs`：修复与回归测试。
- `crates/contracts/src/executor.rs`：装箱修复与协议回归测试。
- `crates/runtime/src/executor.rs`：构造点同步。
- `apps/studio/src/App.tsx`：串行轮询。
- `tools/e2e/run-all.mjs`：统一 E2E 入口。
- `package.json`、`.github/workflows/tauri.yml`、`README.md`：工程规范同步。
- 本方案文档：记录范围、证据和验收标准。

## 6. 实施记录与验收结果

### 6.1 实际修复

- `workflow.rs`：回环作用域判断改为 `order.len() == executable.len()`；新增两个含配置模块的回归测试。
- `executor.rs`（contracts）：`Execute` 改为 `Box<Execute>`；回归测试同时断言默认 `attempt`、序列化 JSON 形状与 NDJSON 往返等价。
- `executor.rs`（runtime）：发送构造点同步装箱。
- `App.tsx`：轮询由固定间隔改为串行递归定时器，终态和卸载均停止后续调度。
- `engine.rs`：手写成员判断改为 `contains`，行为不变。
- `http.rs`：删除错位的文档注释，消除严格 Clippy 告警。
- `workflow.rs` 测试辅助函数：将节点与端口合并为元组参数，消除参数过多告警。
- `run-all.mjs`：新增统一入口；首轮验收发现仅注册异步事件会导致空汇总，已修正为逐个 `await` 子进程关闭，并加入超时进程树清理和结果数量校验。

### 6.2 工程规范

- 根 `package.json` 固定 `pnpm@11.17.0`，增加 `fmt:check`、`clippy`、`check`、`test:e2e`。
- CI 的 pnpm 版本改为读取 `packageManager`。
- CI 增加质量门禁、测试宿主构建、宿主健康检查、完整 E2E 与始终执行的宿主清理。
- E2E 宿主设置 `KEMO_RESIDENT_IDLE_SECS=5`，与 `resident-demo.mjs` 的前置条件一致。
- README 增加统一 E2E 入口、过滤用法与产物位置说明。

### 6.3 本地验收

| 项目 | 实际结果 |
| --- | --- |
| `cargo fmt --all -- --check` | 通过 |
| `cargo clippy --workspace --all-targets -- -D warnings` | 通过 |
| `cargo test --workspace` | 69 项通过（19 contracts + 48 runtime + 2 server） |
| Studio typecheck / build | 通过 |
| `node --check tools/e2e/run-all.mjs` | 通过 |
| `pnpm test:e2e` | 31/31 套件通过 |
| CI YAML 解析 | 通过 |
| 宿主健康检查 | `127.0.0.1:8790/api/health` 返回 200，Phase 2 |

完整 E2E 汇总：`tools/e2e/out/run-all-summary.json`。常驻执行器日志验证进程 PID 由 `61652` 重建为 `26644`，执行计数由连续递增恢复为 `1/2`。

验收期间曾出现两类失败，均已修复后重跑：运行器未等待子进程导致空汇总；宿主未配置 5 秒常驻空闲阈值导致回收断言失败。最终结果以最后一次完整运行为准。

GitHub Actions 配置已完成本地 YAML 解析和步骤核对，但尚未推送或实际触发云端工作流。

