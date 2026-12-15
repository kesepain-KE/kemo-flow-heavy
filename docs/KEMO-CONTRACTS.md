# KEMO 五套 P0 契约

跨语言事实来源是 `schemas/v1/*.json`；Rust 侧类型位于 `crates/contracts/src/*.rs`，与服务端/前端共享同一套字段语义。

| # | 契约 | Schema | Rust 类型 | 协议常量 |
| --- | --- | --- | --- | --- |
| 1 | Module Manifest | `schemas/v1/manifest.schema.json` | `manifest.rs` | — |
| 2 | Data & Port | `schemas/v1/data.schema.json` | `data.rs` | — |
| 3 | Executor Protocol | `schemas/v1/executor.schema.json` | `executor.rs` | `kemo.contracts/executor/v1` |
| 4 | Runtime Event Protocol | `schemas/v1/events.schema.json` | `events.rs` | `kemo.contracts/events/v1` |
| 5 | UI Registry & Bridge | `schemas/v1/ui.schema.json` | `ui.rs` | `kemo.contracts/ui-bridge/v1` |

所有 schema 使用 JSON Schema draft 2020-12；`schema_version` 为整数。

## 1. Module Manifest

一个注册包 = 一个 `kemo.manifest.json`，贡献若干能力。核心字段：

```jsonc
{
  "schema_version": 1,
  "id": "kemo.builtin.text-tools",      // 包 ID：^[a-z][a-z0-9._-]{2,127}$
  "version": "0.1.0",                   // 严格 SemVer
  "display": { "name": "文本工具", "description": "..." },
  "compat": { "kemo": ">=0.1.0 <0.2.0" },
  "dependencies": [{ "package": "...", "range": "..." }],
  "permissions": ["workspace.read", "process.spawn"],
  "resources": { "cpu_millicores": 500, "memory_mb": 128, "network": false },
  "contributions": [ /* 7 种之一 */ ]
}
```

贡献类型（7）：`module`、`executor`、`script`、`agent_runtime`、`model`、`api_adapter`、`ui_component`。

- `module` 必备：`module_type`、`contract`（端口/配置/控制/交互），以及 `implementation` 之一：
  `declarative` / `executor` / `script` / `agent_runtime` / `subworkflow`（Phase 0/1 执行 `executor`、`script` 与 `agent_runtime`；Phase 2 增加 `subworkflow`）。
