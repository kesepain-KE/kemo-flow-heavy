# KEMO-FLOW-HEAVY

以**能力注册包**为中心的重型工作流框架：Rust 内核负责调度、状态、持久化、内容寻址存储（CAS）、进程与扩展治理；TypeScript 前端与扩展生态负责交互与业务能力。

> 设计目标：**内核小、契约重、生态大、前端弱耦合**。新增一种此前不存在的业务能力，只应通过一个注册包贡献，而不需要修改核心框架。

> 仓库位置：`E:\code\kemo-flow-heavy`（2026-12-13 迁移；旧原型代码与文档已清理移除，历史归档不在当前工作目录保留）。

当前仓库处于 **Phase 0/1/2 基本完成、Phase 3 已完成**：契约冻结、注册中心、执行器协议、调度引擎、HTTP API、Studio 工作台与端到端冒烟均已打通；Phase 1 已落地人工交互挂起/恢复（Studio 表单 + 运行历史回放）、条件路由（控制边门控 + 分支跳过 + 控制信号事件）、有界回环（回环预算、作用域重跑、`loop.iteration`/`budget.exceeded` 事件）、脚本模块类型（`script` 贡献 + `implementation:{type:"script"}`，由注册包提供脚本执行）、配置总线（无 `implementation` 的配置模块 + `config` 边绑定 + 运行时 `config_inputs` 注入 + 注册默认/`shared_config`/节点覆写三层解析，Studio 检查器可直接编辑共享配置）、Agent 运行器（`agent_runtime` 贡献 + `module_type:"agent"` 模块只引用 runtime 引用，宿主无 agent 专属代码）、Agent 节点内交互（Agent 运行器在节点执行中调用 `interact()` 挂起等待人工决策，批准/驳回后继续执行并写入下游产物，核心零改动）、多工作流管理（新建/切换/删除）、运行历史面板、检查点/恢复（run 快照 + 已完成节点播种，运行历史一键恢复且不重跑已完成节点）、节点级缓存（`cacheable` 模块按包版本/配置/输入的内容指纹复用上次成功输出与产物，命中时发 `node.cache_hit`，输入或包版本变化自然失效）、故障恢复/失败重试（模块 `limits.max_retries` + 可重试错误指数退避、`node.retrying` 事件与执行尝试序号 `attempt`，`retry-demo` 注入瞬时失败验证）、多模态资产 I/O（不可变资产库 + `file`/`image`/`audio`/`video` 媒体端口 + `/api/assets` 上传/内容接口 + Studio 产物预览与 Bridge 上传动作 `request_asset_upload`，内置 `media-tools` 注册包验证图片/音视频/文件输入，核心框架零改动）、资产治理（`KEMO_ASSET_QUOTA_BYTES` 配额、未引用资产 GC（宽限期/dry-run）、引用保护与手动删除、`Range` 流式内容）、资源调度（模块 `limits.max_concurrency` 全局信号量、工作流 `metadata.limits.max_parallel`、宿主 `KEMO_MAX_CONCURRENT_RUNS` 运行队列）、子工作流封装与注册（注册包内嵌工作流 + 版本锁定 + 深度/规模预算 + `metadata.subworkflow` 输入输出绑定）与 UI Bridge 扩展面板（sandbox iframe + postMessage：配置读写、`action` 宿主动作白名单、运行时事件订阅、`inspector`/`console_tab`/`runtime_view`/`global_panel`/`page`/`dialog` 挂载点与扩展面板 `interaction_decision`）与扩展市场（本地市场目录 `market/catalog.json` + `GET /api/market` 列出条目/安装状态/信任来源 + 安装复制到用户扩展目录并重载注册中心 + 卸载仅限用户安装包，CLI `kemo market`）、外部 API/CLI 程序化调用（`POST /api/workflows/{id}/invoke` 同步等待终态或挂起并返回节点输出）。内置 `text-tools` 注册包作为“零内核改动”的验证样本；`json-tools` 验收演示包进一步验证最终验收路径——**执行逻辑、数据契约、配置面板（声明式 + Bridge 组件）与人工审批交互全部由注册包提供，核心框架零修改**（见 §7 `acceptance-demo.mjs`）生产环境的模型通道采用 KEMO Gateway 独占策略：官方 kemo-gateway 注册包贡献 model 与 pi_adapter，核心仅实时聚合宿主配置的 Kemo Gateway 模型目录并转发 POST /api/models/probe，网关地址、密钥与模型目录全部由宿主注入，工作流/前端不得覆盖；本地模型与远程计算包只作为开发/测试夹具保留在 	ools/e2e/fixtures/extensions/。生产只允许官方包声明的 kemo-gateway-v2 适配器与 Kemo Protocol 2.0（对话非流式/SSE、内置工具调用、单张图片、embedding/rerank 与探活均在包内实现），接入说明见 docs/KEMO-INTEROP.md。此外 **Windows 桌面端**（`apps/desktop`，Tauri 2）已跑通：单个 exe 在进程内启动同一套 Rust 宿主并把窗口指向 `127.0.0.1:17890`，加载与浏览器完全相同的 `apps/studio/dist` 产物，前端零平台分支（见 `docs/KEMO-DESKTOP.md`）。

---

## 1. 架构总览

