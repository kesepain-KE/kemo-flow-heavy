# KEMO 扩展开发指南

本文回答一个问题：**如何在不修改 Rust 内核的前提下，让 KEMO-FLOW-HEAVY 多出一种业务能力。**

一个“能力”的最小载体是**注册包（extension package）**：一个目录 + 一份 `kemo.manifest.json` + 实现文件。
宿主启动或热加载时只读清单、做静态校验，然后把模块、执行器、脚本等贡献登记进注册中心；运行到对应节点时才启动执行器进程。

---

## 1. 包目录约定

```
extensions/builtin/text-tools/
├─ kemo.manifest.json     # 必需：包清单与贡献
├─ runner.js              # executor 入口（本例为 Node.js）
├─ constant.js            # 以下为模块实现
├─ upper.js
├─ lower.js
└─ report.js
```

扩展根目录按以下顺序扫描（同名包 ID 先到先得，后者告警）：

1. `KEMO_EXTENSION_PATHS`（分号/冒号分隔，测试与开发覆盖用）
2. 用户扩展目录：`<data_dir>/extensions/`
3. `<repo_root>/extensions/`
4. `<repo_root>/extensions/builtin/`

清单文件名固定为 `kemo.manifest.json`；缺失或 schema 校验失败的文件不会进入注册中心。

## 2. 清单最小骨架

```jsonc
{
  "schema_version": 1,
  "id": "demo.echo-tools",
  "version": "0.1.0",
  "display": { "name": "示例工具", "description": "演示包" },
  "compat": { "kemo": ">=0.1.0 <0.2.0" },
  "permissions": ["process.spawn"],
  "resources": { "cpu_millicores": 200, "memory_mb": 64, "network": false },
  "contributions": [
    {
      "kind": "executor",
      "id": "node-executor",
      "languages": ["javascript"],
      "transport": "process",
      "protocol": "kemo.contracts/executor/v1",
      "entry": "runner.js"
    },
    {
      "kind": "module",
      "id": "echo",
      "module_type": "script",
      "display": { "name": "回显" },
      "contract": {
        "ports": {
          "inputs":  [{ "id": "text_in", "data_type": "string", "dimension": "single", "required": true }],
          "outputs": [{ "id": "out", "data_type": "string", "dimension": "single" }]
        }
      },
      "implementation": {
        "type": "executor",
        "executor": "demo.echo-tools/node-executor",
        "entry": "echo.js"
      }
    }
  ]
}
```

要点：

- 引用一律使用**限定名**：`<package-id>/<contribution-id>`（上面的 `executor` 字段）。
- `module_type` 使用核心类型（`input`/`agent`/`script`/`prompt`/`api_config`/`custom_config`/`output`/`decision`/`subworkflow`）；未知类型会降级为通用模块并可继续注册。
- `permissions` 中必须包含 `process.spawn`（本地 `process` 传输的执行器）或 `network`（`http` 传输的远程执行器），否则 `resolve_execution()` 会拒绝启动执行（Phase 0 唯一强制权限是 `process.spawn`，Phase 3 远程执行使用 `network`）。
- `transport` 支持 `process`（默认，本地子进程）与 `http`（Phase 3，远程执行服务，见 4.13）；`protocol` 必须等于 `kemo.contracts/executor/v1`。
- 端口 ID 在 input/output 合集中必须唯一；`required: true` 的输入端口没有连线时，运行前静态校验会失败。
- 除 `executor` / `module` / `agent_runtime` 外，清单还可以贡献 `model` 与 `api_adapter`（本地模型服务，见 4.12）以及各类 `ui` 挂载点；核心只校验形状并聚合，不内置任何模型或协议。 

## 3. Executor 协议（JavaScript 示例）

内核启动执行器的方式：

| 语言 | 实际命令 |
| --- | --- |
| `javascript` | `node <包根>/runner.js <args...>` |
| `python` | `python <包根>/runner.py <args...>` |
| 其他 | 直接执行为可执行文件 |

进程的 cwd = 模块实现所在包的根目录；`execute.binding.entry` 是相对该根目录的实现文件路径，executor 需要自行加载它。

通信为 stdin/stdout 上的 NDJSON：

```js
// runner.js 核心逻辑（节选自内置 text-tools）
const readline = require('readline')
const path = require('path')

let acked = false
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  const message = JSON.parse(line)
  switch (message.type) {
    case 'hello':
      acked = true
      respond({ type: 'hello_ack', request_id: message.request_id, limits: { max_runtime_ms: 60000 } })
      break
    case 'execute':
      await runModule(message)          // 加载 binding.entry 并执行
      break
    case 'cancel':
      respond({ type: 'cancelled', request_id: message.request_id })
      break
    case 'shutdown':
      respond({ type: 'shutdown_ack', request_id: message.request_id })
      process.exit(0)
  }
})

async function runModule(request) {
  const handler = require(path.resolve(process.cwd(), request.binding.entry))
  try {
    const outputs = await handler.run(request)
    respond({ type: 'result', request_id: request.request_id, outputs })
  } catch (error) {
    respond({ type: 'error', request_id: request.request_id,
      error: { code: 'EXECUTION_FAILED', message: String(error), retryable: false } })
  }
}
```

模块实现按端口约定返回 `{ <outputPortId>: [DataValue] }`；媒体/文件类输出可返回：

```json
{ "staged_file": "report.md", "file_name": "kemo-report.md", "mime_type": "text/markdown" }
```

内核会把 `staged_file`（相对 `context.output_dir`）写入 CAS，并把输出替换为 `asset_ref`，同时发出 `node.artifact` 事件。

调试技巧：

- `log` 消息会转成 `node.log` 事件出现在控制台；
- 进度用 `progress`；人工交互用 `interaction_request`（Phase 1 已支持：宿主挂起 `waiting_interaction` 并等待 `/api/runs/{id}/interactions/{interaction_id}`，Studio 自动弹出表单）；
- 未握手就发 `execute` 结果会被内核拒绝；`stderr` 用于逃生日志。

### 常驻执行器（进程复用）

启动进程开销大的执行器（本地模型加载、浏览器会话、数据库连接等）可在清单的 executor 贡献里声明常驻能力：

```jsonc
"capabilities": { "resident": true, "streaming": true, "cancel": true, "interaction": true }
```

