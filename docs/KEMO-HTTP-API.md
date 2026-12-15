# KEMO HTTP API（Phase 0–3）

Base URL：`http://127.0.0.1:8790`（`kemo serve --host --port` 可改）。所有请求/响应均为 `application/json`。
Studio 静态资源与 API 同端口托管；未构建前端时只提供 API。

统一错误信封：

```json
{ "error": { "code": "not_found", "message": "未找到工作流：wf-xxx", "details": { } } }
```

常见 `code`：`bad_request`、`not_found`、`conflict`、`internal_error`；校验类错误另见 `graph_invalid` / `run_not_active`；独占模式（KEMO Gateway only）另有 `gateway_policy_violation`、`gateway_key_in_node_forbidden`、`gateway_key_in_probe_forbidden`、`gateway_origin_override_forbidden`、`gateway_model_unavailable`、`gateway_catalog_unavailable`、`gateway_catalog_empty`、`gateway_catalog_protocol_error`、`gateway_catalog_auth_error`、`gateway_not_configured`、`gateway_protocol_mismatch`、`gateway_package_not_official`。

> 独占模式：宿主以 `KEMO_GATEWAY_ONLY=true` 启动时，只接受官方 `kemo.builtin.kemo-gateway` 注册包声明的 `kemo-gateway-v2` 适配器与 Kemo Protocol 2.0；网关地址、密钥、模型目录都由宿主进程配置/注入，客户端（前端与工作流）不能覆盖。启动要求见文末「独占模式与迁移」。

## 1. 健康与契约

### GET /api/health

```json
{ "ok": true, "product": "KEMO-FLOW-HEAVY", "framework": "0.1.0", "runtime": "rust", "phase": 0 }
```

### GET /api/contracts/versions

```json
{ "framework": "0.1.0",
  "contracts": {
    "manifest": "kemo.contracts/manifest/v1",
    "data": "kemo.contracts/data/v1",
    "executor": "kemo.contracts/executor/v1",
    "events": "kemo.contracts/events/v1",
    "ui_bridge": "kemo.contracts/ui-bridge/v1" } }
```

### GET /api/schemas/{name}

返回 `schemas/v1/<name>.schema.json` 原文；`name` 只允许字母、数字、`_`、`-`（`manifest` / `data` / `executor` / `events` / `ui`）。

## 2. 扩展

### GET /api/extensions

```json
{ "extensions": {
    "framework_version": "0.1.0",
    "packages":  [ { "id": "...", "version": "...", "source": "builtin", "contributions": 5 } ],
    "modules":   [ { "ref": "pkg/module", "module_type": "script", "display": {...}, "contract": {...} } ],
    "executors": [ { "ref": "pkg/node-executor", "languages": ["javascript"], "transport": "process",
                      "protocol": "kemo.contracts/executor/v1", "entry": "runner.js",
                      "capabilities": { "resident": false, "streaming": true } } ],
    "agent_runtimes": [ { "ref": "pkg/echo-agent", "execution": { "executor": "pkg/node-executor", "entry": "agent/agent.js" }, "capabilities": {...} } ],
    "models":    [ { "ref": "pkg/local-echo", "provider": "local", "model": "kemo-local-echo",
                     "modalities": { "input": ["text"], "output": ["text"] }, "context_window": 8192,
                     "capabilities": { "structured_output": "unknown", "tool_calling": "unsupported" } } ],
    "api_adapters": [ { "ref": "pkg/openai-compatible", "protocol": "openai-chat-completions",
                        "execution": { "executor": "pkg/model-executor", "entry": "adapters/openai-compatible.js" } } ],
    "warnings":  [],
    "errors":    [] } }
```

### POST /api/extensions/reload

重新扫描扩展根并原子替换注册中心，响应 `{ "reloaded": true, "governor": { "limited_modules": N }, "extensions": { ... } }`；`governor` 回显按新清单重建的模块级并发治理器规模。
已创建的运行仍使用各自解析时的注册快照，不会因 reload 改变。

### GET /api/models

