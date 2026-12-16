# KEMO 系列项目互联

KEMO-FLOW-HEAVY 不是孤立的工作流编辑器：它通过**注册包**与 KEMO 家族的其他项目互通，核心框架不理解任何具体项目或协议。本文说明三种主要互联方式、协议细节与已知限制。

KEMO 家族（截至 2026-12）：

| 项目 | 角色 | 与 FLOW-HEAVY 的关系 |
| --- | --- | --- |
| kemo-agent | 本地多用户 Agent Runtime（潮汐记忆、工具、扩展） | 可经 CLI / HTTP 触发工作流；可在自己的工具体系里调用 |
| kemo-adapter-api（Kemo Gateway） | 模型网关：LLM / Embedding / Rerank / Asset / 状态 API，Kemo Protocol 2.0 | 本轮互联主线：`kemo-gateway` 注册包把网关接入为模型执行方 |
| kemo-plugin-market | Agent 能力包市场（`kemo-package.json`） | 能力分发层；与 FLOW-HEAVY 扩展包格式不同，见 §3 |
| kemo-graph | 知识图谱引擎 | 可通过 HTTP/注册包模块接入（规划中，无硬编码） |

## 1. 模型互联：Kemo Gateway

内置注册包 `extensions/builtin/kemo-gateway/`（`kemo.builtin.kemo-gateway`）在**不修改核心框架**的前提下提供：