声明后宿主按 `(<executor-ref>, <program>)` 缓存该执行器进程：同一工作流内相邻节点、以及时间上紧邻的多次运行都复用同一进程，省去重复启动；`hello` 中的 `capabilities.resident` 用于运行时确认。

生命周期与约束：

- 空闲超过 `KEMO_RESIDENT_IDLE_SECS`（默认 60 秒）后进程被丢弃，下一次执行重新拉起；
- `execute` 之间共享进程内状态，执行器必须在每轮 `execute` 开始时自行清理模块级状态（模块仍按无状态契约编写）；
- `cancel`、`interaction_request`、`result`/`error` 仍按单次 `execute` 的 `request_id` 生效，常驻不会改变单次执行的取消与交互语义；
- 执行失败会直接丢弃该进程（不会把脏会话留给下次执行）；
- 建议执行器在启动时记录 `process.pid` 与进程内执行次数并 `log` 输出，便于 E2E 验证复用（内置 `text-tools` 的 `runner.js` 即如此，参考 `tools/e2e/resident-demo.mjs`）。

### 控制信号与条件路由

需要“条件路由 / 门控”的模块在清单里声明 `contract.control`：

```jsonc
"control": { "emits": ["route"] }      // 也可以是 accepts
```

模块实现可以返回结构化结果，内核把它转换为 `control.signal` 事件：

```js
return { outputs: {}, control: { signal: 'route', payload: { route: 'left' } } }
```

工作流中用 `kind: "control"` 边把信号接到目标模块的 `target_port: "control"`，`label` 是分支键
（如 `left` / `right`）。运行时门控未命中的节点会被跳过（`node.skipped`），
参考内置 `text-tools/router` 与 `docs/KEMO-CONTRACTS.md` 的边绑定语义。

## 4. 从零接入一个能力（5 步）

1. 在 `extensions/` 下新建包目录，写 `kemo.manifest.json`（至少 1 个 executor + 1 个 module）；
2. 实现 executor 入口，处理 `hello` → `hello_ack` → `execute` → `result`；
3. 实现模块文件，读取 `execute.inputs`、返回 `outputs`；
4. `cargo run -p kemo-cli -- extensions` 确认包与贡献被登记（JSON 中有 `packages` / `modules` / `executors`）；
5. 启动宿主 → Palette 拖出模块 → 连线 → 保存 → 运行；或 `POST /api/extensions/reload` 热加载。

**验收标准：整个过程不需要修改 `crates/` 下任何文件。**

### 4.1 UI Bridge：为模块提供自定义配置面板（Phase 1）

模块可以声明 `ui` 挂载为 `kind: "component"`，宿主会以 sandbox iframe 加载包内 `ui/` 资源，
并只通过 postMessage 交换配置、运行事件与宿主动作。最小示例（内置 `text-tools` 的 `constant` 模块）：

```json
"ui": [
  {
    "mount": "inspector",
    "kind": "component",
    "title": "文本内容（扩展 Bridge 面板）",
    "entry": "ui/constant-editor.html",
    "priority": 40
  }
]
```

面板页面 `ui/constant-editor.html` 的握手流程（扁平信封 `{ protocol, ...message }`）：

1. 宿主加载 iframe 后发送 `{ protocol: "kemo.contracts/ui-bridge/v1", type: "init", context }`，`context` 含节点信息、当前配置、端口契约、能力声明、主题与语言；
2. 面板回 `{ protocol, type: "ready", bridge: "kemo.contracts/ui-bridge/v1" }`；
3. 宿主随后下发 `state`（配置 + `runtime.run_state`/`runtime.event_count`）与 `config_changed`，并重放最近 60 条 `event`；
4. 面板编辑后发送 `{ type: "config_patch", patch: { value: "..." }, replace?: false }`；
5. 面板可发送 `{ type: "action", action, args, request_id }` 请求宿主动作，宿主以 `action_result` 回复；当前白名单：`validate_workflow`、`run_workflow`、`open_dialog`（`args.dialog` 按标题匹配注册包声明的 `dialog` 挂载），其余动作返回拒绝原因；
6. 可选：`notify`（提示文案）与 `resize`（调整 iframe 高度）；
7. 扩展弹窗（`dialog` 挂载）可消费事件流：等待 `node.interaction_requested`（`payload.schema`、`payload.interaction_id`），渲染决策表单后发送 `{ type: "interaction_decision", interaction_id, decision }`，宿主转交 `POST /api/runs/{id}/interactions/{interaction_id}` 使运行恢复，并以 `action_result`/`notify` 回执。

挂载点当前支持全部 7 种：`inspector`（检查器面板）、`node_body`（声明式字段 + 组件配置）、`console_tab`/`runtime_view`（运行区扩展标签页）、`global_panel`（顶栏「扩展面板」浮层）、`page`（顶栏「扩展页面」全屏浮层，多页签切换）、`dialog`（由 `open_dialog` 打开的模态浮层）。
等待人工交互期间，自定义 `page`/`dialog` 浮层层级高于内置交互遮罩，可由扩展面板接管决策（内置表单仍是默认入口）。
资源 URL 形如 `/api/packages/{package_id}/ui/constant-editor.html`，只允许读取包内 `ui/` 目录。
参考实现：`extensions/builtin/text-tools/ui/constant-editor.html`（配置读写）、`ui/constant-viewer.html`（console_tab + global_panel + page + action）、`ui/constant-dialog.html`（dialog + interaction_decision）、`extensions/builtin/json-tools/ui/extract-editor.html`（验收面板）与 `apps/studio/src/components/UiMountFrame.tsx`；回归用例 `pnpm test:e2e --filter=ui-bridge.mjs`。

### 4.2 端到端验收示例：`json-tools`

`extensions/builtin/json-tools` 是一个完整注册包，演示最终验收要求的能力闭环（全程不修改 `crates/`）：

| 能力 | 包内位置 |
| --- | --- |
| 执行逻辑 | `runner.js`（executor 协议）+ `modules/{source,extract,template,save}.js` |
| 数据契约 | `kemo.manifest.json` 中的 `object`/`string`/`file` 端口声明（`source→extract→template→save`） |
| 配置面板 | 声明式 schema（`paths`/`prefix`/`require_approval`/`file_name`）+ `ui/extract-editor.html` Bridge 面板 |
| 运行时交互 | `template` 模块调用 `interact()` 发起人工审批，Studio 弹出交互面板挂起/恢复运行 |