```
┌──────────────────────────────┐
│  apps/studio  (React + Vite) │  编排 / 运行 / 观察
└──────────────┬───────────────┘
               │ HTTP (REST + 轮询事件)
┌──────────────┴───────────────┐
│  crates/server  (axum)       │  API、静态托管、运行管理
├──────────────────────────────┤
│  crates/runtime              │  注册中心 / 调度 / 持久化 / CAS / 执行器
├──────────────────────────────┤
│  crates/contracts            │  五套 P0 契约的 Rust 类型
└──────────────┬───────────────┘
               │ NDJSON over stdio（进程隔离）
        ┌──────┴───────┐
        │ 扩展包（注册包）│  manifest + executor 入口 + 实现
        └──────────────┘
```

- **契约先行**：`schemas/v1/*.json` 是跨语言事实来源，Rust 类型与其一一对应。
- **静态可发现**：宿主只读取清单与静态引用，启动阶段不执行任何扩展代码。
- **进程隔离**：Phase 0 的执行器统一走 `process` 传输、`kemo.contracts/executor/v1` 协议。
- **内容寻址**：媒体/文件类输出由内核写入 CAS，前端只拿到 `AssetRef`。

## 2. 目录

| 路径 | 说明 |
| --- | --- |
| `crates/contracts` | Manifest / Data & Port / Executor / Runtime Events / UI Bridge 五套契约类型 |
| `crates/runtime` | 注册中心、发现、调度引擎、SQLite 持久化、CAS、执行器管理 |
| `crates/server` | axum HTTP API 与静态度量托管 |
| `crates/cli` | `kemo` 二进制：`serve` / `extensions` / `validate` / `run` / `version` |
| `apps/studio` | React 19 + Vite + React Flow 工作台 |
| `apps/desktop` | Tauri 2 Windows 桌面壳：内嵌 Rust 宿主 + 同源 Studio（见 `docs/KEMO-DESKTOP.md`） |
| `packages/client` | `@kemo/client`：API 类型与客户端 |
| `extensions/builtin/text-tools` | 内置示例注册包（1 executor + 多 module，含 script/agent/interaction） |
| `extensions/builtin/media-tools` | 内置多模态资产包（资产输入/资产信息，媒体端口 `AssetRef` 透传） |
| `extensions/builtin/kemo-gateway` | 内置 KEMO Gateway 官方通道包（Kemo Protocol 2.0 `api_adapter` + 对话 agent 模块（SSE 流式、内置工具调用、单张图片输入）+ 向量化/重排检索模块 + 探活模块，见 `docs/KEMO-INTEROP.md`） |
| `extensions/builtin/json-tools` | 最终验收示例包（4 module + 声明式配置 + Bridge 面板 + 人工审批，见 §7） |
| `tools/e2e/fixtures/extensions` | 仅用于开发/测试的夹具包（`local-model` OpenAI 兼容 mock、`remote-compute` HTTP 执行器），生产宿主不扫描此目录 |
| `schemas/v1` | JSON Schema 契约（可校验的稳定接口） |
| `tools/e2e` | Puppeteer 端到端冒烟 |

## 3. 快速开始

前置：Rust ≥ 1.85、Node ≥ 20、pnpm 11。

```bash
# 安装前端依赖并构建 Studio
pnpm install
pnpm --filter @kemo/studio build

# 启动宿主（API + 静态前端同端口）
# 生产/验收模式（默认）：只走 KEMO Gateway 官方通道，需提供网关地址、密钥与官方包摘要
$env:KEMO_GATEWAY_ONLY='true'
$env:KEMO_GATEWAY_BASE_URL='https://gateway.example.com'
$env:KEMO_GATEWAY_API_KEY='kg_...'
$env:KEMO_GATEWAY_PACKAGE_SHA256='<发布产物计算值>'
cargo run -p kemo-cli -- serve --repo-root . --data-dir data-kemo --port 8790

# 本地开发模式（显式关闭独占策略；仅用于开发与 E2E）
$env:KEMO_GATEWAY_ONLY='false'
cargo run -p kemo-cli -- serve --repo-root . --data-dir data-kemo --port 8790
```

> 独占策略开关缺省为 `true`（安全默认）：不设置 `KEMO_GATEWAY_ONLY=false` 时宿主会按生产模式启动并要求 `KEMO_GATEWAY_PACKAGE_SHA256`。本机回环地址可用 http；非回环默认要求 https（调试可设 `KEMO_GATEWAY_ALLOW_INSECURE_HTTP=true`）。旧工作流迁移：`kemo migrate gateway-policy --data-dir data-kemo`（先加 `--dry-run` 查看报告：逐工作流/节点列出问题类型 `api_key`/`forbidden_base_url`/`model`/`local_module`/`http_executor`、风险与是否可自动迁移；`api_key` 自动删除，指向官方 origin 的 `base_url` 自动移除，非官方地址/本地模型/远程执行器保留并标记人工处理）。

打开 <http://127.0.0.1:8790>。首次启动会把 SQLite 数据库与 CAS 根落到 `data-kemo/`。

Windows 桌面端（与 Web 同源，单 exe 内嵌宿主）：

```powershell
pnpm --filter @kemo/studio build
cd apps/desktop
cargo build --release
.\\target\\release\\kemo-desktop.exe
```

启动后窗口打开 `http://127.0.0.1:17890`，数据目录默认 `%LOCALAPPDATA%\\KEMO-FLOW-HEAVY\\data`。

构建 Windows 安装器（NSIS，当前用户安装、无需管理员）：

```powershell
pwsh -File tools/build-desktop.ps1
# 产物：apps/desktop/target/release/bundle/nsis/KEMO-FLOW-HEAVY_0.1.0_x64-setup.exe
```

安装/卸载、便携版、数据目录与故障排查详见 `docs/KEMO-DESKTOP.md`。

