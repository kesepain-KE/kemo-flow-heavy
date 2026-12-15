# KEMO 远程执行器（HTTP transport）

> 适用版本：KEMO-FLOW-HEAVY ≥ 0.1.0（Phase 3）。相关契约：`schemas/v1/executor.schema.json`、`schemas/v1/manifest.schema.json`。

远程执行器让注册包把节点执行**派发到本机以外的执行环境**（远程 API、GPU 主机、容器集群等），而核心框架不引入任何远程调度、鉴权或协议翻译逻辑：

- 注册包贡献 `executor`，声明 `transport: "http"`，`entry` 即远程端点 URL；
- 注册包贡献 `module`（`implementation.type = "executor"`）引用该执行器；
- 内核 `ExecutorManager` 检测 `transport=http` 后，把执行器协议 `execute` 消息作为 JSON `POST` 到端点，解析对方返回的执行器协议消息流；
- 节点日志、产物、错误、超时语义与本地进程执行器一致。

内置示例包：`extensions/builtin/remote-compute/`（含零依赖模拟远程服务与两个 E2E）。

## 1. 清单声明

```json
{
  "kind": "executor",
  "id": "remote-executor",
  "languages": ["http"],
  "transport": "http",
  "protocol": "kemo.contracts/executor/v1",
  "entry": "http://127.0.0.1:8099/kemo/executor/execute",
  "capabilities": { "streaming": true, "cancel": false, "interaction": false }
}
```

要点：

- `transport` 取 `process`（默认）或 `http`；`http` 时 `languages` 可写 `["http"]`。
- `entry` 支持字面量 `http://host[:port][/path]`，或 `env:VAR`：先查节点 `context.env`，再查宿主环境；未设置/为空即报 `EXECUTOR_UNAVAILABLE`。
- 仅支持 `http://`；`https://` 会被明确拒绝（Phase 3 不内置 TLS 栈）。端点最长 2048 字符。
- 认证：节点 secrets 提供 `KEMO_REMOTE_EXECUTOR_TOKEN` 时，请求带 `Authorization: Bearer <token>`（含换行符会被拒绝）。
- `capabilities.interaction`/`cancel`/`resident` 对 http 传输无效：HTTP 是一次请求/响应，不建立持续会话。

模块侧声明与本地执行器相同，只把 `implementation.executor` 指向远程执行器、`entry` 写远程服务的任务路由键：

```json
{
  "kind": "module",
  "id": "remote_transform",
  "module_type": "script",
  "contract": { "ports": { "inputs": [ ... ], "outputs": [ ... ] } },
  "implementation": {
    "type": "executor",
    "executor": "kemo.builtin.remote-compute/remote-executor",
    "entry": "tasks/transform",
    "timeout_seconds": 10
  }
}
```

> 超时取 `implementation.timeout_seconds`（未声明时用 `KEMO_EXECUTOR_TIMEOUT_SECS`，默认 300s），`limits.timeout_seconds` 不参与引擎超时。

## 2. 远程服务协议

### 请求

```
POST <entry>
Content-Type: application/json
Accept: application/json
X-Kemo-Executor-Protocol: kemo.contracts/executor/v1
Authorization: Bearer <token>        # 可选
```

请求体是执行器协议的 `execute` 消息（与 NDJSON 传输同构，额外要求 `type` 字段）：

```jsonc
{
  "type": "execute",
  "protocol": "kemo.contracts/executor/v1",
  "request_id": "req_...",
  "run_id": "run_...",
  "node_id": "remote",
  "attempt": 1,
  "binding": { "executor": "kemo.builtin.remote-compute/remote-executor",
               "entry": "tasks/transform", "timeout_seconds": 10 },
  "inputs": { "text_in": [ { "data_type": "string", "dimension": "single", "value": "hello" } ] },
  "outputs_contract": { "ports": [ /* Port[]，供服务校验输出 */ ] },
  "config": { "operation": "uppercase" },
  "config_inputs": {},
  "context": { "workspace_path": "...", "output_dir": "...", "temp_dir": "...",
               "env": {}, "run_vars": {}, "limits": {}, "deadline_epoch_ms": 0 }
}
```

### 响应

要求 HTTP/1.1、`Connection: close`（不支持 chunked），JSON 信封：

```jsonc
{
  "protocol": "kemo.contracts/executor/v1",
  "request_id": "req_...",              // 若返回必须与请求一致
  "messages": [
    { "type": "log", "level": "info", "message": "远程执行开始：entry=tasks/transform" },
    { "type": "progress", "percent": 50, "message": "..." },
    { "type": "result", "request_id": "req_...",
      "outputs": { "text": [ { "data_type": "string", "dimension": "single", "value": "HELLO" } ] },
      "metrics": { "duration_ms": 12 } }
  ]
}
```

- `messages` 按顺序处理：`log` 进事件流（同时写入节点日志）、`progress` 进事件流、`result` 结束执行、`error` 结束为失败（`code/message/retryable` 原样透传，可重试错误按模块 `limits.max_retries` 重试）。
- 响应体上限 8 MiB（`MAX_HTTP_RESPONSE_BYTES`）；超出报 `EXECUTOR_PROTOCOL_ERROR`。响应必须带 `Content-Length` 或靠连接关闭定界，`Transfer-Encoding: chunked` 会被拒绝。
- 非 2xx、空响应、非法 JSON、`protocol`/`request_id` 不匹配均按协议错误处理。

### 错误语义

| 场景 | 错误码 | 可重试 |
| --- | --- | --- |
| 连接失败 / 端点未配置 / 域名解析失败 | `EXECUTOR_UNAVAILABLE` | 是 |
| 请求超时（`implementation.timeout_seconds`，缺省 `KEMO_EXECUTOR_TIMEOUT_SECS`=300） | `EXECUTOR_TIMEOUT` | 是 |
| 响应非法 / request_id 不匹配 / 超限 / 非 2xx / chunked | `EXECUTOR_PROTOCOL_ERROR` | 否 |
| 远程返回 `error` 消息 | 对方 `code`（如 `RemoteTaskFailed`） | 对方 `retryable` |
| 运行取消 | `CANCELLED` | 否 |

## 3. 示例：内置 `remote-compute` 注册包

```
extensions/builtin/remote-compute/
├─ kemo.manifest.json
├─ server/mock-remote-executor.mjs    # 零依赖模拟远程执行服务
└─ （模块实现完全在远程侧，本包无节点代码）
```

启动模拟远程服务（默认 `127.0.0.1:8099`，`KEMO_REMOTE_EXECUTOR_PORT` 可改）：

```bash
node extensions/builtin/remote-compute/server/mock-remote-executor.mjs
```

它实现 `POST /kemo/executor/execute`，按 `binding.entry` 路由到 `tasks/transform`（uppercase/reverse/length）、`tasks/fail`、`tasks/slow`，并对每次调用返回 `log` + `result` 消息。

E2E（宿主 `kemo serve` 已启动）：

```bash
node tools/e2e/remote-compute-demo.mjs   # API 级：注册包、校验、执行、日志、错误、超时、服务不可用
node tools/e2e/remote-compute-ui.mjs     # Studio 级：面板/检查器声明式 UI、运行与远程产物
```

## 4. 已知限制（Phase 3）

- 仅明文 `http://`；需要 TLS/网关时由注册包侧前置代理承担。
- 一次性请求/响应：不支持执行中双向交互、服务端主动推送取消、常驻会话复用；取消在请求进行中表现为客户端放弃等待（内核按 `CANCELLED` 收尾）。
- 不自动重试网络错误以外的情况：重试完全由模块 `limits.max_retries` 与错误 `retryable` 决定。