安装：把 `json-tools` 放入任一扩展根（如 `extensions/builtin/`）→ `POST /api/extensions/reload` → 调色板出现
“JSON 工具（验收演示包）”四个模块。可直接复用 `tools/e2e/acceptance-demo.mjs` 作为回归模板（20 项检查）。

### 4.3 脚本模块：用 `script` 贡献替代手写执行器

不需要专属执行器时，可只声明 `script` 贡献，让模块以 `implementation.type=script` 复用现有执行器（内置 `text-tools` 的 `word_count` 即此模式）：

```json
// contributions 中
{ "kind": "script", "id": "word-count", "language": "javascript",
  "entry": "scripts/word-count.js",
  "executor": "kemo.builtin.text-tools/node-executor",
  "config_schema": { "type": "object", "properties": { "unit": { "type": "string", "enum": ["word", "char"] } } } },
{ "kind": "module", "id": "word_count", "module_type": "script",
  "contract": { "ports": { "inputs": [{ "id": "text_in", "data_type": "string", "required": true }],
                          "outputs": [{ "id": "count", "data_type": "integer", "required": true }] } },
  "implementation": { "type": "script", "script": "kemo.builtin.text-tools/word-count" } }
```

`scripts/word-count.js` 导出 `async function ({ inputs, config, log })`，返回 `{ 端口: 原始值 }` 即可。
执行时工作目录为包根、`binding.entry` 指向脚本入口；回归用例 `pnpm test:e2e --filter=script-demo.mjs`。

### 4.4 配置模块：用 `config` 边向执行节点注入配置（Phase 1 基础版）

**配置模块**是没有 `implementation` 的模块（`prompt`、`api_config`、`custom_config` 等）：它们只在画布上承载配置数据，不参与调度、不产生节点事件。消费模块在 `contract.config_inputs` 中声明所需的配置槽位，Studio 中把配置模块的输出拖到消费方 `cfg` 手柄即建立 `kind:"config"` 边：

```json
// 提示词配置模块（无 implementation，输出 object；default 即注册级默认值）
{ "kind": "module", "id": "prompt_template", "module_type": "prompt",
  "contract": { "ports": { "inputs": [], "outputs": [
    { "id": "config", "data_type": "object", "required": true,
      "default": { "system": "你是 KEMO 助手。", "user": "请总结：{{text}}" } } ] } },
  "ui": [{ "mount": "node_body", "kind": "declarative",
           "schema": { "type": "object", "properties": {
             "system": { "type": "string", "x-ui-widget": "textarea" },
             "user": { "type": "string", "x-ui-widget": "textarea" } } } }] }

// 消费模块声明配置槽位
{ "kind": "module", "id": "compose", "module_type": "script",
  "contract": {
    "ports": { "inputs": [{ "id": "text_in", "data_type": "string", "required": true }],
               "outputs": [{ "id": "text", "data_type": "string", "required": true }] },
    "config_inputs": [
      { "id": "prompt", "module_type": "prompt", "required": true },
      { "id": "api", "module_type": "api_config", "required": true } ] } }
```

执行器在 `execute.config_inputs` 中收到 `{ prompt: {...}, api: {...} }`（多个绑定同一槽位时为数组）。
运行前静态校验保证 `required` 槽位已绑定、类型匹配、`multiple=false` 不重复。参考实现：
`modules/compose.js`、`extensions/builtin/text-tools` 的 `prompt_template`/`api_config`/`compose`；回归用例
`pnpm test:e2e --filter=config-demo.mjs` 与 `pnpm test:e2e --filter=config-ui.mjs`。

**配置默认值与作用域（Phase 1）**：有效配置按三层浅合并——① 注册默认（端口 `default`；`config` 端口摊平字段，其余端口以端口 ID 为键）→ ② 工作流 `shared_config[<模块 QualifiedRef>]`（工作流级共享，Studio 检查器可直接编辑）→ ③ 配置节点自身 `config`（节点局部覆写）。实现示例见 `text-tools` 的 `prompt_template`/`api_config`，回归用例
`pnpm test:e2e --filter=config-scope-demo.mjs`（API 链）与 `pnpm test:e2e --filter=shared-config-ui.mjs`（Studio 编辑）。

### 4.5 Agent 运行器：用 `agent_runtime` 贡献接入 Agent 模块（Phase 1）

**Agent 运行器**是注册包贡献的一组执行入口（`execution.executor` + `execution.entry`），自身仍遵循
Executor Protocol；`module_type:"agent"` 的模块只声明 `implementation:{ "type":"agent_runtime", "runtime":"<pkg>/<runtime-id>" }`，
宿主解析时取运行器声明的执行器与入口，不包含任何 agent 专属逻辑：

```json
// 运行器贡献
{ "kind": "agent_runtime", "id": "echo-agent",
  "execution": { "executor": "kemo.builtin.text-tools/node-executor",
                 "entry": "agent/echo-agent.js" },
  "capabilities": { "tool_use": "unsupported", "interaction": "supported",
                    "resume": "unsupported", "multimodal": "unsupported" } }

// Agent 模块只引用运行器
{ "kind": "module", "id": "agent_echo", "module_type": "agent",
  "contract": { "ports": {
    "inputs": [{ "id": "text_in", "data_type": "string", "required": true }],
    "outputs": [{ "id": "summary", "data_type": "string", "required": true }] },
    "config_inputs": [{ "id": "model", "module_type": "api_config" }] },
  "implementation": { "type": "agent_runtime",
                      "runtime": "kemo.builtin.text-tools/echo-agent" } }
```

运行器入口文件的导出函数与脚本/执行器模块一致：`async ({ inputs, config_inputs, context, log })` 返回输出端口映射；
运行器日志经 `node.log` 事件上报。注册中心快照通过 `GET /api/extensions` 的 `agent_runtimes` 数组暴露
运行器能力声明，Studio 调色板按 `module_type` 通用渲染 Agent 模块。参考实现：
`extensions/builtin/text-tools/agent/echo-agent.js`；回归用例 `pnpm test:e2e --filter=agent-demo.mjs`。

#### 智能体选择与本地运行器

`implementation.runtime` 仍是默认运行器。模块可另声明 `runtime_choices`（名称 → 完整 agent_runtime 引用，必须包含默认项）。注册时校验全部引用。节点只保存 `config.agent` 的选项名称；省略使用默认值，未声明的值会被拒绝。未声明选项的旧模块不受影响。修改选项名称需考虑已有工作流的迁移。