模型目录与 API 适配器（核心只聚合与透出元数据，协议翻译完全在注册包内）。开发模式与独占模式响应不同：

**独占模式（`KEMO_GATEWAY_ONLY=true`）**——模型目录实时来自 Kemo Gateway：

```json
{
  "protocol": "kemo-gateway-v2",
  "protocol_version": "2.0",
  "source": "kemo-gateway",
  "count": 1,
  "models": [ { "id": "command-code-deepseek-deepseek-v4.1-flash", "provider_id": "gateway", "task": "llm" } ],
  "api_adapters": [ { "ref": "kemo.builtin.kemo-gateway/kemo-gateway", "package": "kemo.builtin.kemo-gateway",
                      "version": "0.2.0", "protocol": "kemo-gateway-v2",
                      "execution": { "executor": "kemo.builtin.kemo-gateway/gateway-executor", "entry": "adapters/kemo-gateway.js" } } ],
  "gateway": {
    "mode": "enforced", "source": "kemo.builtin.kemo-gateway", "protocol": "kemo-gateway-v2", "protocol_version": "2.0",
    "package": "kemo.builtin.kemo-gateway@0.2.0", "official_package_verified": true,
    "canonical_origin": "http://127.0.0.1:8531",
    "catalog": { "reachable": true, "protocol": "kemo-gateway-v2", "protocol_version": "2.0",
                 "source": "kemo.builtin.kemo-gateway", "count": 1, "fetched_at_ms": 1797166576141,
                 "expires_in_secs": 8, "cache_hit": true, "models": [ { "id": "...", "provider_id": "gateway", "task": "llm" } ] },
    "catalog_metrics": { "requests": 1, "cache_hits": 1, "failures": 0, "last_latency_ms": 38 },
    "policy": { "mode": "enforced", "canonical_origin": "http://127.0.0.1:8531",
                "protocol": "kemo-gateway-v2", "protocol_version": "2.0",
                "package": "kemo.builtin.kemo-gateway@0.2.0", "official_package_verified": true }
  }
}
```

目录缓存默认 30s（`KEMO_GATEWAY_CATALOG_TTL_SECONDS`），单飞刷新；网关不可达/鉴权失败返回 503 `gateway_catalog_unavailable` / 502 `gateway_catalog_auth_error`，目录为空返回 503 `gateway_catalog_empty`。前端模型选择器使用 `models[].id`（仅 `task=llm`）。

**开发模式（默认）**——聚合注册包声明的静态模型与适配器：

```json
{ "source": "registry", "mode": "dev", "reason": "KEMO_GATEWAY_ONLY=false",
  "models": [ { "id": "kemo.builtin.local-model/local-echo", "ref": "kemo.builtin.local-model/local-echo",
                "package": "kemo.builtin.local-model", "provider": "local", "model": "kemo-local-echo",
                "modalities": { "input": ["text"], "output": ["text"] }, "context_window": 8192,
                "capabilities": { "structured_output": "unknown", "tool_calling": "unsupported" } } ],
  "api_adapters": [ { "ref": "kemo.builtin.local-model/openai-compatible", "protocol": "openai-chat-completions",
                      "execution": { "executor": "kemo.builtin.local-model/model-executor", "entry": "adapters/openai-compatible.js" },
                      "config_schema": { "type": "object" } } ] }
```

### POST /api/models/probe

探活当前适配器使用的模型端点。开发模式请求体：`{ "adapter"?: "pkg/adapter", "base_url": "...", "model"?: "...", "api_key"?: "...", "provider_config"?: {...}, "timeout_seconds"?: 10 }`；`adapter` 缺省时使用注册中心里第一个可用适配器（多适配器时建议显式指定）。

独占模式：`adapter` 不可指定（只能官方适配器，否则 403 `gateway_policy_violation`）；`base_url` 只允许与宿主 origin 相同（不同 origin 返回 403 `gateway_origin_override_forbidden`）；`api_key` 禁止携带（403 `gateway_key_in_probe_forbidden`）；`provider_config` 中的敏感键同样拒绝。宿主把官方适配器、网关地址与密钥注入到一次性执行器进程。