无头使用：

```bash
cargo run -p kemo-cli -- extensions            # 查看注册包与贡献（JSON）
cargo run -p kemo-cli -- validate <workflow-id>
cargo run -p kemo-cli -- run <workflow-id>      # NDJSON 事件流
```

## 4. 扩展一个能力（零内核改动）

以 `extensions/builtin/text-tools` 为例，一个包最小由三部分组成：

1. `kemo.manifest.json`：声明 1 个 executor 与 N 个 module 贡献；
2. executor 入口（如 `runner.js`）：实现 `kemo.contracts/executor/v1` 的 NDJSON 协议；
3. 模块实现文件（如 `upper.js`）：按 `Execute.binding.entry` 被 executor 动态加载。

```json
{
  "id": "kemo.builtin.text-tools",
  "contributions": [
    { "kind": "executor", "id": "node-executor", "languages": ["javascript"],
      "transport": "process", "protocol": "kemo.contracts/executor/v1",
      "entry": "runner.js" },
    { "kind": "module", "id": "upper", "module_type": "script",
      "contract": { "ports": {
        "inputs":  [{ "id": "text_in",  "data_type": "string", "dimension": "single", "required": true }],
        "outputs": [{ "id": "out", "data_type": "string", "dimension": "single" }] } },
      "implementation": { "type": "executor",
        "executor": "kemo.builtin.text-tools/node-executor", "entry": "upper.js" } }
  ]
}
```

把包放到 `extensions/builtin/`、`extensions/` 或用户扩展目录（`KEMO_EXTENSION_PATHS` 可覆盖），调用
`POST /api/extensions/reload`（或重启宿主）后，Palette 中即可拖出该模块并连线运行——**无需改 Rust 代码**。

> **生产独占策略**：宿主以 `KEMO_GATEWAY_ONLY=true`（缺省）启动时，只接受官方 `kemo-gateway` 通道包：适配器协议必须是 `kemo-gateway-v2`，模型贡献必须声明 `declarative_only:true`，`transport:"http"` 远端执行器被禁用，市场安装非官方协议包返回 422；本地 `process` 执行器与其他开发包需显式以 `KEMO_GATEWAY_ONLY=false` 的开发模式运行。官方包摘要（`KEMO_GATEWAY_PACKAGE_SHA256`）随发布注入，不匹配时宿主拒绝启动。

详细的清单字段、权限、协议与排错见 [`docs/KEMO-EXTENSION-GUIDE.md`](docs/KEMO-EXTENSION-GUIDE.md)。

`extensions/builtin/json-tools` 是最终验收示例包：它定义了 `object`/`string`/`file` 数据端口契约、4 个模块（JSON 输入、字段抽取、模板渲染 + 人工审批、结果文件输出）、声明式配置 schema 与 `inspector` Bridge 组件面板，并通过 `interact()` 在运行期挂起人工审批。安装该包只需放入扩展目录并调用 `POST /api/extensions/reload`。

## 5. 五套 P0 契约

| 契约 | Schema | Rust 类型 |
| --- | --- | --- |
| Module Manifest | `schemas/v1/manifest.schema.json` | `crates/contracts/src/manifest.rs` |
| Data & Port | `schemas/v1/data.schema.json` | `crates/contracts/src/data.rs` |
| Executor Protocol | `schemas/v1/executor.schema.json` | `crates/contracts/src/executor.rs` |
| Runtime Event Protocol | `schemas/v1/events.schema.json` | `crates/contracts/src/events.rs` |
| UI Registry & Bridge | `schemas/v1/ui.schema.json` | `crates/contracts/src/ui.rs` |

契约版本策略：同一 major 内只允许“新增可选字段/新增枚举值”；消费方遇到未知枚举值必须降级而不是崩溃；破坏性变更必须提升 major。详见 [`docs/KEMO-CONTRACTS.md`](docs/KEMO-CONTRACTS.md)。

## 6. HTTP API

核心端点（完整见 [`docs/KEMO-HTTP-API.md`](docs/KEMO-HTTP-API.md)）：

- `GET /api/health`
- `GET /api/extensions` · `POST /api/extensions/reload`
- `GET /api/models` · `POST /api/models/probe`（独占模式实时 KEMO Gateway 模型目录与官方适配器探活；开发模式聚合注册包声明）
- `GET/POST /api/workflows` · `GET/PUT/DELETE /api/workflows/{id}` · `POST /api/workflows/{id}/validate`
- `POST /api/workflows/{id}/runs` · `GET /api/runs` · `GET /api/runs/{id}` · `GET /api/runs/{id}/nodes` · `GET /api/runs/{id}/events?since_seq=` · `POST /api/runs/{id}/cancel` · `POST /api/runs/{id}/resume` · `POST /api/runs/{id}/interactions/{interaction_id}`
- `GET /api/contracts/versions` · `GET /api/schemas/{name}` · `GET /api/packages/{package_id}/ui/{path}`（扩展 UI 资源）

## 7. 验证