- `module` 可选 `cacheable: true`（默认 `false`）：声明该模块是**纯函数式节点**，允许内核按内容指纹复用上次成功执行的输出。缓存键为 `sha256(format_version + 模块引用 + 包 ID + 包版本 + 节点 config + config_inputs + 数据 inputs)`；任意一项变化（含包升级）都会自然失效。命中时不再启动执行器进程，复现原输出、`node.artifact` 与 `control`，并额外发出 `node.cache_hit`。
- `module.limits.max_retries`（0–10，默认 0）：执行器返回 `error.retryable=true` 时内核重试该节点，`node.started.attempt` 从 1 递增；退避为指数（100ms 起、1s 封顶），期间发出 `node.state_changed → retrying` 与 `node.retry_scheduled`（`{attempt, delay_ms, error}`）。预算耗尽按最终失败处理；只有成功尝试的输出、`control` 与 `node.artifact` 才会写入下游与运行记录。
- `module.limits.max_concurrency`（1–32，默认不限）：模块级全局并发上限。内核按模块引用在所有运行/分支间共享信号量（`ModuleGovernor`），超出时节点在启动执行器前排队；已有任务持有旧快照时复用同一信号量并拒绝并发上限变更。与工作流级并发上限（§4）叠加生效。
- `executor` 必备：`languages`、`transport`（Phase 0/1 仅 `process`；Phase 3 增加 `http`，见 §3）、`protocol`（必须等于执行器协议常量）、`entry`。
- `script` 必备：`language`、`entry`、`executor`；模块以 `implementation:{ "type":"script", "script":"<pkg>/<script-id>" }` 引用。执行时工作目录取脚本所在包根，`binding.entry` 取脚本 `entry`，执行器仍是 `script.executor`，`args` 合并脚本与模块实现两处声明（脚本优先）。
- `agent_runtime` 必备：`execution.executor`、`execution.entry`；模块以 `implementation:{ "type":"agent_runtime", "runtime":"<pkg>/<runtime-id>" }` 引用。执行时工作目录取运行器所在包根，`binding.entry` 取 `execution.entry`，执行器取 `execution.executor`，`args` 合并运行器与模块实现两处声明（运行器声明在前）。注册中心快照在 `agent_runtimes` 中暴露运行器及其能力声明；宿主无任何 agent 专属执行逻辑。
- `subworkflow`：模块以 `implementation:{ "type":"subworkflow", "workflow":"workflows/pipeline.json", "version":"1.0.0", "max_depth":4, "max_nodes":100 }` 引用**包根内**的工作流文件（拒绝绝对路径与 `..`）；版本锁定要求文档 `metadata.version` 与声明一致，否则拒绝执行；内层暂只支持纯数据工作流（含控制边/回环/嵌套子工作流即拒绝）。输入输出绑定写在内层 `metadata.subworkflow.inputs/outputs`：`{"<外层端口>":{"node":"<内层节点>","port":"<内层端口>"}}`——外层输入播种到内层目标端口（该端口不得已有数据入边），外层输出按绑定从内层节点输出端口收集。内层按自身拓扑顺序串行执行，事件节点 ID 加 `外层节点.` 前缀；`max_depth`（1–8，默认 4）与 `max_nodes`（默认 200）为硬预算。
- `ui_component` 必须声明 `bridge = kemo.contracts/ui-bridge/v1`。快照导出 `ui_components`；挂载通过 `component` 引用，独立属性 `props` 按提供方的 `props_schema` 校验。
- `model` 必备：`provider`、`model`；可选 `declarative_only`（布尔，生产独占模式要求官方模型贡献声明 `true`，表示该模型只有声明式元数据、不携带可执行端点）、`modalities`（`{input,output}` 数组，取值 text/image/audio/video）、`context_window`、`max_output_tokens`、`capabilities`（`structured_output`/`tool_calling`/`reasoning`/`streaming`，枚举 `supported|unsupported|unknown`）、`params_schema`（JSON Schema）、`secret_refs`、`ui`。注册中心快照在 `models` 中聚合；核心不内置任何模型协议或推理实现。
- `api_adapter` 必备：`protocol`、`execution.executor`、`execution.entry`；可选 `config_schema`、`ui`。适配器以独立执行器进程执行（默认非常驻），遵守 Executor Protocol，输入 `{ action:"probe", base_url, model, api_key, provider_config, timeout_seconds }`，约定输出端口 `result`（其值原样透出到 `POST /api/models/probe` 的 `result`）。注册中心快照在 `api_adapters` 中聚合；协议翻译只存在于适配器包内。生产独占模式下只接受官方通道包声明的 `protocol:"kemo-gateway-v2"` 适配器（见 §7、`docs/KEMO-EXTENSION-GUIDE.md` §4.14）。

权限枚举（11）：`workspace.read`、`workspace.write`、`fs.read`、`fs.write`、`network`、`process.spawn`、`secrets.read`、`tools.invoke`、`device.access`、`control.flow`、`assets.write`。

## 2. Data & Port

- 基础数据类型：`string`、`number`、`integer`、`boolean`、`json`、`file`、`image`、`audio`、`video`、`artifact`、`asset`、`secret`、`config`。
- 端口维度：`single` / `list`；`required`、`default`、`constraints`（枚举、范围、长度、MIME 等）。
- 引用对象必须内联为 Ref：`AssetRef`、`ArtifactRef`、`SecretRef`、`ConfigRef`（`{ "ref": "...", "data_type": "...", "dimension": "single" }` 形态）。
- 边绑定语义：`data`（数据流）、`control`（`release|route|retry|abort|approve|reject|skip`）、`config`（配置接线）。
- 配置总线（Phase 1）：无 `implementation` 的模块视为**静态配置模块**（如 `prompt`、`api_config`、`custom_config`），不进入调度、不产生节点事件。`config` 边源端必须来自配置模块、源端口 `data_type` 必须为 `object`；`target_port` 必须是目标模块 `contract.config_inputs[].id` 且 `module_type` 匹配；`required` 的 config input 未绑定即校验失败；`multiple=false` 时只允许一条绑定。运行时按绑定收集配置负载，通过 executor `Execute.config_inputs`（`{ <config_input_id>: Value }`）注入执行器。
- 配置作用域/默认值解析（Phase 1）：每个配置模块的有效配置按 **注册默认 → 工作流共享配置 → 配置节点局部覆写** 三层浅合并（后者覆盖前者字段）。注册默认来自输出端口：端口 ID 为 `config` 且 `default` 为对象时摊平字段，其余端口以端口 ID 为键；共享配置存于 `WorkflowDocument.shared_config`（键为配置模块 `QualifiedRef`，值为 JSON object）；节点局部覆写为配置节点自身的 `node.config`。`config` 边把合并后的对象注入消费方 `config_inputs`，同一 input 绑定多条时按绑定顺序组成数组。`shared_config` 值非对象 → 校验失败；键未匹配工作流内任何配置模块 → warning（不阻断）。Studio 检查器在未选中节点或选中配置节点时均可编辑 `shared_config`。
- 控制边：`source_port` 必须是源模块 `control.emits` 声明的信号，`target_port` 固定为 `control`；`label` 为该边的分支键（如 `left`/`right`），运行时用信号 payload 的 `route` 匹配，未命中的门控节点跳过。
- 有界回环：控制边可附加 `loop: { max_iterations: 1..20 }`（文档字段，默认 3）；作用域 = 目标节点的 data 下游 ∩ 源节点的 data 上游（剔除源节点），必须非空；每次命中回环键即重跑作用域内节点并递增 `attempt`，超过预算时运行失败并发出 `budget.exceeded`，事件流记录 `loop.iteration`。Studio 画布以虚线 + `回环 ≤N` 标签展示。
- 多模态资产（Phase 2）：`file`/`image`/`audio`/`video` 媒体端口的值必须是 `StagedFile`（`staged_file` 相对 `context.output_dir`，内核写入 CAS 后替换为 `AssetRef`）或既有 `AssetRef`（`asset_id = "sha256:<hex>"`，实体必须存在，直接透传）；CAS 不可变、内容寻址，资产元数据写入 `assets` 表。运行结束发 `node.artifact`：`{ artifact_id, asset_id, port_id, mime_type?, size_bytes?, file_name? }`（`artifact_id`/`asset_id` 同为内容地址），前端通过 `GET /api/assets/{id}/content` 预览或下载。
- 静态校验：端口 ID 全局唯一、未知类型降级、必填端口缺失即拒绝该节点/边。

