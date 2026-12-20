# KEMO HTTP API（Phase 0–3）

Base URL：`http://127.0.0.1:8790`（`kemo serve --host --port` 可改）。除文件传输和静态资源等接口外，请求/响应使用 `application/json`。
Studio 静态资源与 API 同端口托管；未构建前端时只提供 API。

统一错误信封：

```json
{ "error": { "code": "not_found", "message": "未找到工作流：wf-xxx", "details": { } } }
```

常见 `code`：`bad_request`、`not_found`、`conflict`、`internal_error`；校验类错误另见 `graph_invalid` / `run_not_active`；独占模式（KEMO Gateway only）另有 `gateway_policy_violation`、`gateway_key_in_node_forbidden`、`gateway_key_in_probe_forbidden`、`gateway_origin_override_forbidden`、`gateway_model_unavailable`、`gateway_catalog_unavailable`、`gateway_catalog_empty`、`gateway_catalog_protocol_error`、`gateway_catalog_auth_error`、`gateway_not_configured`、`gateway_protocol_mismatch`、`gateway_package_not_official`。

> 独占模式：宿主以 `KEMO_GATEWAY_ONLY=true` 启动时，只接受官方 `kemo.builtin.kemo-gateway` 注册包声明的 `kemo-gateway-v2` 适配器与 Kemo Protocol 2.0；网关地址、密钥、模型目录都由宿主进程配置/注入，客户端（前端与工作流）不能覆盖。启动要求见[统一配置](KEMO-CONFIGURATION.md)。

## 工作台认证