内置 `kemo.builtin.kemo-gateway/gateway_agent` 共用 `agent/cli.js`，由静态绑定参数选择一个 CLI。授权原生工具后，Pi、Claude Code（acceptEdits）和 Codex（workspace-write）在独立伪终端中运行各自的交互界面。DSH 当前使用 headless，旧版禁用工具的节点仍用非交互入口。模型和思考程度由工作台选择，`config.system` 为任务指令。模型需支持函数调用，工具数量、并行调用和多模态能力取决于网关模型。

1. 在源码仓库根目录运行 `pnpm agents:install`（Node.js 22.19+）。版本与校验值见 `tools/agent-runtimes/package-lock.json`。不向全局安装，不随桌面安装包分发。仅验证 Windows x64 源码环境；使用和再分发须遵守各自许可。独占模式更新官方包后须重新核对摘要。
2. 连接必需的文本任务 `text_in`，可选参考文件 `source` 和参考文件组 `sources`（合计最多 64 个）。执行器按单文件、文件组的顺序把宿主提供的资产副本放入工作目录，命名为 `reference.扩展名`、`reference-2.扩展名` 等，不采用工作流中的本机路径。智能体回复走 `text`，文件由宿主校验并导入 CAS。文件输出端口取决于交付方式：
   - **自动收集**（`delivery: "auto"`，Studio 新节点默认）：提示 CLI 将成果写入本次任务的 `deliverables/`。仅收集直属普通文件，按名称排序，最多 64 个；不递归，不收集链接、点开头的文件、常见临时文件等。即使只有一份也走 `files` → `sources`。文件组已连线时必须交付至少一份合格文件，否则上游节点失败（`INVALID_OUTPUT`）；未连线时允许只返回文本。
   - **指定文件**（`named`）：`output_file` 必须是单个文件名，文件在本次任务根目录，走 `file` → `source`。优先匹配原名；省略扩展名时可匹配同名加一个扩展名的文件，与自动收集一样排除 `.tmp`、`.log`、`.key` 等候选。多个候选由用户选择，不再调用模型。写明 `.md` 时不能用 `.txt` 替代。未找到时报告文件验收失败（`INVALID_OUTPUT`）。
   - **仅文本**（`text`）：不收集文件，不改变 CLI 工具授权范围。旧节点未设置 `delivery` 时，有文件名按“指定文件”，否则按“仅文本”运行。

   切换交付方式时，Studio 会保留并标红不匹配的连线。切回原方式或修正连线后才能运行；宿主也会校验。关闭原生工具时仅支持文本交付。并行节点同时请求授权或选文件时，工作台按事件顺序逐项展示，每次应答只处理对应的请求。

3. **授权范围是本次节点执行**，不是逐条命令。启动 CLI 前通过 `interaction_request` 请求确认，120 秒无人确认会超时；拒绝不启动，不能通过保存工作流预先批准。授权包括信任本次新建的任务目录，不修改全局信任配置。CLI 原生权限规则仍然有效。终端不转发按键，也不自动回答额外授权；若 CLI 要求进一步确认，任务可能等待至超时，可从顶部停止工作流。旧节点 `tools:false` 保持纯文本，可在检查器恢复；原有 `true` 不代表已授权。工作台仅应在可信本机使用，能访问宿主交互 API 的调用者也可以应答。独立工作目录不是 OS 沙箱；工具可能访问目录外的数据、联网或执行命令。不要对不可信文档、工作流或网关授予本机工具权限。
4. 每次执行使用独立工作目录和临时 CLI 配置目录。工作目录留在运行工作区，结束时只清理临时配置。不自动引入个人凭据、MCP、技能、记忆或跨节点会话。回环 HTTP 桥使用随机端口与会话令牌，真实网关密钥不进入 CLI 环境、命令行或工作流。通过 Messages / Responses 转换工具定义、调用 ID、历史消息、结果及流式文本。仅在网关完整终态校验后交付工具调用，不将模型文本解释为命令。服务端专用工具（如 Responses 托管搜索）不是本机函数，不能映射的类型在事件中提示。
5. 工具由 CLI 执行，没有旧桥的四轮上限；节点超时（默认 600 秒）、请求大小与取消机制仍生效。`node.log` 的 `data.kind` 标记 `agent.started` / `agent.turn` / `agent.tool_call` / `agent.tool_result` / `agent.completed`，按执行 ID 和 `call_id` 关联。取消时中止网关请求，并尝试终止运行器及子进程。

   - 同一任务只启动一个 CLI。交互入口接收一次性任务标识，回环桥在用户消息中换回实际正文，避免正文出现在进程命令行或被解释成终端操作。终端中显示的是任务标识及 CLI 侧的模型别名，实际推理模型以工作台为准。Codex 标题请求不转发给网关。最终文本来自网关完成响应，不从终端画面提取。
   - `agent.terminal` 为只读采样画面（`pty`）或标准输出（`pipe`）。在执行器中解析光标、擦除和颜色；只保存文本与样式，不转发原始控制包或 DSH 的 stderr。画面为 96 列、20 行，最多附带 24 行回滚。通常每 400 ms 采样，重复画面不入库，长任务限流。网页轮询刷新，回看不等同于逐帧录像。旧运行没有画面时显示执行记录。
   - 终端会显示本地路径、命令、工具输出或文件内容。已知的网关密钥和临时桥令牌做脱敏处理，但无法识别文件中所有其他敏感信息。画面随运行事件入库，可被有权限读取运行历史的调用者访问；Studio 不把它推送给扩展面板。
6. 离线回归：`pnpm test:e2e --filter=agent-protocol.mjs` 和 `pnpm test:e2e --filter=agent-delivery.mjs`。集成验收：由调度器创建独立测试宿主，运行 `pnpm test:agent --filter=agents-ui`。使用四个真实 CLI 和模拟 KEMO 服务，验证原生写文件、同名选择、文件组交接、凭据隔离、授权与取消，不验证线上付费模型。

#### 4.5.1 Agent 节点内交互：执行过程中 `interact()`（Phase 3）

Agent 运行器**不需要**任何 Agent 专属交互通道：节点执行过程中直接调用 `interact(schema, options)`
（与人工决策模块相同的 Executor Protocol 交互消息），宿主会把运行挂起为 `waiting_interaction`，
Studio 弹出交互面板（或外部调用方 `POST /api/runs/{id}/interactions/{interaction_id}`），
决策返回后运行器继续执行并产出输出。整个过程核心框架零修改。