适配器以独立执行器进程运行（不常驻），输入配置 `{ action: "probe", base_url, model, api_key, provider_config, timeout_seconds }`，约定输出端口 `result`：`{ reachable, protocol, protocol_version, source, base_url, models: [...], count, latency_ms, error? }`。核心把该对象原样放进响应 `result`，并附 `{ ok, adapter, latency_ms, logs }`；端点不可达不算接口错误（`ok: true` 且 `result.reachable: false`），适配器无法启动或输出不合法时返回 422 `probe_failed`。

```bash
# 开发模式
curl -s -X POST http://127.0.0.1:8790/api/models/probe \
  -H 'content-type: application/json' \
  -d '{"base_url":"http://127.0.0.1:11434/v1","model":"kemo-local-echo"}'
# 独占模式（不带地址/密钥）
curl -s -X POST http://127.0.0.1:8791/api/models/probe -H 'content-type: application/json' -d '{}'
```

### GET /api/packages/{package_id}/ui/{path}

获取扩展包 `ui/` 目录下的静态资源（供 UI Bridge 的 `component` 挂载加载 iframe）。
只允许读取包根 `ui/` 目录内的文件：路径禁止 `..`、绝对路径与盘符；越界或不存在返回 404；
单文件超过 8 MiB 返回 400。响应带 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。

```bash
curl -s http://127.0.0.1:8790/api/packages/kemo.builtin.text-tools/ui/constant-editor.html
```

### 扩展市场（Phase 2/3）

市场目录是一个 JSON 文件（默认 `<repo>/market/catalog.json`，环境变量 `KEMO_MARKET_CATALOG` 可覆盖）。

#### GET /api/market

列出市场条目并标注安装状态与信任来源：

```json
{ "catalog_path": "E:\\...\\market\\catalog.json",
  "entries": [ { "id": "hello-kemo", "package_id": "kemo.demo.hello-kemo", "version": "0.1.0",
                 "display": { "name": "Hello KEMO" }, "description": "...", "publisher": "KEMO",
                 "permissions": ["process.spawn"], "tags": ["demo"], "verified": false,
                 "installed": false, "installed_version": null, "source": null, "trust": null } ] }
```

`GET /api/market` 只读市场目录与当前注册快照，不修改任何状态；市场目录缺失返回 404。

#### POST /api/market/plan

请求 `{"entry_id":"hello-kemo"}`。响应 `install` 列出拟安装的条目、包 ID、版本和权限，`satisfied` 列出已满足引用，`optional` 列出不安装的可选依赖。此接口不写安装目录。批量安装时将用户确认过的完整 `install` 数组原样传为下方接口的 `confirmation`，计划变化或缺失确认返回 409。

#### POST /api/market/install

```json
{ "entry_id": "hello-kemo" }
```

安装时重新规划，对照确认内容，复制到发现目录外暂存。整组包提交后重新加载并验证来源、清单、依赖和宿主策略，成功才发布注册表与并发治理器。失败逆序恢复到暂存区；422 表示契约、依赖或策略不满足，409 表示冲突。响应保留 `installed`、`package_id`、`version`、`governor`、`extensions`，另含 `plan`。只有单包安装允许省略确认。

#### POST /api/market/uninstall

```json
{ "package_id": "kemo.demo.hello-kemo" }
```

只允许卸载 `<data-dir>/extensions/` 下的用户安装包（canonicalize 后校验父目录）；内置/开发包返回 404，越界目标返回 400。有强依赖或运行中任务时返回 409。成功将包移至发现根之外，响应中的 `recovery_path` 为可恢复位置。成功响应 `{ "uninstalled": true, "package_id": "...", "removed_path": "...", "governor": {...}, "extensions": {...} }`。

CLI 等价命令：`kemo market list|install <entry_id>|uninstall <package_id> --repo-root . --data-dir <dir>`。