静态登录界面和健康检查可在登录前加载。除 `/api/health` 和下表中的认证端点外，业务 API 一律经过会话校验，包括扩展 UI、资产下载和 Windows 本地保存接口。配置见[工作台访问认证](KEMO-CONFIGURATION.md#工作台访问认证)。

| 方法 | 路径 | JSON 请求体 |
|---|---|---|
| GET | `/api/auth/status` | 无。读取所需步骤，不创建会话 |
| POST | `/api/auth/token` | `{"token":"…"}` |
| POST | `/api/auth/login` | `{"username":"…","password":"…"}` |
| POST | `/api/auth/logout` | 空或 `{}`；撤销当前会话或第一步票据 |

成功响应：`{stage,token_enabled,user_enabled,username,expires_ms}`。客户端按服务端 `stage` 展示 `token`、`user` 或 `ready`。未完成认证时不返回用户名；`expires_ms` 表示剩余毫秒数，无票据时为 null。启用双认证时第一步仅获得 5 分钟的临时票据；第二步成功时消费原票据并轮换 ID。仅使用服务端内存中的随机会话，不接受 URL 令牌。HTTP 客户端需维护 Cookie，浏览器使用同源请求即可。Cookie 为 HttpOnly、SameSite=Strict、Path=/api，可设置 Secure。

- 401 `authentication_required`：业务接口需要完成验证；401 `invalid_credentials`：当前步骤验证失败。409 `auth_stage`：阶段不符，重新读取状态。403 `origin_forbidden`：来源不符。
- 同一连接来源 IP 在同一阶段的 5 分钟窗口内累计失败 5 次后，窗口内后续尝试返回 429 `auth_limited`；成功会清除此阶段的失败计数。不从客户端声明的转发头推断 IP。代理下多个客户端可能共享限额。
- 退出登录与停止工作流是不同操作；宿主重启使旧票据失效。工作流仍由宿主按原有策略执行或接续。

## 1. 健康与契约

### GET /api/health

```json
{ "ok": true, "product": "KEMO-FLOW-HEAVY", "framework": "0.2.1", "runtime": "rust", "phase": 2 }
```

### GET /api/contracts/versions

```json
{ "framework": "0.2.1",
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
    "framework_version": "0.2.1",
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

目录缓存默认 30s（`KEMO_GATEWAY_CATALOG_TTL_SECS`），单飞刷新；网关不可达/鉴权失败返回 503 `gateway_catalog_unavailable` / 502 `gateway_catalog_auth_error`，目录为空返回 503 `gateway_catalog_empty`。前端模型选择器使用 `models[].id`（按 `llm / embedding / rerank` 匹配节点任务）。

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

### 本地组件包

`GET /api/extensions` 的 `packages` 中，`source: "user"` 表示本地用户包。没有远程索引、下载或发布接口。

#### POST /api/packages/plan

发送一个或多个文件夹的文件内容，每个包必须包含根清单。以下为结构示意，实际请求请用完整文件的标准 Base64：

```json
{"packages":[{"files":[{"path":"kemo.manifest.json","base64":"..."},{"path":"modules/greet.js","base64":"..."}]}]}
```

文件路径按包根相对路径填写，用 `/` 分隔，不接受宿主路径、URL、目录穿越、重复文件或特殊设备名。每次最多 16 个包、1024 个文件、32 MiB 原始内容。预览只在发现根以外临时校验，不安装、不执行。响应 `install` 数组包含 `package_id/name/version/permissions/sha256`，`satisfied` 列出已满足的依赖，`optional` 列出缺少的可选依赖。

#### POST /api/packages/install

再次提交同一份 `packages`，并将用户确认的完整 `install` 数组作为同级 `confirmation` 字段。任何包的文件路径或内容变化均需重新确认，单包也不能省略确认。整组安装、重载、校验通过才发布新快照，否则逆序回滚。422 表示契约、依赖或策略不满足，409 表示冲突或确认不匹配。响应含 `installed`、首包的 `package_id/version/root`、`plan`、`governor` 和 `extensions`。

#### POST /api/packages/uninstall

```json
{ "package_id": "kemo.demo.hello-kemo" }
```

只允许卸载 `<data-dir>/extensions/` 下的用户安装包（canonicalize 后校验父目录）；内置/开发包返回 404，越界目标返回 400。有强依赖或运行中任务时返回 409。成功将包移至发现根之外，响应中的 `recovery_path` 为可恢复位置。成功响应 `{ "uninstalled": true, "package_id": "...", "removed_path": "...", "governor": {...}, "extensions": {...} }`。

离线命令和样本见[扩展开发指南](KEMO-EXTENSION-GUIDE.md)。

## 3. 工作流

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/workflows` | `{ "workflows": [ {id,name,description,revision,node_count,edge_count,updated_at} ] }` |
| POST | `/api/workflows` | body `{ name?, description?, parent? }`（parent 为目标文件夹 ID，省略为根目录） → `{ "workflow": WorkflowDocument }` |
| GET | `/api/workflows/{id}` | `{ "workflow": WorkflowDocument }` |
| PUT | `/api/workflows/{id}` | body 为完整 `WorkflowDocument`；`id` 以路径为准，`created_at` 继承旧值 → `{ "workflow": {...}, "revision": N }` |
| DELETE | `/api/workflows/{id}` | 移入回收站，返回 `{ "deleted": true }`；未结束的运行会阻止删除 |
| POST | `/api/workflows/{id}/validate` | 不落库的静态校验 |

### 逻辑资源目录与回收站

`GET /api/resources` 返回 `{ resources: [...] }`。每项包含 `id, name, folder, parent_id, trash_root, deleted_at, created_at, updated_at, revision, node_count, edge_count`。`folder` 为布尔值，工作流的资源 ID 就是工作流 ID。`parent_id: null` 表示根目录。`trash_root` 非空时仅在回收站可见，同一批子树成员指向各自被删除的根；回收站顶层项满足 `trash_root === id`。普通工作流列表、打开、更新和新运行均排除回收站项目。

`POST /api/resources` 传入以下 JSON 操作，成功返回 `{ ids: [...] }`。同一操作在一个事务中完成，冲突返回 `409 resource_conflict`。目录层级含叶节点最多 64 层。移动不会递增文档版本。

| action | 其余参数 | 行为 |
|---|---|---|
| `folder` | `name, parent` | 新建文件夹；所有目标 parent 都允许 null，表示根目录 |
| `rename` | `id, name` | 重命名，工作流内容版本递增 |
| `move` / `copy` | `ids, parent` | 去重父子选择；禁止目标为自身或子目录；副本使用新 ID |
| `trash` / `purge` | `ids, expected` | expected 为确认过的完整子树 ID 数组；成员变化则拒绝。purge 只接受回收站根项目，永久删除定义，保留历史 |
| `restore` | `ids` | 恢复到原父目录，原目录不可用时回到根目录 |
| `restore_to` | `ids, parent` | 恢复到指定位置 |
| `import` | `items, parent` | 导入下述包中的 items，生成新 ID；导入工作流执行与保存一致的网关策略检查 |

`POST /api/resources/export` 请求 `{ ids: [...] }`，返回 `{ format: "kemo.resources/v1", items: [...] }`。每项为 `{ kind: "folder", name, parent }` 或 `{ kind: "workflow", document, parent }`。**包内** parent 是前面某个文件夹的零基下标，顶层为 null；不是数据库 ID。导出只包含目录和已保存的定义，不包含资产、扩展本体和历史。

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

### GET /api/workflows/{id}/timer

读取已保存的宿主计划，返回 `{"timer":null}`（未启用）或 `{"timer":{"next_at":1797469200000,"last_run":null,"notice":null}}`。`next_at` 为 Unix 毫秒，已结束的一次性计划为 null；`last_run` 为最近定时运行 ID，`notice` 表示错过、已有活动任务或启动失败。受工作台认证保护。

计划随工作流 PUT 原子更新。`kemo.builtin.text-tools/timer` 节点默认关闭；`config.enabled=true` 后配置 `mode=daily` + `time="09:00"`（宿主时区）、`mode=interval` + `minutes=60`（1–525600 整数）或 `mode=once` + `at`（未来 RFC 3339 时刻，含时区）。同一工作流只能启用一个计划。定时创建的 `run.created.payload.trigger` 为 `timer`，`scheduled_for` 为计划时隙的 Unix 毫秒值，使用和手动运行相同的校验、快照、审批、事件与取消入口。实际触发与下一时刻登记同事务提交，超过或等于 60 秒的延迟不补发。活动运行会阻止本次定时触发，但不禁止显式手动运行。

### GET /api/workflows/{id}/artifacts

`node_id` 可选，`limit` 默认 40、范围 1–100，`offset` 默认 0。可传 `trashed=true` 单独查询资产回收站，默认只查未回收文件。返回 `{ events, has_more, trashed }`，仅包含该工作流的 `node.artifact` 事件，按运行时间与序号倒序。根据事件的 `asset_id` 使用资产内容接口下载。

### POST /api/artifacts/trash

请求 `{ trashed: true, items: [{ kind: "file", workflow_id, run_id, seq }] }` 移入回收站，`trashed: false` 恢复到原位置。整次运行使用 `{ kind: "run", workflow_id, run_id }`，包括当时尚未翻页显示的产物，不影响之后新增的文件。一次 1–1000 项，按事务验证工作流归属和产物事件，返回 `{ changed }`（实际改变的文件数）。标记绑定运行 ID 与事件序号，不删除原事件、共享资产内容或已导出的文件。

### POST /api/artifacts/save

Windows 回环监听时 `GET /api/health` 返回 `native_export: true`。本机同源页面可手动 `POST /api/artifacts/save`，请求 `{ run_id, seq, directory }`。宿主根据运行产物事件取得文件名和内容，仅接受现有本地目录和支持的文件类型；系统确认后以新建方式写入，不覆盖文件，返回 `{ saved: boolean }`。其他部署使用下载。

### 运行可靠性与接单

以下接口与运行 API 走相同认证。不要将就绪检查误当成匿名存活探针。

| 接口 | 语义 |
| --- | --- |
| GET `/api/ready` | 返回 `{ready}`。可接单 200；维护、已满或基础检查异常 503。未认证仍按登录规则处理。 |
| GET `/api/system/status` | 接单、数据库可写性、目录存在性、并发和队列、待应答、待恢复、待核对数量和最近 8 条、资产字节与上传配额。 |
| POST `/api/system/maintenance` | `{"enabled":true}` 暂停接收新运行和扫描定时任务，false 恢复。已接单任务继续，可取消和应答。仅本次进程生效。 |
| GET `/api/runs/{id}/operations` | 返回该次运行最近 500 条外部操作，含 operation_id、execution_id、输入摘要、状态、执行器回执摘要。回执不是计费凭据。 |

`runs` 与 `invoke` 可发送同一个 `Idempotency-Key`（单个 1–128 字符可见 ASCII、不含空格）。键在整个数据库唯一。同键同工作流快照和运行参数复用原 ID；不同内容 409 `idempotency_conflict`。invoke 的等待预算不是运行参数。无键表示新运行；要主动重跑请换新键。不同请求不要复用键。键与参数以摘要登记；未设自动过期。版本校验、网关策略等仍可能先拒绝请求。

并发额度之外最多再接收 32 个排队任务；满时返回 429 `queue_full`，维护时 503 `maintenance`，不创建运行。详见[可靠性验收与回退](KEMO-RELIABILITY.md)。

### POST /api/workflows/{id}/runs

请求体可省略或传 `{}`。仅当 `GET /api/models` 返回 `gateway.supports_run_keys=true` 时，可传 `{ "revision": 3, "gateway": { "base_url": "http://127.0.0.1:8531", "api_key": "<临时密钥>" } }`。工作台连接仅注入官方网关执行器，覆盖工作流内的地址和凭据，模型仍由节点选择。`POST /api/runs/{id}/resume` 同样接受此请求体，版本对应父运行的工作流快照。探活的 `result.catalog` 列出模型 ID 与任务，`result.models` 保留旧字符串数组。

兼容旧图的按节点临时凭据优先于工作台连接：

```json
{ "revision": 3, "gateway_keys": {
  "api": { "base_url": "http://127.0.0.1:8531", "api_key": "<临时密钥>" }
} }
```

键为当前工作流的网关配置或探活节点 ID，地址必须与该节点显式保存的根地址一致。仅注入对应探活节点或经 `model` 配置连线绑定的官方执行节点，不写入工作流、快照或检查点。独占模式拒绝（403），版本不一致返回 409，地址、密钥或绑定无效返回 400。请勿记录带密钥的请求体。

创建后立即异步执行；响应：

```json
{ "run_id": "run_...", "workflow_id": "wf-...",
  "events_url": "/api/runs/run_.../events", "status": "created" }
```

执行前会重新做一次 `resolve()`；未通过时返回 HTTP 422 `graph_invalid`，`details.problems` 为问题列表。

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
| GET | `/api/runs` | 可选查询参数 `workflow_id`，先筛选再取最近 100 个运行：`{ "runs": [ {run_id,workflow_id,state,created_at,updated_at,error} ] }` |
| GET | `/api/runs/active` | 当前宿主持有的非终态任务（含排队、等待交互），按创建时间倒序，不受历史 100 条限制：`{ "runs": [ {run_id,workflow_id,workflow_revision,state,created_at,updated_at} ], "attention": [ {parent_id,workflow_id,child_id,reason} ] }`。待人工处理的中断记录在 `attention`，不计作活动运行。只读接回时按原 ID 查询状态与事件，不调用 `resume` 或创建新任务。 |
| GET | `/api/runs/{id}` | `{ run_id, workflow_id, workflow_revision, state, created_at, updated_at, error, snapshot, recovery }` |
| GET | `/api/runs/{id}/nodes` | `{ "nodes": [ {node_id,execution_id,attempt,state,error,started_at,finished_at} ] }` |
| GET | `/api/runs/{id}/events?since_seq=N&limit=M` | 事件重放 |
| POST | `/api/runs/{id}/cancel` | 请求取消，`{ "cancelling": true }`；运行不在活动状态时 409 `run_not_active` |
| POST | `/api/runs/{id}/resume` | 从终态 run 的快照恢复为新 run，见下节；运行中返回 409 `run_not_finished`，无快照 422 `snapshot_missing` |
| POST | `/api/runs/{id}/interactions/{interaction_id}` | 提交人工交互决策，body `{ "decision": { ... } }`，见下节 |

事件响应：

```json
{ "run_id": "run_...", "events": [ /* Envelope */ ], "last_seq": 22, "has_more": false }
```

`since_seq` 默认 0，`limit` 默认 500（1–2000）。轮询建议保留 `last_seq` 增量拉取；终态事件为 `run.finished`（payload 含 `state`：`succeeded`/`failed`/`cancelled`/`interrupted`），等待人工决策时为 `run.waiting_interaction`（决策后 `run.resumed`）。重试相关事件：`node.state_changed`（`to:"retrying"`，payload 含 `attempt`/`max_retries`/`delay_ms`/`error`）、`node.retry_scheduled`（`attempt`/`delay_ms`/`error`）、`node.cache_hit`（`cache_key`）；`node.started.attempt` 记录执行尝试序号。

### 人工交互（Phase 1）

执行器可在执行中发送 `interaction_request`（协议见 `schemas/v1/executor.schema.json`）。
宿主收到后把 run / node 置为 `waiting_interaction`，并写入两条事件：

```jsonc
{ "type": "node.interaction_requested",
  "node_id": "approve", "payload": {
    "interaction_id": "int_...",
    "schema": { "title": "是否批准该文本？", "fields": [ { "id": "approve", "label": "...", "type": "approve_reject" } ], "allow_cancel": true },
    "timeout_seconds": 120,          // 可选：执行器声明的等待上限
    "default_decision": { }          // 可选：展示建议值，超时不代表授权
  } }

{ "type": "node.interaction_resolved", "payload": { "interaction_id": "int_...", "decision": { ... } } }
```

客户端用 `POST /api/runs/{id}/interactions/{interaction_id}` 提交决策：

```json
{ "decision": { "approved": true, "values": { "approve": true } } }
```

- 成功：`{ "accepted": true, "interaction_id": "int_..." }`；
- 错误的运行 ID / 未知 / 已消费 / 已取消 / 已超时：HTTP 404 `not_found`；
- 决策内容由注册包定义（`ui.schema.json#/$defs/InteractionSchema` 字段），宿主原样回填给执行器，但事件只保留 approved 布尔值或 null，不记录自由文本。
- 等待期间取消运行会终止执行器进程，run 进入 `cancelled`。

Studio 会从事件流自动弹出交互面板（`InteractionPanel.tsx`），按 `schema.fields` 渲染
`approve_reject` / `single_choice` / `text` / `number` / `slider`，其余类型显示降级说明。
内置 `kemo.builtin.text-tools/approve` 默认要求明确 `approved: true` 且无矛盾的 approve 选择，否则失败、禁止下游执行。只有显式配置 `mode: "opinion"` 才仅收集意见、驳回后仍可输出文本。交互请求的 `payload.scope` 绑定本次票据、操作、尝试、轮次和对象摘要；应答事件记录 binding 和有效布尔决定。HTTP accepted 表示票据入队，不等于授权成功。应答必须在执行器接收前落库。完整链路（`tools/e2e/interaction-demo.mjs`）。

### 宿主重启与检查点恢复

宿主持有数据目录独占锁后，在 HTTP 开始服务前修复遗留状态。已收到取消请求的任务收尾为 `cancelled`；已提交终态转换的任务只补缺失的结束事件。其余未完成任务转为 `interrupted`，补写 `run.finished`（`duration_ms` 取已提交事件能确认的时长，不计算离线时间）。启动时仅对[符合条件的检查点](KEMO-SERVER.md)自动创建子运行。

- `GET /api/runs/{id}` 的 `recovery` 为 null 或 `{parent_id,workflow_id,child_id,reason}`。在父运行上查后续 ID；没有子运行时，`reason` 说明为什么需人工确认。沿 `child_id` 查找时验证工作流归属并防止循环。
- `run.created.payload.restart` 的 `version`、`eligible`、`depth` 分别表示检查点策略版本、初步资格、连续自动恢复次数。接续事件另有 `automatic` 区分自动与手动。
- 任何终态检查点只能产生一个直接子运行，重复或并发提交返回 409 `already_resumed`，应重新获取父记录。主动新建运行不受此限制。等待中的旧票据不复用。操作结果未知返回 409 `outcome_unknown`；缺少可信授权或执行身份的旧检查点可能返回 409 `legacy_checkpoint`。
- 检查点输出无法解析返回 409 `checkpoint_invalid`；文件缺失或内容摘要不符返回 409 `checkpoint_missing_file`。自动检查失败时保留父记录供核对，不为该任务生成子运行。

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
- 手动和自动都要求 `run.created.payload.checkpoint_version=2`、完整父链、连续事件、有效快照和节点提交证明。旧格式、损坏或持久化失败、回环预算耗尽、外部已完成但缺本地交付分别返回 409 `legacy_checkpoint` / `checkpoint_invalid` / `loop_budget_exceeded` / `delivery_incomplete`，不创建子运行。缺失或损坏的文件可能先返回 `checkpoint_missing_file`。
- 已完成节点通过校验后直接播种、不重跑；被跳过节点保持跳过；`attempt` 计数、控制门激活状态与回环迭代次数从父 run 事件重放恢复；
- 若要继承的成功节点输出中缺少必需的文件端口，或该端口的文件列表为空，返回 409 `checkpoint_missing_file`。请重新运行工作流以生成所需文件；
- 父 run 的节点记录会复制到新 run 便于历史展示；未决审批会重新发起，已批准但仍有未完成目标时不继承授权；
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
- `DELETE /api/assets/{asset_id}`：删除未引用资产（元数据 + CAS 实体）；仍被工作流/运行快照/节点输出/事件/节点缓存引用时返回 `409 asset_referenced`。
- `POST /api/assets/gc?grace_seconds=&dry_run=`：回收未引用且创建时间早于宽限期的资产。`grace_seconds` 默认 86400，缺省或 `dry_run=true` 只统计，显式 `dry_run=false` 才删除。响应 `{ grace_seconds, cutoff, dry_run, scanned, referenced, within_grace, kept, deleted, estimated_bytes, freed_bytes, deleted_assets, failed_assets }`。为兼容旧客户端，预览时 deleted、deleted_assets 表示候选，estimated_bytes 为预计大小，freed_bytes 为 0；执行时仅确认删除实体才计入 freed_bytes，文件删除失败保留索引并列出 ID。
- `GET /api/assets/{asset_id}/content?mime=&file_name=&download=true`：流式返回原始字节；启用网页认证时强制 `Cache-Control: no-store`，免登录本机保留 `Cache-Control: public, max-age=31536000, immutable`。响应带 `Accept-Ranges: bytes` 与 `filename*=UTF-8''…`；支持 `Range: bytes=start-end` / `bytes=start-` / `bytes=-suffix`（返回 `206` + `Content-Range`，不可满足返回 `416`）；`download=true` 时 `Content-Disposition: attachment`。
  - 下载某次交付时，可同时传入 `run_id` 和 `seq`（对应 `node.artifact` 的运行 ID 和事件序号）。宿主核对资产摘要并使用该事件的文件名与 MIME，不受同内容的其他交付影响。只传一个参数返回 400；事件不存在或与资产不匹配返回 404。不传这两个参数时仍按资产库元数据下载。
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
- 工作台使用同源 API，不开放通配 CORS。调试使用 Vite 的同源代理；反向代理须保留浏览器访问的 Host（含非默认端口）。