```js
// 注册包内的 Agent 运行器（节选）
module.exports = async function echoAgent({ inputs, config, log, interact }) {
  const text = inputs.text_in[0].value
  if (config.confirm === true) {
    const decision = await interact(
      {
        title: '是否允许该 Agent 继续？',
        fields: [{ id: 'approve', type: 'approve_reject', label: text }],
      },
      { timeoutSeconds: 120 },
    )
    const approved = decision && decision.approved === true
    return { summary: `${approved ? '已确认' : '已驳回'}: ${text}` }
  }
  return { summary: `echo: ${text}` }
}
```

- 节点级开关放在模块节点 `config`（如 `{ "confirm": true, "title": "..." }`），无需新增端口或清单字段；
- 运行器贡献的 `capabilities.interaction` 应声明为 `"supported"`；
- 交互标题/字段/提交按钮完全由运行器传入的 `schema` 决定，Studio 与外部 API 按同一契约渲染/提交；
- 回归用例：`pnpm test:e2e --filter=agent-interact-demo.mjs`（批准/驳回双路径：挂起 → 决策 → 继续 → 下游报告产物）。

### 4.6 节点级缓存：把纯函数模块标记为 `cacheable`（Phase 2）

模块声明 `"cacheable": true` 后，内核会在执行前计算内容指纹：包版本 + 模块引用 + 节点 `config` +
`config_inputs` + 数据输入。**任意一项变化（包括升级注册包版本）都会让缓存自然失效**，因此不需要手写失效逻辑：

```json
{ "kind": "module", "id": "upper", "module_type": "script",
  "cacheable": true, "contract": { "...": "..." } }
```

- 命中时复用上次成功执行的输出、`node.artifact` 与 `control` 信号，不启动执行器进程，`node.succeeded.payload.duration_ms = 0`；
- 每次命中额外发出 `node.cache_hit`（`payload.cache_key` 为 64 位 sha256、`payload.module_ref`）；
- 只对声明 `cacheable` 的模块生效；要求模块是**纯函数式**（相同输入 + 配置得到相同输出，且不依赖隐藏状态/时间/外部随机源）；
- 服务端以 SQLite 表 `node_cache` 持久化（WAL），缓存只是派生数据：直接清空该表即可整体失效；
- 参考实现：内置 `text-tools` 0.2.0 的 `upper` 模块；回归用例 `pnpm test:e2e --filter=cache-demo.mjs`（同输入第二次命中、输入变化失效）。

### 4.7 多模态资产：媒体端口、上传与预览（Phase 2）

媒体端口（`file`/`image`/`audio`/`video`）的输出有两种合法形态，内核负责入库与事件：

```js
// 形态一：暂存文件（相对 context.output_dir），内核写入 CAS 后替换为 AssetRef
return { report: { staged_file: 'report.md', file_name: 'report.md', mime_type: 'text/markdown' } }
// 形态二：直接引用资产库中已有资产（asset_id 必须是 sha256:<hex> 且实体存在）
return { file: { asset_id: 'sha256:…', mime_type: 'image/png', size_bytes: 70, file_name: '像素.png' } }
```

- 本地进程使用 `file` 输入时，若模块包和执行器包都声明了 `workspace.read`，可用 `context.assets[inputs.source[0].value.asset_id]` 取文件（示例端口名 `source`）。`path` 是经过摘要校验的临时副本，`size_bytes` 来自实际字节；按只读使用，执行结束即回收，不能把路径当持久引用。HTTP 执行器不接收这些路径。
- 运行结束发 `node.artifact`：`{ artifact_id, asset_id, port_id, mime_type?, size_bytes?, file_name? }`；Studio 控制台自动渲染 `.artifact-preview`（图片/音视频内联，其他类型下载）。
- `GET /api/assets?limit=`、`POST /api/assets?file_name=`（原始字节，上限 64 MiB）、`GET /api/assets/{id}`、`GET /api/assets/{id}/content`（流式 + `Range`/206/416 + immutable 缓存 + `filename*` 下载头）、`DELETE /api/assets/{id}`（被引用返回 409）、`POST /api/assets/gc?grace_seconds=&dry_run=`，详见 `docs/KEMO-HTTP-API.md`。
- 资产治理：资产总量受 `KEMO_ASSET_QUOTA_BYTES`（默认 512 MiB）限制，超配额上传返回 413 `asset_quota_exceeded`；GC 会保留仍被工作流/运行/节点输出/事件引用的资产，只回收超过宽限期的未引用资产。
- Bridge 面板可通过宿主动作上传本地文件并回写节点配置：

```json
{ "type": "action", "action": "request_asset_upload", "args": { "accept": "image/*" }, "request_id": "req-1" }
```

宿主选择文件 → 上传资产库 → 把 `{ asset_id, mime_type, size_bytes, file_name }` 扁平合并进节点 `config`，并回 `action_result`。
- 参考实现：`extensions/builtin/media-tools`（`asset_input` 透传 `AssetRef` + `file_info` 读取摘要 + `ui/asset-panel.html` 上传/预览面板）；
  回归用例 `pnpm test:e2e --filter=multimodal-demo.mjs`（API）与 `multimodal-ui.mjs`（Studio 预览）。

### 4.8 故障恢复：可重试错误与 `limits.max_retries`（Phase 2）

模块清单在 `limits.max_retries`（0–10）声明重试预算；执行器只需把错误标成可重试：

```json
{ "type": "limits", "max_retries": 2, "timeout_seconds": 30 }
```

```js
// 执行失败时回 error，retryable=true 触发内核重试
return send({ type: 'error', request_id, error: { code: 'TRANSIENT', message: '上游抖动', retryable: true } })
```

- 内核收到 `retryable` 错误后发出 `node.state_changed → retrying` 与 `node.retry_scheduled`（`{attempt, delay_ms, error}`），指数退避（100ms 起、1s 封顶）后重新拉起执行器；`node.started.attempt` 记录第几次尝试（1 起）。
- 只有成功尝试的输出、`control` 与 `node.artifact` 会进入下游与运行记录；预算耗尽按普通失败处理（只发一次 `node.failed`，错误保留 `retryable` 与执行器原因）。
- 参考实现：`extensions/builtin/text-tools` 的 `flaky` 模块（`config.behavior.fail_times` 注入瞬时失败）；回归用例 `pnpm test:e2e --filter=retry-demo.mjs`。