```bash
cargo test --workspace          # 契约 + 运行时单测
pnpm --filter @kemo/studio typecheck
node tools/e2e/studio.mjs       # 需要已构建 studio 且宿主运行在 127.0.0.1:8790
node tools/e2e/interaction-demo.mjs  # Phase 1 人工交互：运行挂起 → 提交决策 → 产物
node tools/e2e/routing-demo.mjs      # Phase 1 条件路由：left/right/未知路由 → 分支跳过与产物
node tools/e2e/loop-demo.mjs         # Phase 1 有界回环：超过 max_iterations → 失败与 budget 事件；键不匹配 → 正常结束
node tools/e2e/script-demo.mjs       # Phase 1 脚本模块：注册包 script 贡献 → 词数统计模块 → 切换统计单位
node tools/e2e/config-demo.mjs       # Phase 1 配置总线：提示词/API 配置模块 → config 边 → 必填校验与运行时注入
node tools/e2e/config-scope-demo.mjs # Phase 1 配置作用域/默认值：注册默认 → 工作流共享配置 → 节点局部覆写
node tools/e2e/agent-demo.mjs        # Phase 1 Agent 运行器：agent_runtime 贡献 → agent 模块 → 运行器日志与输出
node tools/e2e/agent-interact-demo.mjs # Phase 3 Agent 节点内交互：Agent 执行中 interact() 挂起 → 批准/驳回决策 → 继续执行并产出报告
node tools/e2e/invoke-demo.mjs        # Phase 3 程序化调用：POST /api/workflows/{id}/invoke 同步等待终态/挂起并返回节点输出
node tools/e2e/config-ui.mjs         # Phase 1 配置边 UI：Studio 拖拽绑定 cfg 输入 → 保存回读 → 运行
node tools/e2e/shared-config-ui.mjs  # Phase 1 共享配置 UI：检查器编辑 shared_config → 保存 → 运行验证覆写优先级
node tools/e2e/ui-bridge.mjs         # Phase 1 UI Bridge：扩展 iframe 面板握手 → 配置读写 → 宿主 action → 运行事件订阅 → console_tab/runtime_view/global_panel/page/dialog 挂载 + 扩展面板提交 interaction_decision
node tools/e2e/checkpoint-demo.mjs   # Phase 1 检查点/恢复：waiting → 取消 → 运行历史恢复，已完成节点不重跑
node tools/e2e/checkpoint-ui.mjs     # Phase 1 检查点 UI：运行历史「恢复」按钮 → 新 run 成功（需 Studio 构建）
node tools/e2e/cache-demo.mjs        # Phase 2 节点级缓存：同输入第二次运行命中 node.cache_hit，输入变化后缓存失效
node tools/e2e/retry-demo.mjs        # Phase 2 故障恢复：flaky 模块瞬时失败 → node.retrying 指数退避 → 最终成功；超预算失败
node tools/e2e/multimodal-demo.mjs   # Phase 2 多模态资产：上传 PNG → 资产库 → 资产输入/资产信息 → node.artifact 内容可回读
node tools/e2e/multimodal-ui.mjs     # Phase 2 多模态 UI：Studio 运行资产工作流 → 产物预览图片/下载（需构建 Studio）
node tools/e2e/asset-gc-demo.mjs     # Phase 2 资产治理：上传 → Range 流式读取 → 引用产物 → dry-run/实际 GC → 手动删除与引用保护
node tools/e2e/scheduling-demo.mjs   # Phase 2 资源调度：模块 max_concurrency=1 串行化并发节点 → 工作流 max_parallel 校验 → 二级宿主运行队列
node tools/e2e/subworkflow-demo.mjs  # Phase 2 子工作流：注册包内嵌工作流作为模块运行 → 版本锁定/深度预算/输入输出绑定校验
node tools/e2e/market-demo.mjs       # Phase 2/3 扩展市场：市场目录 → 安装 hello-kemo → 用包内 greet 模块运行 → 卸载后模块消失、内置包拒绝卸载
node tools/e2e/market-ui.mjs         # 扩展市场 UI：Studio 市场面板安装/卸载 → 扩展快照出现/移除 user 包与 greet 模块
node tools/e2e/acceptance-demo.mjs   # 最终验收：全新 json-tools 注册包 → 数据契约 → 配置面板 → 人工审批 → 产物
# 开发夹具：local-model / remote-compute 包只在 tools/e2e/fixtures/extensions/，宿主默认不扫描，生产不再内置
node tools/e2e/kemo-gateway-demo.mjs   # 开发模式 KEMO 互联：mock Kemo Gateway → 探活/对话（非流式 + SSE + 工具调用）/embedding/rerank → 错误回传
node tools/e2e/gateway-exclusive-demo.mjs # 独占模式验收：实时模型目录 → 官方适配器探活 → 工作流运行 → 策略拒绝（需 KEMO_GATEWAY_ONLY=true 宿主 + 真实网关）
```

E2E 统一入口：先启动最新宿主（`kemo serve --repo-root . --data-dir <测试数据目录> --port 8790`）并构建 Studio，再执行：

```bash
pnpm test:e2e                                      # 全部 31 个套件
node tools/e2e/run-all.mjs --filter=studio          # 名称过滤
```

`run-all.mjs` 顺序运行全部 `.mjs` 套件，每个套件独立进程；单套件日志与 `run-all-summary.json` 写入 `tools/e2e/out/`。任一套件失败时总退出码非零。CI 使用同一入口。