## 3. 工作流

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/workflows` | `{ "workflows": [ {id,name,description,revision,node_count,edge_count,updated_at} ] }` |
| POST | `/api/workflows` | body `{ name?, description? }` → `{ "workflow": WorkflowDocument }` |
| GET | `/api/workflows/{id}` | `{ "workflow": WorkflowDocument }` |
| PUT | `/api/workflows/{id}` | body 为完整 `WorkflowDocument`；`id` 以路径为准，`created_at` 继承旧值 → `{ "workflow": {...}, "revision": N }` |
| DELETE | `/api/workflows/{id}` | `{ "deleted": true }` |
| POST | `/api/workflows/{id}/validate` | 不落库的静态校验 |

`WorkflowDocument`：

```jsonc
{
  "schema_version": 1,
  "id": "wf-...", "name": "...", "description": "...", "revision": 9,
  "created_at": "...", "updated_at": "...",
  "nodes": [{
    "id": "n1", "type": "module", "label": "转大写", "position": { "x": 120, "y": 80 },
    "config": { "value": "hello" },
    "module": "kemo.builtin.text-tools/upper"
  }],
  "edges": [{
    "id": "e1", "source_node": "n1", "source_port": "out",
    "target_node": "n2", "target_port": "text_in",
    "kind": "data", "label": null
  }],
  "shared_config": {
    "kemo.builtin.text-tools/prompt_template": { "user": "共享提示：{{text}}" }
  },
  "metadata": { }
}
```

- `edges[].kind`：`data` | `control` | `config`；`control` 边可带 `loop: { max_iterations }` 与分支键 `label`。
- `shared_config`：工作流级共享配置，键为配置模块 `QualifiedRef`、值为 JSON object；与注册默认、配置节点局部覆写一起构成三层解析（详见 `docs/KEMO-CONTRACTS.md`）。缺省为 `{}`，保存时按需序列化。

校验响应：

```json
{ "valid": true, "problems": [], "warnings": [], "node_count": 3, "edge_count": 2 }
```

校验失败返回 HTTP 200 + `valid:false`，`problems` 为逐条中文原因（未知模块、端口类型不匹配、必填端口未连线等）。配置总线校验失败同样在此返回，例如 `"节点 compose 的必填 config input api 没有绑定配置模块"`、`"配置边 c1 的源端口 config 类型必须是 object（配置负载）"`；配置作用域校验失败例如 `"shared_config[kemo.builtin.text-tools/prompt_template] 必须是 JSON object"`。`warnings` 同样来自解析结果，例如 `"shared_config 键 ... 未匹配到工作流中的配置模块，已忽略"`。

## 4. 运行

### POST /api/workflows/{id}/runs

创建后立即异步执行；响应：

```json
{ "run_id": "run_...", "workflow_id": "wf-...",
  "events_url": "/api/runs/run_.../events", "status": "created" }