### 4.9 资源调度：模块级并发上限（Phase 2）

注册包不需要写调度代码，只需在模块清单声明并发上限，内核会按模块引用在所有运行/分支间共享信号量：

```json
{
  "kind": "module",
  "id": "slow",
  "module_type": "script",
  "limits": { "max_concurrency": 1, "timeout_seconds": 15 }
}
```

工作流侧可用 `WorkflowDocument.metadata.limits.max_parallel`（1–16）限制单次运行内同时执行的节点数；宿主侧 `KEMO_MAX_CONCURRENT_RUNS`（默认 4）限制同时推进的运行数，超出者在 `created` 状态排队。

- 参考实现：内置 `text-tools` 的 `slow` 模块（`modules/slow.js` 按 `config.ms` 延迟）；回归用例 `pnpm test:e2e --filter=scheduling-demo.mjs`（模块串行化、工作流并发上限校验、二级宿主运行排队）。
- 注意：`max_concurrency` 是**进程级信号量**，覆盖同一宿主内所有运行；重启宿主后按当前清单重建。

### 4.10 子工作流：把一个完整工作流注册为模块（Phase 2）

子工作流模块把注册包内的一个**完整工作流文档**封装成可复用模块，调用方无需知道内部节点：

1. 在包内放工作流文件（例如 `workflows/pipeline.json`），并在文档 `metadata.version` 写入版本号；
2. 在 `metadata.subworkflow` 声明输入/输出绑定：外层端口 → 内层 `{node, port}`；
3. 在清单里贡献 `module_type: "subworkflow"` 的模块：

```json
{
  "kind": "module",
  "id": "text_pipeline",
  "module_type": "subworkflow",
  "display": { "name": "文本处理管线" },
  "contract": {
    "ports": {
      "inputs": [{ "id": "text_in", "data_type": "string", "required": true }],
      "outputs": [{ "id": "text", "data_type": "string", "required": true }]
    }
  },
  "implementation": {
    "type": "subworkflow",
    "workflow": "workflows/pipeline.json",
    "version": "1.0.0",
    "max_depth": 4,
    "max_nodes": 100
  }
}
```

内层文档的绑定示例：

```json
"metadata": {
  "version": "1.0.0",
  "subworkflow": {
    "inputs": { "text_in": { "node": "upper", "port": "text_in" } },
    "outputs": { "text": { "node": "lower", "port": "text" } }
  }
}
```

- 版本锁定：文件 `metadata.version` 必须等于 `implementation.version`；升级子工作流需提升包版本与声明版本。
- 绑定端口不得已有数据入边（输入由外层播种）；内层目前只支持纯数据工作流（控制边/回环/嵌套子工作流会被拒绝）。
- `max_depth`（1–8，默认 4）限制嵌套层级（当前内层不允许再嵌子工作流，深度预算为后续演进保留）；`max_nodes`（默认 200）限制内层节点数。
- 内层节点事件使用 `外层节点.` 前缀（例如 `pipe.upper`）；顶层运行报告中只登记外层节点。
- 参考实现：内置 `text-tools` 的 `text_pipeline` 模块（`workflows/pipeline.json` = `upper→lower`）；回归用例 `pnpm test:e2e --filter=subworkflow-demo.mjs`。

### 4.11 从本地导入组件包

在 Studio 的「模块库 → 导入注册包」选择一个根目录含 `kemo.manifest.json` 的文件夹。压缩包请先解压。有必需依赖时可继续选择依赖包文件夹，整组预览和提交。点击「预览权限」时才把包内文件发送给当前宿主；宿主不读取浏览器提供的绝对路径，也不向第三方查询或下载组件。

确认包名、版本、声明权限和来源后点击「确认安装」。预览和安装阶段只解析清单、校验依赖和策略，不执行包内脚本。**组件包可以包含可执行代码，摘要只校验两次提交内容一致，不证明来源可信。** 请只选择整理好的分发目录，避免包含私有文件、密钥或开发依赖。每次最多 16 个包、1024 个文件，合计 32 MiB。

离线 CLI 使用同一校验和安装流程。以测试样本为例（不要与正在运行的宿主共用数据目录）：

```sh
kemo package install tools/e2e/fixtures/hello-kemo --dry-run
kemo package install tools/e2e/fixtures/hello-kemo --confirm
kemo extensions
kemo package uninstall kemo.demo.hello-kemo
```

可一次传入多个文件夹；不带 `--confirm` 只预览。目标固定为 `<data-dir>/extensions/<package_id>`，已有同名包不覆盖。面板仅列出用户安装的包，卸载会令仍引用该包的工作流无法通过校验。工作流文件另从资源管理器导入，不附带安装代码。回归：`pnpm test:e2e --filter=packages`。

#### 依赖与独立界面组件

每个包 ID 只有一个生效版本，保持开发目录、用户目录、内置目录的优先级。完整裸版本精确匹配；支持 `^1.0.0`、`~1.2.0`、`>=1.0.0 <2.0.0`、`*`。必需依赖检查版本和贡献是否存在，失败沿依赖链传播；显式必需包依赖环不可用，单纯静态引用不要求扫描顺序。可选依赖缺失时提示而不自动安装。

提供包 `demo.editor` 的贡献示例：

```json
{"kind":"ui_component","id":"shared","entry":"ui/editor.html","mounts":["inspector"],"bridge":"kemo.contracts/ui-bridge/v1","capabilities":["read_config","write_config"],"props_schema":{"type":"object","properties":{"label":{"type":"string"}}}}
```

消费包在顶层声明 `"dependencies":[{"ref":"demo.editor/shared","version":"^1.0.0"}]`，然后在模块的 `ui` 数组中添加：

```json
{"mount":"inspector","kind":"component","component":"demo.editor/shared","props":{"label":"字段配置"}}
```

同包引用也使用完整标识，无需声明自身依赖。跨包引用要求显式声明；可选组件不可用时跳过对应挂载。组件的 `entry` 和 `component` 二选一。界面来自提供包的 `ui/`，初始化属性读取 `init.context.props`，实例配置读取 `init.context.config`，二者不合并。引用组件默认没有数据权限；宿主按声明限制读写配置、读端口、运行状态和事件等能力。完整双节点示例与浏览器断言见 `tools/e2e/registry-ui.mjs`。