E2E 覆盖：创建独立夹具工作流（常量文本 → 转大写 → 文本报告）→ 编辑模块配置 → 调色板新增模块 → 连线 → 保存（revision 自增）→ 启动运行 → 收到 `node.artifact` 与 `run.succeeded` → 删除夹具工作流。
`interaction-demo.mjs` 覆盖 Phase 1 人工交互：运行挂起为 `waiting_interaction` → 提交决策 → 运行继续并产出报告。
`routing-demo.mjs` 覆盖 Phase 1 条件路由：`route=left/right` 只执行对应分支并跳过另一分支，未知路由跳过全部下游；校验 `control.signal` 事件与 `node.skipped` 原因。
`loop-demo.mjs` 覆盖 Phase 1 有界回环：`gate.route=retry` 触发回环直至超过 `max_iterations` → 运行失败、`LOOP_BUDGET_EXCEEDED`、2 次 `loop.iteration`、回环体 `attempt` 递增与 `budget.exceeded`；路由键不匹配时无回环事件、运行正常成功。
`script-demo.mjs` 覆盖 Phase 1 脚本模块：`text-tools` 注册包通过 `script` 贡献提供 `word_count` 模块（`implementation:{type:"script", script:...}`），校验运行成功、按词/字符两种统计单位与输出端口契约。
`config-demo.mjs` 覆盖 Phase 1 配置总线：无 `implementation` 的 `prompt_template`/`api_config` 配置模块通过 `config` 边向 `compose` 模块注入配置；校验必填 config input 缺失时报错、配置模块不产生节点事件、运行输出包含模型与提示词插值。
`config-scope-demo.mjs` 覆盖 Phase 1 配置作用域/默认值解析：注册默认 → 工作流 `shared_config` → 配置模块节点局部覆写 三层优先链；校验未覆盖字段保留默认、未知键告警、`shared_config` 非对象校验失败。
`agent-demo.mjs` 覆盖 Phase 1 Agent 运行器：`text-tools` 注册包新增 `agent_runtime` 贡献（`execution.executor/entry`），`agent_echo` 模块的 `implementation` 只引用 runtime；校验运行器快照、运行成功、运行器日志经 `node.log` 上报、Agent 输出包含模型配置且配置模块不产生节点事件。
`agent-interact-demo.mjs` 覆盖 Phase 3 Agent 节点内交互：`agent_echo` 节点 config `confirm:true` 时运行器在节点执行中调用 `interact()`，运行挂起为 `waiting_interaction` → 宿主提交批准/驳回决策 → Agent 继续执行、下游报告写入产物；批准与驳回两条路径分别校验 `node.interaction_requested`/`node.interaction_resolved`、`waiting_interaction` 节点状态、Agent 输出文案与产物事件，全程无核心代码修改。