## 3. Executor Protocol

传输：子进程 stdin/stdout 上的 **NDJSON**（一行一个 JSON 对象），stderr 为日志；`transport=process`。

握手顺序（强制）：

1. 执行器启动后先发 `hello`；
2. 内核回 `hello_ack`（含协商后 limits）；
3. 内核发 `execute`，执行器随后可发 `log` / `progress` / `interaction_request`；
4. 执行器以 `result` 或 `error` 结束；收到 `cancel` 后应尽快回 `cancelled`；
5. 内核发 `shutdown`，执行器回 `shutdown_ack` 后退出。

常驻复用（Phase 3，`capabilities.resident`）：清单 executor 或 `hello.capabilities` 声明 `resident: true` 时，内核可复用同一执行器进程完成多次 `execute`（握手只做一次），按 `(<executor-ref>, <program>)` 缓存，空闲超过 `KEMO_RESIDENT_IDLE_SECS`（默认 60）后丢弃重建；失败会话直接丢弃。单次 `execute` 的 `cancel`/`interaction_request`/`result` 语义不变，执行器须在每个 `execute` 开始时重置模块级状态。参考 `docs/KEMO-EXTENSION-GUIDE.md` §3 与 `tools/e2e/resident-demo.mjs`。

远程 HTTP 传输（Phase 3，`transport=http`）：清单 executor 的 `entry` 为远程端点（字面量 `http://…` 或 `env:VAR`），内核把 `execute` 消息（额外带 `"type":"execute"`，其余字段同 NDJSON 传输）作为 JSON `POST` 到端点，并把响应 `{ "protocol":"kemo.contracts/executor/v1", "request_id":"...", "messages":[...] }` 按执行器协议消息流处理（`log`/`progress`/`result`/`error`；交互类消息不支持）。一次请求/响应即一次执行：不建立常驻会话，`capabilities.resident`/`interaction`/`cancel` 对 http 传输无效。响应必须非 chunked（`Content-Length` 或连接关闭定界）、上限 8 MiB；连接失败/超时为可重试的 `EXECUTOR_UNAVAILABLE`/`EXECUTOR_TIMEOUT`，协议问题为 `EXECUTOR_PROTOCOL_ERROR`。端点/鉴权/示例见 `docs/KEMO-REMOTE-EXECUTOR.md`。

消息字段要点：