启动、重载不会联网安装。服务运行时请从 Studio 或 HTTP API 操作相同数据目录。包依赖冲突不会隐式升级或覆盖。重载失败保留原快照；运行期间不能卸载包、更换现有包版本或更改现有模块并发上限。卸载成功返回可恢复路径。移动文件失败时会尝试逆序回滚；意外断电不具备跨目录事务保证。

### 4.12 本地模型服务：`model` + `api_adapter` 贡献（Phase 3）

本地/远程模型的接入同样全部来自注册包，核心框架只提供**平台级目录与探活入口**，不理解任何模型协议（OpenAI、Ollama、Anthropic……都由适配器包实现）。最小步骤：

1. 在包里声明执行器（用于运行适配器脚本，建议 `cancel: true`、`streaming: false`，探活场景不需要常驻）。
2. 贡献 `model`：`provider`、`model`、`modalities`、`context_window`、`max_output_tokens`、`capabilities.structured_output/tool_calling/reasoning/streaming`（枚举 `supported|unsupported|unknown`）、`params_schema`（温度/系统提示等参数形状）、`secret_refs`（如 `api_key`）与 `ui`。
3. 贡献 `api_adapter`：声明 `protocol`（如 `openai-chat-completions`）与 `execution`（执行器 + 入口，例如 `adapters/openai-compatible.js`，入口接收 `{ action:"probe", base_url, model, api_key, provider_config, timeout_seconds }` 并输出 `result` 端口）。协议翻译只存在于适配器代码里。
4. 平台级 API 自动生效：`GET /api/models` 返回所有注册包贡献的模型/适配器；`POST /api/models/probe` 通过适配器执行器探测端点（端点不可达返回 `result.reachable:false`，不是接口错误）。Studio 的 `api_config` 模块若把字段声明为 `"x-ui-widget": "model-select"`，检查器会渲染为已注册模型下拉；注册包的 `global_panel` 组件可通过 Bridge action `list_models` / `probe_model` 做自己的面板。
5. 业务模块在运行时通过 `config` 边拿到 `api_config` 输出（`base_url`/`model`/`api_key` 等），再由模块自己的协议客户端（或复用适配器同一套 `lib/http` 逻辑）调用端点。开发夹具 `tools/e2e/fixtures/extensions/local-model/`（清单 + `runner.js` + `adapters/openai-compatible.js` + `agent/local-chat.js` + `modules/model-probe.js` + `ui/local-model-panel.html`）是 Openai 兼容范例；协议前缀约定 `openai-chat-completions`，只在 `KEMO_GATEWAY_ONLY=false` 的开发宿主加载。生产独占模式请使用 §4.14 的 KEMO Gateway 通道。

要点：

- `api_key` 优先走 `secrets`（例如 `KEMO_MODEL_API_KEY`）；清单里用 `secret_refs` 声明即可，不要写进包文件。
- 探活适配器以独立执行器进程运行、不带常驻复用，避免探测失败挂住进程池；超时由适配器与 `ExecutorManager` 双重约束。
- 同一协议可以有多套适配器（例如 `openai-compatible` 与 `ollama`），`POST /api/models/probe` 可用 `adapter` 显式指定；缺省时使用注册中心里第一个可用适配器。

### 4.13 远程计算资源：`http` 传输执行器（开发模式；生产独占模式禁用）

> 生产独占模式（`KEMO_GATEWAY_ONLY=true`，缺省）会拒绝 `transport:"http"` 执行器与远程模型端点：模型调用只能经官方 KEMO Gateway 适配器。本节仅适用于显式开发模式或受控的本地集成测试。

把节点执行派发到本机以外的执行环境（远程 API、GPU 主机、容器等）同样只需要注册包，核心框架不理解远程调度：

1. 在包里贡献执行器：`"transport": "http"`，`"entry": "http://host:port/path"`（或 `"env:KEMO_REMOTE_EXECUTOR_URL"`），`protocol` 必须为 `kemo.contracts/executor/v1`；清单权限需包含 `network`。
2. 贡献模块（`implementation.type = "executor"`）引用该执行器；`implementation.entry` 作为远程任务路由键（如 `tasks/transform`），仍必须是安全相对路径（不能含 `..`），`timeout_seconds` 写在 `implementation` 里。
3. 远程执行服务实现一次 `POST` 协议：请求体是带 `"type":"execute"` 的 `execute` 消息，响应返回 `{ "protocol": "kemo.contracts/executor/v1", "request_id": "...", "messages": [ {"type":"log",...}, {"type":"result",...} ] }`。日志会进入运行事件流与节点日志，`error` 消息的错误码/可重试标记原样透传。
4. 无需修改内核：`registry.resolve_execution()` 识别 `transport=http` 后返回 `endpoint`，`ExecutorManager` 走 HTTP 一次性交换（不建立常驻会话，不支持执行中交互/取消）。连接失败、超时分别为可重试的 `EXECUTOR_UNAVAILABLE`、`EXECUTOR_TIMEOUT`；协议/HTTP 状态问题为 `EXECUTOR_PROTOCOL_ERROR`。

目标服务的实现者需要遵守的请求/响应细节、鉴权头（节点 secrets 的 `KEMO_REMOTE_EXECUTOR_TOKEN`）、响应上限与已知限制见 **`docs/KEMO-REMOTE-EXECUTOR.md`**。

参考实现（开发夹具）：`tools/e2e/fixtures/extensions/remote-compute/`（`kemo.manifest.json` + `server/mock-remote-executor.mjs`）。宿主默认不扫描该目录；旧 `remote-compute-demo.mjs`/`remote-compute-ui.mjs` 已随夹具迁移删除，联调时请用夹具包自行搭建最小宿主。

要点：

- 远程执行器默认加载自 `extensions/` 扫描根；`mock-remote-executor.mjs` 是零依赖 Node 服务，端口可用 `KEMO_REMOTE_EXECUTOR_PORT` 覆盖。
- 端点只支持 `http://`（Phase 3 不内置 TLS）；需要 HTTPS 时在注册包侧前置代理。
- 执行器清单仍要求 `languages` 字段；http 执行器可以声明 `["http"]`。

### 4.14 生产独占策略（KEMO Gateway 通道）