| 贡献 | 说明 |
| --- | --- |
| `api_adapter` `kemo-gateway`（协议 `kemo-gateway-v2`） | `GET /model/models` 读取网关「当前密钥视角」的模型目录（兼容仅支持 `/v1/models` 的网关）；`POST /model/responses` 发送 KemoRequest 并解析 KemoResponse |
| `agent_runtime` `kemo-gateway-chat` | 把节点输入文本 + 系统提示词编码为 Kemo Protocol 2.0 请求，抽取 assistant 文本输出 |
| `agent_runtime` `pi` / `claude-code` / `dsh` / `codex` | 四个本地非交互 CLI，共用一次性回环桥，模型请求走 KEMO 协议 |
| `module` `gateway_agent`（智能体） | 在同一节点选择运行器、模型和思考程度，授权后由 CLI 执行原生工具，传递文本和可选文件；[安装与边界](KEMO-EXTENSION-GUIDE.md#智能体选择与本地运行器) |
| `module` `gateway_chat`（agent） | 输入文本 + `api_config` 配置 → 网关对话输出，可在 Palette 直接拖入工作流 |
| `module` `gateway_probe`（script） | 独立列出网关模型目录并测量延迟，可放进工作流做前置检查 |
| `executor` `gateway-executor` | 常驻进程执行器，承载上述模块与适配器 |

### 1.1 工作流中使用

1. 在工作台设置中连接 KEMO 网关并检测模型目录；独占模式下使用宿主配置。旧图的 `api_config` 配置连线仍兼容。
2. 简单问答选择“对话”；需要智能体直接调用工具时选择“智能体”，再选运行器、模型和思考程度。任务文本接 `text_in`。
3. 多智能体交接示例：将 Pi 的“执行结果”连到 Claude Code 的“任务输入”，在后者的任务指令中说明如何复核。若 Pi 选“指定文件”并填写 `report.md`，再将“交付文件”连到“参考文件”；若选“自动收集”，则将“交付文件组”连到“参考文件组”，即使只生成一份文档也用这组端口。只连文本传递的是智能体回复，不是文件内容。每个节点单独授权，不共享本机配置与会话。

节点自身配置可覆盖：
- `model`：覆盖 API 配置里的模型；
- `system`：系统提示词（编码进 KemoRequest 的 `system_prompt` 字段）；
- `temperature`：映射到 `generation.temperature`（0–2）。**只在节点上显式配置时才发送**：Kemo Gateway 模型的采样能力差异很大，部分模型会以 `CAPABILITY_ERROR` 拒绝采样字段，因此注册包不会把 API 配置节点的默认温度透传给网关；返回该错误时删掉节点上的 `temperature` 即可。
- `stream`：布尔，默认 `false`。打开后以 `stream:true` 调用 `POST /model/responses` 并按 `text/event-stream` 增量消费；节点输出仍是聚合后的完整文本，日志只记录增量数与首字延迟（不按 token 刷屏）。流式默认超时 120s，可用节点 `timeout_seconds`（1–600）覆盖；非流式沿用「API 配置」节点的超时。

### 1.2 探活与目录

三种方式等价：

```bash
# 平台级探活（经注册包适配器执行），宿主需在 127.0.0.1:8790 运行
curl -s -X POST http://127.0.0.1:8790/api/models/probe \
  -H 'content-type: application/json' \
  -d '{"adapter":"kemo.builtin.kemo-gateway/kemo-gateway","base_url":"http://127.0.0.1:7531","api_key":"<gateway-key>"}'

# 直接问网关
curl -s http://127.0.0.1:7531/model/models -H 'Authorization: Bearer <gateway-key>'

# 工作流里放 gateway_probe 模块（输出 result.reachable / result.models / result.latency_ms）
```

探活语义与 `local-model` 一致：**不可达**返回 `ok:true` + `reachable:false` + `error`，而不是接口 4xx/5xx；密钥错误是 HTTP 401，`reachable:true`、`error` 携带网关错误正文。

### 1.3 密钥来源

`gateway_chat` / `gateway_probe` / 适配器按以下顺序取 key：

1. 节点配置 `api_key`（`api_config` 或模块节点）；
2. 宿主环境变量 `KEMO_GATEWAY_API_KEY`（推荐，不下发到工作流文档）；
3. 节点 secrets `KEMO_GATEWAY_API_KEY` / `KEMO_MODEL_API_KEY`。

### 1.4 协议映射（Kemo Protocol 2.0）

适配器只做「协议封装」，不改变执行器契约：

- **请求头**：`X-Kemo-Protocol-Version: 2.0`、`Authorization: Bearer <key>`、`X-Request-ID`、`Idempotency-Key`（后两者必须等于正文 `request_id`）。
- **KemoRequest**：`{protocol_version:"2.0", request_id:"req_flow_…", model, stream, system_prompt, input:[{id:"msg_…", type:"message", status:"completed", role:"user", content:[{type:"text", text}]}], generation?:{temperature}}`；`stream:false` 返回单个 JSON，`stream:true` 返回 SSE 事件流。
- **KemoResponse**：`{status:"completed", output:[{type:"message", role:"assistant", content:[{type:"text", text}]}], …}`；`failed` / `incomplete` / 非 `completed` 终态会转成节点错误，`error.code` / `error.retryable` 尽量透传（节点错误码仍按执行器统一错误模型呈现）。
- **SSE（`stream:true`）**：网关按 `id: evt_…` / `event: <type>` / `data: <json>` 帧返回 `response.created` → `output_item.added` → `output_text.delta` → `output_text.done` → `response.completed`；注册包校验每帧 `sequence`/`previous_sequence`/`request_id`/`response_id`，把 delta 聚合为最终文本（终态 `response` 为准），`response.failed`/`incomplete`/`cancelled` 与 `error` 事件转为节点错误；心跳注释行忽略，未收到终态视为协议错误。
- **约束**：`request_id` 必须 `req_` 前缀（后缀字母/数字/下划线/连字符）、MessageItem id 必须 `msg_` 前缀、单条文本输入、不发送多模态 / structured_output。

### 1.5 工具调用（tool calling）

`gateway_chat` 支持 Kemo Protocol 2.0 的 function 工具调用，工具定义与执行都在注册包内（`extensions/builtin/kemo-gateway/lib/kemo-tools.js`），核心框架不感知工具语义：

- **节点配置**：
  - `tools`：逗号分隔的内置工具名，留空关闭。内置：`kemo_now`（当前时间）、`kemo_math`（四则运算，白名单解析不使用 eval）、`kemo_echo`（回显）；
  - `tool_choice`：`auto`（默认）或 `required`（强制至少调用一次工具）；
  - `max_tool_rounds`：循环上限，默认 4、范围 1–8；模型在上限内仍请求工具则节点失败，避免死循环。
- **协议映射**：请求带 `tools:[{type:"function", name, description, parameters, strict}]`，`required` 时带 `tool_choice:{mode:"required"}`；响应 `output` 中的 `tool_call`（id 以 `call_` 前缀、`call_id` 以 `callid_` 前缀）由注册包执行，再把 assistant `tool_call` 与 `tool_result`（id 以 `result_` 前缀、`call_id` 与调用配对）回填到下一轮 `input`，直到模型输出最终文本。
- **模式互斥**：启用工具时不使用 SSE 流式（工具轮次必须拿到完整 `arguments` 才能执行），节点若同时设置 `stream:true` 会记一条警告并改用非流式多轮请求。
- **失败语义**：未知工具名在请求网关前就报错并列出可用工具；模型调用未启用的工具会作为该轮 `tool_result` 的 `is_error:true` 回填给网关；工具执行异常不会让节点崩溃，而是把错误文本作为工具结果返回给模型。

示例节点配置：

```json
{
  "tools": "kemo_now,kemo_math",
  "tool_choice": "auto",
  "max_tool_rounds": 4,
  "system": "需要精确时间或计算时请调用工具。"
}
```

### 1.6 图片输入（多模态）

`gateway_chat` 支持在文本之外附带一张图片，协议映射为同一条 user message 里的 `image` content part，无需修改核心框架：

- **节点配置**：`image_url` 填 `http(s)://…` 或 `data:image/…;base64,…`。注册包把它转换成 Kemo Protocol 2.0 的 `{type:"image", source:{kind:"url"|"data_url", uri}}` 与文本 part 一起发送；
- **端点要求**：`data_url` 形式的 `source` 必须使用 `uri` 字段（网关校验「source.kind=data_url 只允许非空 uri」）；`http(s)` 图片同样走 `kind:"url"` + `uri`，由网关侧拉取；
- **模式限制**：工具调用模式下忽略 `image_url`（多轮工具循环保持纯文本）；流式模式下图片与文本一起发送，输出仍是聚合后的完整文本；
- **已验证**：`kemo-gateway-demo.mjs` 用 1×1 PNG data URL 验证 image part 形状；用真实 Kemo Gateway（`command-code-deepseek-deepseek-v4.1-flash`）手工验证图片对话返回正确颜色（「红色」/「Red」）。

示例节点配置：

```json
{
  "image_url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "system": "请先描述图片内容，再回答问题。"
}
```

### 1.7 检索模型（embedding / rerank）

`gateway_embedding` 与 `gateway_rerank` 是脚本模块，同样通过「模型配置」节点取 `base_url`/`model`/`api_key`，协议编解码全部在注册包内：

- **向量化**：输入 `text_in`（一次运行可批量多条，每项一段文本），输出 `embedding` 对象含 `model`、`model_version`、`vector_space_id`、`dimensions`、`data[{id,index,vector}]`、`usage`。请求映射为 `POST /model/embeddings`：`input_type` 可选 `document`（默认，入库）或 `query`（检索）；可选 `dimensions` 降维与 `normalize` 归一化。注册包会校验响应向量条数、维度（必须等于 `dimensions`）与有限数，避免坏数据进入下游。
- **重排**：输入 `text_in` 为查询、`documents` 为候选文档（每行一段），输出 `ranking` 对象含 `score_semantics`（`higher_is_more_relevant`）与 `results[{rank,document_id,index,relevance_score,document?}]`。请求映射为 `POST /model/rerank`：节点配置 `top_n`（默认 3，不超过候选数）与 `return_documents`（默认 true）。
- **组合用法**：`constant`（查询/文档）→ `gateway_embedding` / `gateway_rerank` → 下游模块；`vector_space_id` 可用于自建向量库时校验查询与文档是否同一向量空间。注册包不内置向量存储，检索/RAG 流程由工作流图组合。
- **已验证**：`kemo-gateway-demo.mjs` 用内嵌 mock 断言两个端点请求形状（协议头、幂等键、`input_type`、候选按行拆分、`top_n`）与输出结构；真实网关联调见 §6。

### 1.8 生产独占模式（宿主强制）

宿主以 `KEMO_GATEWAY_ONLY=true`（缺省，安全默认）启动时，本注册包是唯一允许的模型通道，规则由宿主执行而非文档约定：

- **官方包与摘要**：宿主校验 `KEMO_GATEWAY_PACKAGE_SHA256`（构建产物计算值）与包身份，只接受 `kemo.builtin.kemo-gateway`；摘要不匹配时启动失败，本地导入非官方协议包返回 422。
- **只允许官方适配器**：节点/前端配置 `base_url`、`api_key` 或非官方适配器在保存与运行期均被拒绝（`gateway_origin_override_forbidden`/`gateway_key_in_node_forbidden`/`gateway_policy_violation`）。
- **目录实时校验**：`/api/models` 实时聚合网关 `/model/models`（TTL 缓存 + 单飞），运行期要求的模型必须存在于目录（后台刷新失败沿用快照，目录不可用/为空则拒绝运行）；响应带 `gateway.mode/source/catalog_metrics/policy`。
- **宿主注入**：`KEMO_GATEWAY_BASE_URL`/`KEMO_GATEWAY_API_KEY` 只从宿主进程环境读取并注入官方执行器子进程；节点、工作流文档、运行快照、前端均不接触密钥；`/api/models/probe` 不接受 `base_url`/`api_key`，固定走官方适配器。
- **远程计算禁用**：`transport:"http"` 执行器在独占模式被拒绝；模型调用只能经官方适配器。
- **旧工作流迁移**：`kemo migrate gateway-policy --data-dir <dir> [--dry-run]` 输出逐工作流/节点问题报告；自动删除节点 `api_key`、移除指向官方 origin 的 `base_url`，非官方 `base_url`/本地模型/远程执行器标记人工处理并给文档打标记。
- **开发模式**：设置 `KEMO_GATEWAY_ONLY=false` 才允许非官方适配器/本地模型/远程计算；本地模型与远程计算文件仅存于 `tools/e2e/fixtures/extensions/`，生产宿主不扫描该目录。
- **边界**：宿主进程内策略无法证明宿主自身未被篡改；OS 级读取隔离（L3）未交付，绝对合规需签名发布 + 最小权限 + 审计。

## 2. 工作流被 KEMO 家族调用

工作流把「能力」暴露为 HTTP/CLI，任何 KEMO 项目（包括 kemo-agent 的外部工具）都可以调用：

```bash
# CLI：创建运行并流式消费 NDJSON 事件
kemo run <workflow-id>

# HTTP：异步创建运行
curl -s -X POST http://127.0.0.1:8790/api/workflows/<workflow-id>/runs -H 'content-type: application/json' -d '{}'
# 轮询 /api/runs/{id} 与 /api/runs/{id}/events?since_seq=N

# 同步调用（等待终态或挂起，适合作为 Agent 工具）
curl -s -X POST http://127.0.0.1:8790/api/workflows/<workflow-id>/invoke \
  -H 'content-type: application/json' -d '{"wait_seconds":120}'
# 挂起交互时返回 interaction；提交决策：
curl -s -X POST http://127.0.0.1:8790/api/runs/<run-id>/interactions/<interaction-id> \
  -H 'content-type: application/json' -d '{"decision":"approve"}'
```

完整端点、事件模型与错误语义见 [`KEMO-HTTP-API.md`](KEMO-HTTP-API.md)。把工作流包装成 kemo-agent 工具时，建议以 `invoke` 为入口、以工作流输出为工具返回值。

## 3. 扩展分发：两种包格式

FLOW-HEAVY 扩展是**目录形态**的注册包：`kemo.manifest.json` + 执行器/模块文件，放在 `extensions/builtin/`、`extensions/` 或用户扩展目录（`KEMO_EXTENSION_PATHS`）。加载后贡献 executor / model / api_adapter / agent_runtime / module 等能力，详见 [`KEMO-EXTENSION-GUIDE.md`](KEMO-EXTENSION-GUIDE.md)。

kemo-plugin-market 的 `kemo-package.json` 是**面向 Kemo Agent 的能力包**：一个 ZIP 内按 kind 布局 knowledge / agent / tool / skill / sense / expand / message_route / super_workflow 组件，由用户自己的 Kemo Agent 安装；其中 `super_workflow` 的语义是「组合已有组件，不增加执行器」，不能承载 FLOW-HEAVY 的自定义执行图。

| 市场组件 | FLOW-HEAVY 对应 | 说明 |
| --- | --- | --- |
| tool / skill（SKILL.md + entry.py） | 可包装为 `executor` + `module` | 用进程执行器桥接，保留权限与端口契约 |
| agent（agent.json） | 可包装为 `agent_runtime` | 由注册包实现 agent 循环，宿主只调度 |
| knowledge / sense / expand / message_route | 无直接对应 | 属于 Agent 侧上下文/路由能力，不进入工作流图 |
| super_workflow | 无直接对应 | 它是组件组合，不是新的执行器 |

**结论**：两个生态通过各自注册机制共存；跨生态分发需要一次「包装/适配」（例如把市场 tool 包转成 FLOW-HEAVY 执行器模块），当前不在核心框架内自动完成。

## 4. 协议与版本对照

| 对象 | 版本/协议 | 说明 |
| --- | --- | --- |
| FLOW-HEAVY 契约 | `schemas/v1/*`（kemo.contracts v1） | 五套 P0 契约 |
| 执行器协议 | `kemo.contracts/executor/v1` | NDJSON over stdio / HTTP transport |
| Kemo Gateway | 程序 2.2.0，线协议 Kemo Protocol 2.0 | 本注册包按 2.0 实现，不提供 1.x shim |
| kemo-plugin-market | 1.2.1（`kemo-package.json` schema_version 1） | 与 FLOW-HEAVY 扩展包不同格式 |
| kemo-agent | 2.2.0 | 通过 CLI/HTTP 调用工作流 |

## 5. 已知限制

- **文本 + 单张图片**：实现 conversation 的单轮文本调用（可选 SSE 流式）、单张图片输入（URL / data URL）与注册包内置工具的多轮调用；不支持音频/视频/文件输入、图片输出、Asset 上传（网关其余端点未封装），工具调用模式忽略图片。
- **检索只封装端点**：`gateway_embedding`/`gateway_rerank` 不内置向量库或 RAG 管线；`documents` 是单个字符串端口（按行拆分候选），不支持结构化文档数组/元数据；查询与文档必须使用同一向量模型与归一化设置（可用 `vector_space_id` 校验），跨模型向量不可混用。网关 rerank 模型对不匹配语言的提示可能返回空结果，查询/文档语言需与模型能力一致。批量 embedding 的输出仍受节点 `max_output_bytes`（4 MiB）限制。
- **对话节点的工具集内置且有限**：工具由注册包提供（`kemo_now`/`kemo_math`/`kemo_echo`），不支持在节点配置里自定义任意 JSON Schema 工具或回调工作流；扩展工具需修改注册包（仍不涉及核心框架）。
- **对话节点与智能体不同**：对话节点的内置工具走非流式多轮请求；智能体桥可转发流式文本，等待终态后把声明过的函数交给原生 CLI 执行。
- **流式只聚合到节点输出**：delta 不逐 token 进入运行事件流或 Studio 实时面板（避免事件表膨胀/刷屏），节点日志只记录增量数与首字延迟；需要逐字展示时应在后续用 UI Bridge 扩展面板消费。
- **模型发现**：独占模式下宿主实时聚合网关目录（`GET /api/models` 返回网关模型与 `catalog_metrics`），注册包不再静态声明模型；开发模式才回退到注册包声明的 `model`。`api_config` 的模型下拉来自宿主目录或注册声明，节点可用 `model` 覆盖。
- **错误映射粗粒度**：网关错误统一以节点 `INTERNAL_ERROR` + 可读文案呈现（保留 `code` 文案），没有按网关错误码做细粒度重试策略；网关的 `retryable` 暂未映射到节点重试预算。
- **密钥安全**：独占模式节点配置里的 `api_key`/`base_url` 会被宿主拒绝（保存 403）；密钥只存在于宿主环境变量与官方执行器子进程注入。开发模式仍允许 `api_key` 但会进入文档/快照，生产请勿使用。
- **HTTPS/代理**：适配器直接使用 `http(s)` 根地址；企业代理、TLS 客户端证书等由部署侧前置处理。
- **协议校验依赖网关**：本端只构造合法最小请求；网关版本不匹配、密钥 scope 不足、模型不在白名单等情况由网关返回错误，节点按错误回传。

## 6. 验证

```bash
# 自动创建隔离宿主和本地模拟网关
pnpm test:e2e --filter=kemo-gateway-demo
pnpm test:e2e --filter=gateway-exclusive-demo
```

用例内嵌严格校验协议头/认证/幂等键/请求体的 mock 网关，覆盖：注册包可见性、`/api/models/probe`（成功/不可达/错误密钥）、`api_config --config--> gateway_chat` 工作流运行、KemoRequest 四头与 `system_prompt`/`input` 形状、`gateway_probe` 独立模块、401 错误回传与失败事件；以及 SSE 流式链路（节点 `stream:true` → mock 发送 `response.created`/`output_item.added`/`output_text.delta`/`output_text.done`/`response.completed`，断言 delta 聚合为完整文本、请求带 `Accept: text/event-stream` 与 `stream:true`、日志记录增量数/首字延迟）；以及工具调用链路（mock 第一轮返回 `tool_call`，断言第二轮 `input` 里 `tool_call` 与 `tool_result` 的 `call_id` 配对、`tools`/`tool_choice` 形状、内置工具执行结果进入最终文本、循环上限与未知工具错误路径）；以及检索链路（`gateway_embedding` 向量维度/空间 ID/有限数校验，`gateway_rerank` 的 rank 连续、分数降序、文档回传，以及网关侧收到的 `input_type`/`top_n`/文档按行拆分形状）。

真实网关联调（2026-12，Kemo Gateway 2.2.0 / Kemo Protocol 2.0，31 个模型）已手工验证：
`GET /model/models` 目录 → `/api/models/probe`（reachable、模型列表、延迟）→ `api_config --config--> gateway_chat` 非流式对话运行成功并回显模型回答；
`stream:true` 的 SSE 对话同样运行成功（示例：`command-code-deepseek-deepseek-v4.1-flash`，26 个 delta、首字约 6.2s、总耗时约 7.8s，节点输出为聚合文本）；
工具调用同样运行成功：`tools:"kemo_now", tool_choice:"auto"`，模型调用内置工具 → 注册包执行 → 回填 `tool_result` → 最终中文回答（2 轮，总耗时约 7.1s）；
图片输入同样运行成功：节点 `image_url` 传 1×1 PNG data URL，模型正确回答图片主色（「红色」），证明 image content part 与文本可同消息发送；
检索模型同样运行成功：`siliconflow-embedding-Qwen-Qwen3-Embedding-8B` 返回 4096 维向量（`vector_space_id` 由网关生成）；`siliconflow-embedding-Qwen-Qwen3-Reranker-8B` 对候选重排，相关文档得分 0.9978、无关文档 0.00006，`top_n=2` 与 `return_documents` 生效，两个节点均端到端 succeeded。
注意：部分模型会以 `CAPABILITY_ERROR` 拒绝采样字段，`gateway_chat` 默认不发送 `generation.temperature`（仅节点显式配置时发送）。