```

执行前会重新做一次 `resolve()`；未通过时返回 HTTP 400 `graph_invalid`，`details.problems` 为问题列表。

### POST /api/workflows/{id}/invoke（程序化调用，Phase 3）

面向 CLI、脚本与外部系统集成的**同步调用**：创建运行并等待其结束、挂起或超时后一次性返回结果，
无需自行轮询事件流。

请求体（可选）：

```json
{ "timeout_ms": 120000 }
```

- `timeout_ms`：等待上限，默认 `120000`，范围 `50`–`600000`；超时后返回当前状态并让运行继续。
- 工作流不存在 → 404；工作流无法通过 `resolve()` → 422 `graph_invalid`。

响应：

```json
{
  "run_id": "run_...",
  "workflow_id": "wf-...",
  "workflow_revision": 2,
  "state": "succeeded",
  "timed_out": false,
  "waiting_interaction": false,
  "interaction": null,
  "duration_ms": 356,
  "error": null,
  "events_url": "/api/runs/run_.../events",
  "nodes": [
    { "node_id": "upper", "state": "succeeded", "attempt": 1,
      "outputs": { "text": [ { "data_type": "string", "dimension": "single", "value": "KEMO INVOKE" } ] },
      "error": null, "started_at": "...", "finished_at": "..." }
  ]
}
```

- 运行进入终态（`succeeded`/`failed`/`cancelled`/`interrupted`）时直接返回。
- 人工交互工作流挂起时**提前返回**：`state=waiting_interaction`、`waiting_interaction=true`，
  `interaction` 携带最近一次 `node.interaction_requested`（`interaction_id`/`schema`/`node_id`），
  调用方可提交 `POST /api/runs/{id}/interactions/{interaction_id}` 后继续轮询 `events_url` 或 `GET /api/runs/{id}`；
  如需在决策后同步等待，可再次调用（使用新的运行）或自行轮询。
- 超时返回 `timed_out=true`，运行可能仍在进行（`created`/`running`），后续用 `GET /api/runs/{id}` 查看。

### 查询与取消

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/runs` | 最近 100 个运行：`{ "runs": [ {run_id,workflow_id,state,created_at,updated_at,error} ] }` |
| GET | `/api/runs/{id}` | `{ run_id, workflow_id, workflow_revision, state, created_at, updated_at, error, snapshot }` |
| GET | `/api/runs/{id}/nodes` | `{ "nodes": [ {node_id,execution_id,attempt,state,error,started_at,finished_at} ] }` |
| GET | `/api/runs/{id}/events?since_seq=N&limit=M` | 事件重放 |
| POST | `/api/runs/{id}/cancel` | 请求取消，`{ "cancelling": true }`；运行不在活动状态时 409 `run_not_active` |
| POST | `/api/runs/{id}/resume` | 从终态 run 的快照恢复为新 run，见下节；运行中返回 409 `run_not_finished`，无快照 422 `snapshot_missing` |
| POST | `/api/runs/{id}/interactions/{interaction_id}` | 提交人工交互决策，body `{ "decision": { ... } }`，见下节 |

事件响应：

```json
{ "run_id": "run_...", "events": [ /* Envelope */ ], "last_seq": 22, "has_more": false }
```

`since_seq` 默认 0，`limit` 默认 500（1–2000）。轮询建议保留 `last_seq` 增量拉取；终态事件为 `run.finished`（payload 含 `state`：`succeeded`/`failed`/`cancelled`），等待人工决策时为 `run.waiting_interaction`（决策后 `run.resumed`）。重试相关事件：`node.state_changed`（`to:"retrying"`，payload 含 `attempt`/`max_retries`/`delay_ms`/`error`）、`node.retry_scheduled`（`attempt`/`delay_ms`/`error`）、`node.cache_hit`（`cache_key`）；`node.started.attempt` 记录执行尝试序号。

### 人工交互（Phase 1）

执行器可在执行中发送 `interaction_request`（协议见 `schemas/v1/executor.schema.json`）。
宿主收到后把 run / node 置为 `waiting_interaction`，并写入两条事件：

```jsonc
{ "type": "node.interaction_requested",
  "node_id": "approve", "payload": {
    "interaction_id": "int_...",
    "schema": { "title": "是否批准该文本？", "fields": [ { "id": "approve", "label": "...", "type": "approve_reject" } ], "allow_cancel": true },
    "timeout_seconds": 120,          // 可选：执行器声明的等待上限
    "default_decision": { }          // 可选：超时默认决策
  } }

{ "type": "node.interaction_resolved", "payload": { "interaction_id": "int_...", "decision": { ... } } }
```

客户端用 `POST /api/runs/{id}/interactions/{interaction_id}` 提交决策：

```json
{ "decision": { "approved": true, "values": { "approve": true } } }
```

- 成功：`{ "accepted": true, "interaction_id": "int_..." }`；
- 未知 / 已超时：HTTP 404 `not_found`；
- 决策内容由注册包定义（`ui.schema.json#/$defs/InteractionSchema` 字段），宿主原样回填给执行器。
- 等待期间取消运行会终止执行器进程，run 进入 `cancelled`。

Studio 会从事件流自动弹出交互面板（`InteractionPanel.tsx`），按 `schema.fields` 渲染
`approve_reject` / `single_choice` / `text` / `number` / `slider`，其余类型显示降级说明。
内置 fixture `kemo.builtin.text-tools/approve` 演示完整链路（`tools/e2e/interaction-demo.mjs`）。