```jsonc
// hello
{ "type": "hello", "request_id": "", "executor": "...", "languages": ["javascript"],
  "capabilities": { "streaming": true, "cancel": true, "interaction": true,
                     "artifacts": true, "resume": false },
  "protocol": "kemo.contracts/executor/v1" }
// execute
{ "type": "execute", "request_id": "req-...", "run_id": "...", "node_id": "...",
  "attempt": 1, "module": "...", "binding": { "executor": "...", "entry": "upper.js", "args": [] },
  "inputs": { "text_in": [ { "data_type": "string", "dimension": "single", "value": "hello" } ] },
  "outputs_contract": { "ports": [...] }, "config": {...},
  "config_inputs": { "prompt": { "system": "...", "user": "..." }, "api": { "model": "..." } },
  "context": { "workspace_path": "...", "output_dir": "...", "temp_dir": "...",
               "env": {...}, "run_vars": {...}, "limits": {...}, "deadline_epoch_ms": 0 } }
// result / error
{ "type": "result", "request_id": "req-...", "outputs": { "out": [ ... ] },
  "metrics": { "duration_ms": 12 } }
{ "type": "error", "request_id": "req-...",
  "error": { "code": "EXECUTION_FAILED", "message": "...", "retryable": false } }
```

媒体/引用类输出若提供 `{ "staged_file": "report.md", ... }` 提示，内核会写入 CAS 并替换为 `asset_ref`；也可以返回既有 `AssetRef`（`asset_id`）直接引用资产库内容。两种情况都会产生 `node.artifact` 事件，载荷字段见 §4。

## 4. Runtime Event Protocol

统一信封：

```jsonc
{ "protocol": "kemo.contracts/events/v1", "run_id": "run-...", "seq": 17,
  "event_id": "evt-...", "ts": "2026-12-11T14:00:00.000Z",
  "node_id": null, "execution_id": null, "type": "run.state_changed",
  "payload": { "from": "queued", "to": "running" } }
```

- `seq` 单调递增、可断线重放：`GET /api/runs/{id}/events?since_seq=N`。
- 检查点：每次 run 创建时持久化解析后的工作流快照；终态 run 可 `POST /api/runs/{id}/resume` 从快照重启为新 run，`run.created` 带 `trigger:"resume"`、`parent_run_id`、`resumed_nodes`、`skipped_nodes`，已完成节点不重跑、控制门/回环状态由父 run 事件重放（详见 `docs/KEMO-HTTP-API.md` §4）。
- 资源调度（Phase 2）：`WorkflowDocument.metadata.limits.max_parallel`（1–16）限制单次运行内同时执行的节点数（覆盖宿主 `KEMO_MAX_PARALLEL`，默认 4）；模块级 `limits.max_concurrency` 由 `ModuleGovernor` 跨运行共享（§1）；宿主 `KEMO_MAX_CONCURRENT_RUNS`（默认 4）限制同时推进的运行数，超出者保持 `created` 排队。`POST /api/extensions/reload` 响应带 `governor.limited_modules`。
- 运行状态（9）：`created`、`running`、`waiting_interaction`、`paused`、`succeeded`、`failed`、`cancelling`、`cancelled`、`interrupted`。
- 节点状态（13）：`pending`、`ready`、`queued`、`running`、`waiting_interaction`、`suspended`、`retrying`、`succeeded`、`failed`、`skipped`、`cancelling`、`cancelled`、`interrupted`。
- 事件类型（22）：`run.created`、`run.state_changed`、`run.waiting_interaction`、`run.resumed`、`run.finished`、`node.state_changed`、`node.started`、`node.progress`、`node.log`、`node.artifact`、`node.interaction_requested`、`node.interaction_resolved`、`node.succeeded`、`node.failed`、`node.skipped`、`node.retry_scheduled`、`node.cache_hit`（`payload: { cache_key, module_ref }`）、`checkpoint.created`、`budget.exceeded`、`loop.iteration`、`control.signal`、`warning`。
- `node.artifact` 载荷：`{ artifact_id, asset_id, port_id, mime_type?, size_bytes?, file_name? }`（`artifact_id` 必填，与 `asset_id` 同为内容地址）；大文件实体不进入事件，只通过 `/api/assets/{id}/content` 读取，事件与资产库元数据由服务端持久化。

## 5. UI Registry & Bridge

- 挂载点（7）：`node_body`、`inspector`、`runtime_view`、`console_tab`、`global_panel`、`page`、`dialog`。
- 桥消息（`kemo.contracts/ui-bridge/v1`，扁平信封 `{ protocol, ...message }`）：
  - Host → UI：`init`（上下文：节点、配置、端口、能力、主题、语言）、`state`（配置 + 运行状态/事件计数）、`config_changed`、`event`（运行时事件批量重放）、`action_result`、`dispose`；
  - UI → Host：`ready`、`config_patch`、`action`、`notify`、`resize`、`interaction_decision`。