`invoke-demo.mjs` 覆盖 Phase 3 程序化工作流调用：`POST /api/workflows/{id}/invoke` 创建运行并同步等待终态（默认 120s 超时）后一次性返回 `state`/`duration_ms`/`events_url` 与节点输出；交互型工作流在挂起时提前返回 `waiting_interaction=true` + `interaction`，提交决策后可继续轮询；同时校验 404 语义。CLI `kemo run` 与 HTTP 事件流仍承担异步/流式场景。
`config-ui.mjs` 覆盖 Phase 1 配置边 UI：Studio 中从配置模块输出拖拽到消费方 `cfg` 输入 → 保存后回读 `kind:"config"` 绑定 → 运行校验使用 UI 绑定的配置。
`shared-config-ui.mjs` 覆盖 Phase 1 共享配置 Studio UI：检查器无需选中节点即可编辑工作流 `shared_config` → 保存持久化 → 运行验证共享层覆盖注册默认；再选中配置节点局部覆写后验证节点层优先。
`ui-bridge.mjs` 覆盖 Phase 1 UI Bridge：注册包 `component` 挂载在 sandbox iframe 中完成 `init`/`ready` 握手，`config_patch` 回写宿主配置，保存后回读文档并运行成功；并校验宿主 `state`/`event` 消息下发（运行状态、事件计数）、`action` 白名单（`validate_workflow`/`run_workflow` 生效、未知动作被拒绝）、`inspector`/`console_tab`/`runtime_view`/`global_panel`/`page`/`dialog` 六个挂载点的渲染与卸载，以及 `open_dialog` 打开注册包声明的弹窗、弹窗订阅 `node.interaction_requested` 后通过 `interaction_decision` 提交人工决策并让运行恢复成功（共 32 项断言）。
`checkpoint-demo.mjs` 覆盖 Phase 1 检查点/恢复：运行挂起并取消后，`POST /api/runs/{id}/resume` 从父 run 快照重启——继承已完成节点记录、`trigger=resume`、恢复后不重跑已完成节点，审批完成后产出报告；同时校验运行中恢复返回 `409 run_not_finished`。
`checkpoint-ui.mjs` 覆盖检查点 Studio UI：运行历史面板对终态 run 显示「恢复」按钮，点击后 toast 提示并创建新 run，恢复后运行成功、已完成节点不重跑。
`cache-demo.mjs` 覆盖 Phase 2 节点级缓存：`text-tools` 0.2.0 将 `upper` 声明为 `cacheable`；同一工作流连跑两次，第二次在 `upper` 节点发 `node.cache_hit`（64 位 sha256 键、执行耗时 0ms 且输出与首次一致）；修改 `constant` 输入后缓存键变化、不再命中并产出新结果；全过程只涉及注册包清单与运行时缓存后端，不改内核。
`multimodal-demo.mjs` 覆盖 Phase 2 多模态资产（API 层）：向 `/api/assets` 上传 1x1 PNG → 资产 ID 等于内容 sha256、MIME/大小正确 → 列表/元数据/内容接口字节一致且带 immutable 缓存与 `filename*` 下载头 → 资产输入节点透传 `AssetRef` → 运行时物化并发 `node.artifact`（`asset_id`/`port_id`/`mime_type`/`size_bytes`/`file_name`）→ 资产信息节点输出摘要。
`multimodal-ui.mjs` 覆盖 Phase 2 多模态 Studio 预览：加载资产工作流 → 运行成功 → 控制台出现产物日志与 `.artifact-preview` 图片 → 图片 `src` 指向 `/api/assets/{id}/content` 且实际返回 200 image/png；`request_asset_upload` 动作把上传结果扁平写回节点配置（`asset_id`/`mime_type`/`size_bytes`/`file_name`）。
`retry-demo.mjs` 覆盖 Phase 2 故障恢复：`text-tools` 0.3.0 新增 `flaky` 模块（清单 `limits.max_retries:2`，执行器按 `config.behavior.fail_times` 注入可重试错误）——第 1/2 次尝试失败触发 `node.retrying`（1s/2s 指数退避、`attempt` 1→2→3），第 3 次成功且下游正常消费输出；把 `fail_times` 提到 5 后重试预算耗尽，运行失败但只发出一次 `node.failed`，错误保留 `TRANSIENT` 与重试语义。
`asset-gc-demo.mjs` 覆盖 Phase 2 资产治理：上传 1 KiB 随机字节 → 内容寻址 `asset_id` 与完整体/`Range`（首段/尾段/416）读取 → 引用产物运行 → `POST /api/assets/gc?dry_run=true` 标记但不删 → 实际 GC 回收未引用资产 → 被引用产物仍可读、删除被引用资产返回 409 → 未引用资产可手动删除且幂等 404。配额由 `KEMO_ASSET_QUOTA_BYTES`（默认 512 MiB）控制，`GET /api/assets/{id}/content` 已改为流式响应。
`scheduling-demo.mjs` 覆盖 Phase 2 资源调度：`text-tools` 新增 `slow` 模块（`limits.max_concurrency:1`）——双分支工作流中两个慢节点本应并行，受模块级全局信号量串行化（实测 2×400ms 延迟串行 ≈ 1.2s，单节点对照 597ms）；`metadata.limits.max_parallel=1` 通过校验并运行成功，`max_parallel=0` 被拒绝且错误信息含字段名；二级宿主以 `KEMO_MAX_CONCURRENT_RUNS=1` 启动时，第二个运行在第一运行结束前保持 `created` 排队、随后被推进成功。模块级治理器由 `ModuleGovernor` 在扩展重载时重建，`POST /api/extensions/reload` 回显 `governor.limited_modules`。
`subworkflow-demo.mjs` 覆盖 Phase 2 子工作流：`text-tools` 0.3.0 新增 `text_pipeline` 模块（`implementation:{type:"subworkflow",workflow:"workflows/pipeline.json",version:"1.0.0",max_depth,max_nodes}`）——包内 `workflows/pipeline.json` 声明 `upper→lower` 两个节点与 `metadata.subworkflow` 输入/输出绑定；工作流 `constant→text_pipeline→report` 运行成功，内层节点按 `pipe.` 前缀执行（嵌套深度/节点数在预算内），产物内容为嵌套执行后的最终结果；移除 `text_in` 上游后静态校验失败并指出缺失端口；版本不一致、workflow 越界路径、嵌套子工作流与内层控制边/回环都会被拒绝。
`market-demo.mjs` 覆盖 Phase 2/3 扩展市场：`market/catalog.json` 列出 `hello-kemo`（自带执行器 + `greet` 模块，0.1.0）——`GET /api/market` 初始 `installed:false`；`POST /api/market/install` 把包复制到 `<data-dir>/extensions/kemo.demo.hello-kemo` 并重载注册中心，扩展快照出现 `source:"user"` 与 `greet` 模块；用 `constant→greet→report` 工作流运行成功，产物包含“你好，KEMO！”；重复安装返回 409；卸载后模块消失、既有工作流静态校验失败（模块未注册）；内置 `text-tools` 卸载被 404 拒绝；`kemo market list/install/uninstall` 提供同等 CLI 路径。
`market-ui.mjs` 覆盖 Studio 扩展市场面板：打开"市场"→列出 `hello-kemo`（版本/未验证/权限标签）→点击安装后条目变"已安装"、扩展快照出现 `source:"user"` 包与 `greet` 模块→点击卸载后回到未安装且包/模块消失；面板只调用宿主 HTTP API，安装/卸载仍由宿主复制并原子重载注册中心。
`acceptance-demo.mjs` 覆盖最终验收：热重载全新 `json-tools` 注册包 → 4 节点数据契约校验 → Studio 中通过声明式与 Bridge 面板改配置并保存 → 运行挂起人工审批 → 批准后产出 `file` 产物；全过程不修改核心框架。
本地模型与远程计算的端到端用例已迁移到开发夹具：`tools/e2e/fixtures/extensions/local-model`（OpenAI 兼容 mock）与 `tools/e2e/fixtures/extensions/remote-compute`（HTTP 执行器 + `mock-remote-executor.mjs`），生产宿主不再内置、文档不再将其列为交付能力；对应旧的 E2E 脚本随夹具删除，避免与独占策略下的生产语义混淆。

`kemo-gateway-demo.mjs` 覆盖 Phase 3 KEMO 系列项目互联：内置 `kemo-gateway` 注册包贡献 Kemo Protocol 2.0 适配器、对话 agent 运行器、`gateway_chat`/`gateway_probe`/`gateway_embedding`/`gateway_rerank` 模块与常驻执行器；用例内嵌严格 mock 网关（校验协议头/Bearer/幂等键），验证 `GET /api/models` 适配器目录、`POST /api/models/probe` 三种结果、`api_config --config--> gateway_chat` 运行、KemoRequest 四头与 `system_prompt`/`input` 形状、`gateway_probe` 独立探活与 401 错误回传、`stream:true` 的 SSE 流式对话（delta 聚合为完整文本、`Accept: text/event-stream`、终态与日志统计）、工具调用多轮 loop（`tool_call`/`tool_result` 的 `call_id` 配对、内置工具执行结果回填、`tool_choice` 透传、循环上限与未知工具错误路径）、图片输入（`image_url` data URL → image content part 形状与完整文本输出）、向量化与重排检索链路（`POST /model/embeddings` 的 `input_type`/向量维度/空间 ID、`POST /model/rerank` 的候选按行拆分/`top_n`/分数降序/文档回传）；全程不修改核心框架。