### 检查点与恢复（Phase 1）

每次创建 run 时都会把解析后的工作流快照持久化（`snapshot_json`），终态 run 可据此恢复：

```http
POST /api/runs/{id}/resume
```

响应：

```json
{ "run_id": "run_...", "parent_run_id": "run_...", "workflow_id": "wf_...", "trigger": "resume", "status": "created" }
```

- 仅 `succeeded` / `failed` / `cancelled` / `interrupted` 的 run 可恢复；`running` / `waiting_interaction` 返回 409 `run_not_finished`；
- 新 run 的 `run.created` 事件带 `trigger:"resume"`、`parent_run_id`、`resumed_nodes`、`skipped_nodes`；
- 已完成节点（`node_runs.state=succeeded` 且有 outputs）直接播种、不重跑；被跳过节点保持跳过；`attempt` 计数、控制门激活状态与回环迭代次数从父 run 事件重放恢复；
- 父 run 的节点记录会复制到新 run 便于历史展示；审批等运行期交互会重新发起；
- 无快照（旧数据）返回 422 `snapshot_missing`，快照无法解析返回 422 `snapshot_invalid`；
- Studio 运行历史面板对终态运行提供「恢复」按钮（`tools/e2e/checkpoint-ui.mjs`）。

### 条件路由与控制边（Phase 1）

模块契约的 `control.emits` 声明控制信号（`release` / `route` / `retry` / `abort` / `approve` /
`reject` / `skip`）。工作流中的 `kind: "control"` 边把某个控制信号连到目标节点的
`target_port: "control"`，`label` 表示匹配的分支键（如 `left` / `right`）：

```json
{ "id": "c1", "kind": "control",
  "source_node": "router", "source_port": "route",
  "target_node": "upper", "target_port": "control", "label": "left" }
```

执行语义：

- 目标节点被控制边门控：所有入边信号都激活（且无 data 上游被跳过）才会执行；
- 信号 payload 的 `route` 与边 `label` 相等（`label` 为空表示任意路由）时激活该门；
- 门控未命中的节点跳过，事件流产生：
  `node.state_changed`（`to: "skipped"`）与 `node.skipped`（`payload.reason`）；
- 路由节点发出控制信号时产生 `control.signal`：
  `{ "signal": "route", "from_node_id": "router", "route": "left" }`。

内置 fixture `kemo.builtin.text-tools/router` 演示左右分支跳过与产物差异
（`tools/e2e/routing-demo.mjs`）。

### 有界回环（Phase 1）

控制边可附加 `loop` 字段声明回环预算（1..=20，缺省 `max_iterations=3`）：

```json
{ "id": "c1", "kind": "control",
  "source_node": "gate", "source_port": "route",
  "target_node": "upper", "target_port": "control",
  "label": "retry", "loop": { "max_iterations": 2 } }
```

执行语义：

- 回环作用域 = 目标节点的 data 下游 ∩ 源节点的 data 上游（剔除源节点），必须非空，
  否则文档校验失败；
- 信号命中回环键后，运行记录 `node.state_changed`（作用域节点回到 `ready`）并发出
  `loop.iteration`：`{ edge_id, iteration, max_iterations, scope, from_node_id, to_node_id }`；
  作用域内节点重跑，`node.started` 的 `attempt` 递增；
- 超过预算时发出 `budget.exceeded`（`{ edge_id, kind: "loops", limit, used, message }`），
  运行以 `failed` 结束，错误码 `LOOP_BUDGET_EXCEEDED`；
- 路由键不匹配时行为与普通控制边一致（不触发回环）。
- Studio 画布把回环边渲染为虚线 + `回环 ≤N` 标签，运行失败原因展示在横幅与控制台。

内置 fixture `kemo.builtin.text-tools/loop_gate` 演示回环（`tools/e2e/loop-demo.mjs`）。

### 资产库（Phase 2 多模态）