面板/注册包在 **生产模式**（宿主 `KEMO_GATEWAY_ONLY=true`，缺省）下不再自由接入模型与远程执行：独占策略由宿主执行，注册包无法绕过，但清单需要满足以下约束才能被加载：

1. **只允许官方通道包**：宿主校验包目录摘要（`KEMO_GATEWAY_PACKAGE_SHA256`，构建产物计算值）与清单身份；生产环境不接受非官方 `api_adapter`。包内适配器必须声明 `protocol:"kemo-gateway-v2"`，模型贡献必须声明 `declarative_only:true`（声明式描述，不携带可执行端点）。
2. **模型目录由宿主注入**：`GET /api/models` 实时聚合网关 `/model/models`；`POST /api/models/probe` 固定使用官方适配器，节点/前端不得提供 `base_url`/`api_key`（保存与运行期均拒绝），密钥只在宿主进程环境（`KEMO_GATEWAY_API_KEY`）与子进程注入的 `KEMO_GATEWAY_API_KEY` 中。
3. **远程执行器禁用**：`transport:"http"` 的 `execute` 派发在独占模式被拒绝（`gateway_http_transport_disabled`），本地 `process` 执行器仍可用于包内脚本/agent 逻辑，但任何模型调用必须经官方适配器。
4. **本地安装策略**：安装动作会读取包内清单并调用同一策略校验；非官方协议包安装返回 422 并回滚。
5. **旧工作流迁移**：`kemo migrate gateway-policy --data-dir <dir> [--dry-run]` 输出逐工作流/节点问题报告（类型、风险、是否可自动迁移）；自动删除节点 `api_key`、移除指向官方 origin 的 `base_url`，非官方 `base_url` 保留并标记人工处理，本地模型/远程执行器模块标记人工迁移；迁移后运行期按新策略校验。

已知边界：策略不能证明宿主自身未被篡改；L3（OS 级读取隔离）尚未交付，强合规声明需配合签名发布与最小权限运行。开发与 E2E 需显式 `KEMO_GATEWAY_ONLY=false`（本地模型/远程计算夹具包也仅在此模式可用）。

## 5. 静态校验与常见错误

| 现象 | 原因 |
| --- | --- |
| 包完全不出现在 `/api/extensions` | 目录层级不对（清单必须位于扫描根的**直接子目录**），或清单 JSON/schema 校验失败（看 `errors`） |
| 模块出现但调色板显示 UNKNOWN | `module_type` 不在核心枚举；已降级，仍可运行 |
| 运行时报“模块 xxx 未声明 implementation” | `implementation` 缺失或 `type` 不受支持 |
| 运行时报“权限不足 … process.spawn” | 执行器所在包未声明 `process.spawn` |
| 运行时报“入口路径不能包含 `..`” | `entry` 必须是包内安全相对路径 |
| 模块运行但无输出 / INVALID_OUTPUT | 输出端口 ID 与 `contract.ports.outputs` 不匹配，或媒体输出缺少合法 Ref/`staged_file` |
| 校验报“控制边信号未在模块 control.emits 中声明” | `source_port` 必须来自源模块 `contract.control.emits`，且 `target_port` 为 `control` |
| 控制边保存后变成 data 边 / 分支不生效 | 检查 `kind: "control"` 与 `label`；Studio 渲染的琥珀色虚线即控制边 |
| 运行时报“子工作流 xxx 版本不匹配” | `implementation.version` 必须等于工作流文档 `metadata.version` |
| 运行时报“目前仅支持纯数据工作流” | 内层工作流含控制边/回环/嵌套子工作流；Phase 2 只支持纯数据 |
| 运行时报“输入绑定指向不存在的内层端口” | 检查内层 `metadata.subworkflow.inputs/outputs` 的 `{node,port}` 是否与内层节点/端口一致 |
| 校验报“必填 config input xxx 没有绑定配置模块” | 消费模块的 `config_inputs[].required=true` 必须有 `kind:"config"` 边，`target_port` 与槽位 id 一致 |
| 校验报“配置边 xxx 的源端口类型必须是 object” | 配置模块输出端口必须声明 `data_type:"object"` |
| 配置模块被当成普通节点运行/报缺少 implementation | 配置模块必须省略 `implementation`；只能提供 `config` 边，不能接 `data` 边 |
| 校验报“agent_runtime 实现缺少 runtime 引用” | `module_type:"agent"` 且 `implementation.type=agent_runtime` 时必须写 `runtime` |
| 运行报“Agent 运行器 xxx 未注册” | `implementation.runtime` 指向的 `agent_runtime` 贡献未加载，或包 ID/贡献 ID 拼写不一致 |
| `GET /api/models` 里缺少模型 | 清单 `model` 贡献未通过形状校验，或包加载失败（看 `/api/extensions` 的 `errors`） |
| `POST /api/models/probe` 返回 422 `probe_failed` | 适配器执行器/入口不可用、输出端口不是 `result`，或包未声明 `process.spawn` |
| 探活结果 `reachable:false` | 适配器正常执行但端点连接失败——这是业务结果，不是接口错误，检查 `result.error`/`base_url` |
| 检查器里模型字段是普通输入框而非下拉 | 字段未声明 `"x-ui-widget": "model-select"`，或没有注册包贡献任何 `model` |
| 运行报“权限不足 … network” | `http` 传输执行器所在包未声明 `network` |
| 运行报“远程执行器 xxx 缺少 endpoint（entry）” | `transport:"http"` 的执行器 `entry` 为空 |
| 运行报“无法连接远程执行服务 …” | 远程服务未启动/端点不可达；`EXECUTOR_UNAVAILABLE` 可重试，按 `limits.max_retries` 生效 |
| 运行报“远程执行响应 …”/`EXECUTOR_PROTOCOL_ERROR` | 远程服务未按执行器协议返回：检查 HTTP 状态、JSON 信封、`protocol`/`request_id`、chunked 与响应大小 |
| 运行报“脚本实现要求执行器使用 process 传输” | `script`/`agent_runtime` 实现不支持 `transport:"http"`，远程执行仅用于 `executor` 实现 |

## 6. 版本与兼容

- 扩展包 `version` 使用严格 SemVer；`compat.kemo` 用于宿主版本范围匹配（在注册阶段强制检查）。
- 同一 major 契约内新增可选字段不会破坏旧包；未知枚举值应降级而不是崩溃。
- 需要内核新能力时，优先新增**可选**动作/字段；破坏性变更须提升契约 major。