## 8. Phase 与已知限制

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| Phase 0 | 已完成 | 契约、注册中心、executor 协议、调度引擎、CAS、API、Studio 最小闭环、E2E |
| Phase 1 | 已完成 | 人工交互挂起/恢复（executor ↔ 宿主 ↔ Studio 表单）已完成；条件路由（控制边门控、分支跳过、`control.signal` 事件、Studio 控制边渲染/保存）已完成；有界回环（`loop.max_iterations` 预算、作用域重跑、`loop.iteration`/`budget.exceeded`、Studio 回环边渲染与失败运行展示）已完成；并行分支（独立节点按批并发调度，受 `KEMO_MAX_PARALLEL` 控制、默认 4）已完成；脚本模块类型（`script` 贡献 + `implementation.type=script`，`word_count` 演示模块）已完成；配置总线（无 `implementation` 的 `prompt`/`api_config` 配置模块、`config` 边绑定、必填校验与运行时 `config_inputs` 注入、Studio 配置边拖拽）已完成基础版；UI Bridge（`component` 挂载 + sandbox iframe + postMessage：`init`/`state`/`config_changed`/`event`/`action_result` 下发，`config_patch`/`action` 回写；动作白名单 `run_workflow`/`validate_workflow`/`open_dialog`…；挂载点 `inspector`/`console_tab`/`runtime_view`/`global_panel`/`page`/`dialog`）已完成；最终验收演示（`json-tools` 注册包：执行逻辑 + 数据契约 + 声明式/Bridge 配置面板 + 人工审批交互，核心零修改）已通过；Agent 运行器（`agent_runtime` 贡献 + `module_type=agent` 模块仅引用 runtime，宿主按 runtime execution 拉起执行器）已完成；检查点/恢复（父 run 快照 + 已完成节点播种，运行历史一键恢复且不重跑）已完成；配置作用域/默认值解析（注册端口默认 → 工作流 `shared_config` → 配置节点局部覆写三层优先链，Studio 检查器可直接编辑共享配置）已完成；`page`/`dialog` 挂载点与扩展面板 `interaction_decision`（弹窗自行订阅运行事件、提交人工决策并恢复运行）已完成。遗留增强项（不阻塞 Phase 1 验收）：声明式（declarative）实现类型与其余宿主动作（如 `request_export`） |
| Phase 2 | 进行中 | 节点级缓存（模块清单 `cacheable:true` + 包版本/配置/输入内容指纹 + SQLite `node_cache` 后端 + `node.cache_hit` 事件；同输入复用、输入或包版本变化自然失效）已完成；故障恢复/失败重试（`limits.max_retries` + 可重试错误指数退避 + `node.retrying`/`node.started.attempt` 事件，`flaky` 模块注入瞬时失败验证）已完成基础版；多模态资产 I/O（不可变资产库 + `/api/assets` 上传/列表/元数据/内容 + `file`/`image`/`audio`/`video` 媒体端口 `AssetRef` 透传 + `node.artifact` 预览 + Bridge `request_asset_upload`，`media-tools` 注册包）已完成基础版；资产治理（`KEMO_ASSET_QUOTA_BYTES` 配额 + 未引用资产 GC（宽限期/dry-run）+ 引用保护 409 + 手动删除 + `Range` 流式内容）已完成基础版；资源调度（模块清单 `limits.max_concurrency` 全局信号量 + 工作流 `metadata.limits.max_parallel` + 宿主 `KEMO_MAX_CONCURRENT_RUNS` 运行排队，`scheduling-demo` 验证）已完成基础版；子工作流封装与注册（`module_type:"subworkflow"` + `implementation.workflow/version/max_depth/max_nodes` + 包内工作流 `metadata.subworkflow` 输入输出绑定 + 版本锁定，`subworkflow-demo` 验证）已完成基础版；扩展市场形态（本地市场目录 `market/catalog.json` + `GET /api/market` + 安装/卸载到用户扩展目录 + 信任标注 + CLI `kemo market`，`market-demo` 验证）已完成基础版（Studio 市场面板 `MarketPanel` 浏览/安装/卸载已完成） |
| Phase 3 | 已完成 | Windows 桌面端（Tauri 2）：单 exe 内嵌同一套 Rust 宿主与 `apps/studio/dist`，窗口加载内嵌宿主，浏览器/桌面共用同源 API，已验证启动/健康检查/注册包加载/工作流画布（`docs/KEMO-DESKTOP.md`）；安装器打包（NSIS 当前用户安装包 + `tools/build-desktop.ps1`，静默安装/启动运行/静默卸载冒烟验证）已完成；Agent 节点内交互（Agent 运行器执行中 `interact()` 挂起等待人工决策，`agent-interact-demo.mjs` 批准/驳回双路径验证）已完成；外部 API/CLI 程序化调用（`POST /api/workflows/{id}/invoke` 同步等待终态或挂起并返回节点输出，`invoke-demo.mjs` 验证；CLI `kemo run`）已完成；常驻执行器（`capabilities.resident` 复用进程，`KEMO_RESIDENT_IDLE_SECS` 空闲回收，`resident-demo.mjs` 验证）已完成；KEMO Gateway 生产独占通道：官方 `kemo-gateway` 注册包 + Kemo Protocol 2.0（对话非流式/SSE、内置工具调用、单张图片、embedding/rerank、探活），宿主实时聚合 `/model/models` 目录（TTL 缓存）、启动注入网关地址/密钥/官方包摘要，保存与运行期强制官方适配器、拒绝节点密钥、校验目录内模型，市场安装校验独占策略，`kemo migrate gateway-policy` 迁移旧工作流；本地模型/远程计算降级为 `tools/e2e/fixtures/extensions/` 开发夹具、不随生产内置 |