- `POST /api/assets?file_name=&source=`：请求体为原始字节（`Content-Type` 即资产 MIME），单次上限 64 MiB；返回 `201 {"asset": AssetRecord}`，`asset_id = "sha256:<hex>"`；同内容重复上传幂等（刷新 MIME/文件名/source）。资产库配额默认 512 MiB（`KEMO_ASSET_QUOTA_BYTES` 覆盖），超配额返回 `413 asset_quota_exceeded`（`details` 含 `used_bytes`/`incoming_bytes`/`quota_bytes`）。
- `GET /api/assets?limit=`：按创建时间倒序返回 `{"assets": [AssetRecord]}`（limit 1–500，默认 100）。
- `GET /api/assets/{asset_id}`：返回元数据；表内缺失但 CAS 实体存在时按 0 字节合成 `source:"artifact"` 记录，否则 404。
- `DELETE /api/assets/{asset_id}`：删除未引用资产（元数据 + CAS 实体）；仍被工作流/运行快照/节点输出/事件引用时返回 `409 asset_referenced`。
- `POST /api/assets/gc?grace_seconds=&dry_run=`：回收未引用且创建时间早于宽限期的资产。`grace_seconds` 默认 86400，`dry_run=true` 只统计。响应 `{ grace_seconds, cutoff, dry_run, scanned, referenced, within_grace, kept, deleted, freed_bytes, deleted_assets }`。
- `GET /api/assets/{asset_id}/content?mime=&file_name=&download=1`：流式返回原始字节，带 `Cache-Control: public, max-age=31536000, immutable`、`Accept-Ranges: bytes` 与 `filename*=UTF-8''…`；支持 `Range: bytes=start-end` / `bytes=start-` / `bytes=-suffix`（返回 `206` + `Content-Range`，不可满足返回 `416`）；`download=1` 时 `Content-Disposition: attachment`。
- `AssetRecord`：`{ asset_id, mime_type, file_name?, size_bytes, sha256, source, created_at }`。

运行时语义：

- executor 对媒体端口返回 `StagedFile`（`staged_file` 相对 `context.output_dir`）时由 CAS 入库；也可直接返回 `AssetRef` 透传既有资产（`asset_id` 必须已在 CAS 中存在）。
- 运行结束发 `node.artifact`：`{ artifact_id, asset_id, port_id, mime_type?, size_bytes?, file_name? }`（`artifact_id`/`asset_id` 同为内容地址）；Studio 控制台据此渲染 `.artifact-preview`（图片/音视频内联，其余下载）。
- Bridge 上传：扩展面板发 `{ "type": "action", "action": "request_asset_upload", "args": { "accept?": "image/*" } }`，宿主选文件 → 上传 → 把 `{asset_id, mime_type, size_bytes, file_name}` 扁平写入节点 `config` 并回 `action_result`。
- 内置示例：`kemo.builtin.media-tools/asset_input`（`file` 端口透传资产引用）与 `file_info`（读取 `asset_id` 生成摘要），E2E 见 `tools/e2e/multimodal-demo.mjs` / `multimodal-ui.mjs`。

### 推荐客户端流程

1. `GET /api/workflows` 取已有工作流；仓库默认不播种演示数据，可在 Studio 中新建，或 `POST /api/workflows` 创建后拖入模块；
2. `GET /api/extensions` 渲染 Palette；
3. 编辑后 `PUT /api/workflows/{id}`（用返回的 `workflow` 更新本地 revision）；
4. `POST /api/workflows/{id}/runs` 启动；
5. 每 500–1000ms 拉 `/api/runs/{id}/events?since_seq=`，直到 `run.finished`；
6. 需要中止时 `POST /api/runs/{id}/cancel`。

## 5. 运行目录与静态资源

- 数据目录（`--data-dir`）下：`kemo.db`（SQLite）、`cas/`（内容寻址存储）、`workspaces/<run_id>/`（节点工作区）、`extensions/`（用户扩展）。
- 静态前端默认取 `<repo_root>/apps/studio/dist`，可用环境变量 `KEMO_STATIC_DIR` 覆盖；`index.html` 存在才托管，否则 API-only。
- CORS 全放开，便于本地 Studio 调试；生产部署应在外层网关收紧。