- `ActionMessage` 动作：`open_dialog`、`run_node`、`submit_interaction`、`request_asset_preview`、`request_export`、`focus_port`、`run_workflow`、`validate_workflow`。
- 声明式 UI（`DeclarativeUiSchema`）字段类型：`text`、`textarea`、`number`、`slider`、`switch`、`select`、`multiselect`、`file`、`json`、`group`、`tabs`。
- 交互面板（`InteractionSchema`）字段类型：`single_choice`、`multi_choice`、`approve_reject`、`slider`、`number`、`text`、`form`；预览块类型：`markdown`、`json`、`image`、`video`、`audio`、`file`、`table`。

Phase 0 冻结契约与运行时校验（`crates/contracts/src/ui.rs`）。Phase 1 已落地 Studio 侧：
`component` 挂载以无 same-origin 的 sandbox iframe 加载包内 `ui/` 资源（`GET /api/packages/{pkg}/ui/{path}`），
宿主与面板仅通过 postMessage（`kemo.contracts/ui-bridge/v1`）交换 `init` / `state` / `config_changed` / `event` / `config_patch` / `action` / `action_result` / `notify` / `resize` / `dispose`。
当前覆盖全部 7 个挂载点（`node_body` 显示声明式字段与组件配置，其余 6 个为 Studio 面板）：`config_patch` 回写宿主配置、`action` 经宿主白名单执行（`run_workflow` / `validate_workflow` / `open_dialog` 已开放，未知动作拒绝）、`event`/`state` 下发运行状态与最近 60 条运行时事件；`page` 挂载点由顶栏「扩展页面」打开，`dialog` 挂载点由 `open_dialog`（按标题匹配注册包声明的弹窗）打开，扩展弹窗可订阅 `node.interaction_requested` 并通过 `interaction_decision` 提交人工决策；等待交互期间自定义浮层位于内置交互遮罩之上。声明式实现类型仍待开放。

## 6. 兼容与演进规则

1. 同一 major 内只允许：新增**可选**字段、新增枚举值、放宽约束；禁止删除/重命名/改语义。
2. 消费方遇到未知枚举值必须降级（`CapabilityStatus::Unknown` / 忽略该贡献），不得 panic。
3. 未知字段在反序列化时忽略（`serde(default)`），需要前向兼容的载荷用 `serde_json::Value`。
4. 破坏性变更提升 major；旧 schema 快照与设计快照统一归档到仓库外的发布档案，不在当前工作目录保留旧文档。
5. 契约冻结后，任何修改先改 `schemas/v1`，再同步 Rust 类型与前端类型，最后补契约测试（`crates/contracts` 已有 19+ 用例）。

## 7. 安全边界

- 扩展包只通过清单静态声明；加载阶段不执行代码。
- 执行器进程由内核启动、cwd 锁定在包根、入口必须是包内安全相对路径（禁止 `..` / 绝对路径）。
- `process.spawn` 权限为 Phase 0 唯一强制门；其余权限按契约记录，供 Phase 1 的治理层使用。
- 生产独占策略（`KEMO_GATEWAY_ONLY=true`，缺省）：宿主只接受官方通道包（包摘要 + `kemo-gateway-v2` 协议），`transport:"http"` 远端执行器禁用，节点/前端不得携带网关 `base_url`/`api_key`（保存 403、运行期再校验），运行期模型必须在宿主实时目录内（目录不可用/为空时拒绝运行）；网关地址、密钥与包摘要仅由宿主启动环境注入，不进入文档、快照或前端。策略在宿主进程内无法自证宿主未篡改；OS 级读取隔离（L3）未交付，强合规需叠加签名发布、最小权限与审计。

## 8. 扩展市场（安装形态）

扩展市场是**分发形态**而非新契约：市场目录（`market/catalog.json`，可用 `KEMO_MARKET_CATALOG` 覆盖）只做索引，条目字段 `id/package_id/version/display/description/publisher/path/permissions/tags/verified`；安装时把条目 `path` 指向的包目录复制到 `<data-dir>/extensions/<package_id>`，随后重新扫描扩展根并原子替换注册中心。约束：

1. 安装目标固定为用户扩展根，不接受任意目标路径；市场条目路径必须位于市场目录内（canonicalize 校验）。
2. 清单 `id/version` 必须与条目一致；安装后必须确实注册成功，否则回滚删除安装目录（422 `package_invalid` 携带清单错误）。
3. 同名包已存在返回 409；卸载只允许 `<data-dir>/extensions/` 下的用户安装包（内部/开发包返回 404，越界 400）。
4. 安装后的包与内置包走同一套契约与权限声明；`source` 标记为 `user`，`verified` 只是市场展示元数据，**不改变信任边界**——权限仍由清单声明、宿主按 `process.spawn` 等门强制。
5. 市场操作与重载共用候选注册状态校验和发布逻辑；运行中的快照阻止卸载。