Phase 0/1 明确限制：声明式（declarative）实现类型尚未开放；权限目前只强制 `process.spawn`（本地进程执行器）与 `network`（`http` 远程执行器），其余声明仅记录；UI Bridge 宿主动作仅开放 `run_workflow`/`validate_workflow`/`open_dialog`，其余动作按白名单拒绝；扩展 `page`/`dialog` 面板需自行消费运行事件并在等待交互时提交 `interaction_decision`（内置交互面板仍是默认入口）；自定义浮层层级高于内置交互遮罩，因此等待交互时可由扩展弹窗接管决策。节点级缓存目前没有 TTL、容量上限与管理端点——缓存只是可重建的派生数据，清空 `data-kemo/kemo.sqlite3` 中的 `node_cache` 表即可整体失效。多模态资产库已有配额与治理基础版：单次上传上限 64 MiB，资产总量受 `KEMO_ASSET_QUOTA_BYTES`（默认 512 MiB）限制；`POST /api/assets/gc` 可回收未引用资产（默认宽限 86400 秒、支持 dry-run），`DELETE /api/assets/{id}` 对仍被引用的资产返回 409；内容接口支持 `Range` 流式读取与 206/416。桌面端提供 NSIS 安装器（当前用户安装，`pwsh -File tools/build-desktop.ps1` 构建，支持静默安装/卸载）与裸 exe 两种分发，自动更新尚未接入；端口固定 17890、单窗口单实例。尚未提供标签/生命周期策略、跨运行引用计数视图与后台定时 GC，引用判定采用四表 JSON 文本扫描（适合当前规模）。失败重试目前仅处理执行器返回的 `retryable` 错误：退避基线与上限固定为 100ms/1s（指数增长、封顶），`max_retries` 上限 10，没有熔断、抖动或跨节点共享退避；重试期间该节点仍占用运行状态与执行槽位。常驻执行器按「执行器 + 程序」缓存进程：若同一 key 被并行执行（同一运行内的并行分支或并发运行），会各自拉起进程且只有最后完成的会话留在池中，需要强隔离的模块不要声明 `resident`；进程内状态由执行器自行按 `execute` 重置。远程计算目前只有一次性 HTTP 请求/响应：端点仅支持字面量 `http://` 或 `env:VAR`（Phase 3 不内置 TLS，需要 HTTPS 时由注册包侧前置代理）、不支持执行中交互/取消/常驻、响应必须 `Content-Length` 或连接关闭定界（拒绝 chunked）且上限 8 MiB；远程执行器失败按错误码区分可重试（连接失败 `EXECUTOR_UNAVAILABLE`、超时 `EXECUTOR_TIMEOUT`）与不可重试（`EXECUTOR_PROTOCOL_ERROR`）。KEMO Gateway 独占策略：生产模式（`KEMO_GATEWAY_ONLY` 缺省 true）下宿主只接受官方 `kemo-gateway` 注册包声明的 `kemo-gateway-v2` 适配器与 Kemo Protocol 2.0，工作流节点/前端不允许配置 `base_url`/`api_key` 或非官方适配器（保存 403，运行期再校验）；模型必须实时存在于宿主配置的网关目录（`/model/models`，TTL 缓存 + 单飞，目录不可用/为空时拒绝运行），`/api/models` 同时返回 `mode`/`source`/`catalog_metrics`/`policy`；网关地址、密钥与官方包摘要（`KEMO_GATEWAY_PACKAGE_SHA256`）只由宿主启动环境注入，密钥不落文档/快照/前端，子进程仅通过宿主注入的 `KEMO_GATEWAY_BASE_URL`/`KEMO_GATEWAY_API_KEY` 访问网关；本机回环允许 http，非回环要求 https（调试可用 `KEMO_GATEWAY_ALLOW_INSECURE_HTTP=true`）；远程计算（`transport:"http"`）在独占模式被禁用，本地模型/远程计算仅作为 `tools/e2e/fixtures/extensions/` 开发夹具保留；市场安装会校验包内清单，非官方协议包安装返回 422；旧工作流用 `kemo migrate gateway-policy --data-dir <dir> [--dry-run]` 迁移：dry-run 输出逐工作流/节点问题报告（类型、风险、是否可自动迁移）；自动删除节点 `api_key`、移除指向官方 origin 的 `base_url`，非官方地址/本地模型/远程执行器标记为需人工处理；模型名在运行期由宿主目录校验。边界：宿主进程内的“独占自证”无法证明宿主自身未被篡改，硬性必需清单与 OS 级读取隔离（L3）尚未交付，绝对合规声明需配合签名发布、最小权限运行与审计日志；目录 TTL 内模型变更可见性有延迟，目录不可用不会回退到静态模型列表。
