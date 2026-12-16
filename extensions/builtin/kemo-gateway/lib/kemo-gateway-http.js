'use strict'

/**
 * KEMO Gateway 注册包共用的 Kemo Protocol 2.0 HTTP 工具（无第三方依赖）。
 *
 * 协议要点（见网关 api.md）：
 * - 所有公开端点必须携带 `X-Kemo-Protocol-Version: 2.0`；
 * - 目录与能力查询使用 `Authorization: Bearer <gateway-key>`；
 * - POST /model/responses 必须让 `Idempotency-Key` 等于正文 `request_id`，
 *   且 request_id 必须使用 `req_` 前缀（后缀只允许字母/数字/下划线/连字符）。
 *
 * 与 local-model 包一致：网络错误不抛出，返回统一结构，由调用方决定
 * 是作为正常输出（探活）还是错误（对话）。
 */

const PROTOCOL_VERSION = '2.0'

const { runTool } = require('./kemo-tools')

function normalizeBaseUrl(value) {
  let url = typeof value === 'string' ? value.trim() : ''
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  return url.replace(/\/+$/, '')
}

function gatewayConnection(context, config, modelConfig = {}) {
  const host = normalizeBaseUrl(context.env?.KEMO_GATEWAY_BASE_URL)
  const secret = context.secrets?.KEMO_GATEWAY_API_KEY
  // 本次运行地址与凭据成对绑定；工作流中的旧地址和密钥均不得覆盖它们。
  const runOrigin = context.env?.KEMO_RUN_GATEWAY_ORIGIN
  if (runOrigin) return { baseUrl: runOrigin, apiKey: secret || '', enforced: false }
  const enforced = Boolean(host && secret)
  const baseUrl = enforced ? host : normalizeBaseUrl(modelConfig.base_url || config.base_url)
  if (!baseUrl) throw new Error('请先填写网关地址')
  const apiKey = secret || modelConfig.api_key || config.api_key || context.secrets?.KEMO_MODEL_API_KEY || ''
  return { baseUrl, apiKey, enforced }
}

function applyGeneration(body, config) {
  if (typeof config.temperature === 'number') body.generation = { temperature: config.temperature }
  const effort = config.reasoning_effort
  if (effort === undefined || effort === 'default') return
  if (effort === 'none') body.reasoning = { enabled: false }
  else if (['low', 'medium', 'high'].includes(effort)) body.reasoning = { enabled: true, effort, return: 'auto' }
  else throw new Error('无效的思考程度')
}

function clampTimeoutSeconds(config, fallback = 10, max = 60) {
  const raw = config && typeof config.timeout_seconds === 'number' ? config.timeout_seconds : fallback
  return Math.min(max, Math.max(1, raw))
}

function headersFor(apiKey) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-kemo-protocol-version': PROTOCOL_VERSION,
  }
  if (typeof apiKey === 'string' && apiKey.trim()) {
    headers.authorization = `Bearer ${apiKey.trim()}`
  }
  return headers
}

/** request_id 必须为 `req_` 前缀 + [A-Za-z0-9_-]+，总长度 ≤128。 */
function makeRequestId() {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`.toLowerCase()
  return `req_flow_${suffix.replace(/[^a-z0-9_]/g, '')}`
}

function httpError(payload, status, text) {
  const gatewayError = payload && payload.error
  const code = gatewayError && gatewayError.code ? gatewayError.code : `HTTP_${status}`
  const message = gatewayError && gatewayError.message ? gatewayError.message : text.slice(0, 300)
  const retryable = Boolean(gatewayError && gatewayError.retryable)
  const error = new Error(`Kemo Gateway 返回 ${code}：${message}`)
  error.code = code
  error.retryable = retryable
  error.status = status
  return error
}

async function requestJson(url, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 10000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      // 独占要求：网关请求禁止重定向（3xx 视为协议错误，避免出口被重定向劫持）。
      redirect: 'manual',
      signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
    })
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (response.status >= 300 && response.status < 400) {
      return {
        status: response.status,
        ok: false,
        json,
        text,
        latency_ms: Date.now() - startedAt,
        error: `网关返回重定向（HTTP ${response.status}），独占模式不允许跟随重定向`,
      }
    }
    return {
      status: response.status,
      ok: response.ok,
      json,
      text,
      latency_ms: Date.now() - startedAt,
    }
  } catch (error) {
    const message =
      error && error.name === 'AbortError'
        ? `请求超时（${timeoutMs}ms）`
        : error && error.message
          ? error.message
          : String(error)
    return { status: 0, ok: false, json: null, text: '', latency_ms: Date.now() - startedAt, error: message }
  } finally {
    clearTimeout(timer)
  }
}

/** GET {base}/model/models；独占协议只允许该端点，禁止回退 /v1/models。 */
async function discoverModels(config = {}) {
  const base = normalizeBaseUrl(config.base_url)
  if (!base) {
    return { reachable: false, models: [], latency_ms: 0, error: '缺少 base_url' }
  }
  const timeoutMs = clampTimeoutSeconds(config) * 1000
  const headers = headersFor(config.api_key)
  const response = await requestJson(`${base}/model/models`, { headers, timeoutMs })
  if (response.status === 0) {
    return { reachable: false, models: [], latency_ms: response.latency_ms, error: response.error }
  }
  if (response.status === 404) {
    return {
      reachable: true,
      models: [],
      latency_ms: response.latency_ms,
      error: '网关未提供 /model/models：Kemo Protocol 2.0 要求该端点（不回退 /v1/models）',
    }
  }
  if (!response.ok) {
    return {
      reachable: true,
      models: [],
      latency_ms: response.latency_ms,
      error: `HTTP ${response.status}：${response.text.slice(0, 300)}`,
    }
  }
  const payload = response.json
  const protocolVersion = payload && typeof payload.protocol_version === 'string' ? payload.protocol_version : null
  if (protocolVersion !== PROTOCOL_VERSION) {
    return {
      reachable: true,
      models: [],
      latency_ms: response.latency_ms,
      error: `网关协议版本不符：期望 ${PROTOCOL_VERSION}，实际 ${protocolVersion ?? '缺失'}`,
    }
  }
  const raw = Array.isArray(payload) ? payload : payload && Array.isArray(payload.data) ? payload.data : []
  const models = raw
    .map((item) => {
      if (typeof item === 'string') return { id: item }
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') return null
      return {
        id: item.id,
        provider_id: typeof item.provider_id === 'string' ? item.provider_id : undefined,
        provider_model: typeof item.provider_model === 'string' ? item.provider_model : undefined,
        task: typeof item.task === 'string' ? item.task : undefined,
      }
    })
    .filter((item) => item && item.id)
  return { reachable: true, models, latency_ms: response.latency_ms, protocol_version: protocolVersion }
}

function extractAssistantText(payload) {
  const texts = []
  for (const item of Array.isArray(payload && payload.output) ? payload.output : []) {
    if (!item || item.type !== 'message' || item.role !== 'assistant') continue
    for (const block of Array.isArray(item.content) ? item.content : []) {
      if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    }
  }
  return texts.join('')
}

function normalizeImageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const url = value.trim()
  if (url.startsWith('data:image/')) return url
  if (/^https?:\/\//i.test(url)) return url
  throw new Error('image_url 仅支持 http(s):// 或 data:image/ 开头的图片地址')
}

function imageContentPart(imageUrl) {
  return {
    type: 'image',
    source: imageUrl.startsWith('data:')
      ? { kind: 'data_url', uri: imageUrl }
      : { kind: 'url', uri: imageUrl },
  }
}

function buildChatRequest(config, userText, requestId, stream) {
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  const inputId = `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9_]/g, '')
  const imageUrl = normalizeImageUrl(config.image_url)
  const content = [{ type: 'text', text: userText }]
  if (imageUrl) content.push(imageContentPart(imageUrl))
  const body = {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    model,
    stream: Boolean(stream),
    system_prompt: typeof config.system_prompt === 'string' ? config.system_prompt : '',
    input: [
      {
        id: inputId,
        type: 'message',
        status: 'completed',
        role: 'user',
        content,
      },
    ],
  }
  applyGeneration(body, config)
  return body
}

function chatHeaders(apiKey, requestId, stream) {
  const headers = headersFor(apiKey)
  if (stream) headers.accept = 'text/event-stream'
  headers['x-request-id'] = requestId
  headers['idempotency-key'] = requestId
  return headers
}

function validateChatArgs(config, userText) {
  const base = normalizeBaseUrl(config.base_url)
  if (!base) throw new Error('缺少 Kemo Gateway 地址（base_url）')
  if (typeof userText !== 'string' || !userText.trim()) {
    throw new Error('缺少用户输入文本')
  }
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!model) throw new Error('缺少模型 ID（model）')
  return { base, model }
}
async function gatewayChat(config = {}, userText) {
  const { base } = validateChatArgs(config, userText)
  const requestId = makeRequestId()
  const body = buildChatRequest(config, userText, requestId, false)
  const headers = chatHeaders(config.api_key, requestId, false)

  const response = await requestJson(`${base}/model/responses`, {
    method: 'POST',
    headers,
    timeoutMs: clampTimeoutSeconds(config, 10, 600) * 1000,
    signal: config.signal,
    body,
  })
  if (response.status === 0) throw new Error(`连接 Kemo Gateway 失败：${response.error}`)
  if (!response.ok) throw httpError(response.json, response.status, response.text)

  const payload = response.json
  if (!payload || typeof payload !== 'object') {
    throw new Error('Kemo Gateway 响应不是合法 JSON 对象')
  }
  if (payload.object !== 'kemo.response') {
    throw new Error(`Kemo Gateway 响应 object 非 kemo.response：${String(payload.object)}`)
  }
  if (payload.request_id !== requestId) {
    throw new Error('Kemo Gateway 响应 request_id 与请求不一致')
  }
  if (payload.status === 'failed') {
    const failure = payload.error || {}
    const error = new Error(
      `Kemo Gateway 返回失败：${failure.code ?? 'RESPONSE_FAILED'} ${failure.message ?? ''}`.trim(),
    )
    error.code = failure.code ?? 'RESPONSE_FAILED'
    error.retryable = Boolean(failure.retryable)
    throw error
  }
  if (payload.status !== 'completed') {
    throw new Error(`Kemo Gateway 响应未完成：${String(payload.status)}`)
  }
  const text = extractAssistantText(payload)
  if (!text) throw new Error('Kemo Gateway 响应没有 assistant 文本输出')
  return {
    text,
    request_id: requestId,
    response_id: payload.id,
    model: payload.model,
    usage: payload.usage,
    latency_ms: typeof payload.latency_ms === 'number' ? payload.latency_ms : response.latency_ms,
  }
}

/**
 * POST {base}/model/responses（stream:true）：解析 Kemo SSE 事件流，
 * 每收到一个 output_text.delta 调用 onDelta(delta, event)，返回汇总文本。
 *
 * 帧格式：`id: evt_…` / `event: <type>` / `data: <json>` + 空行；
 * 心跳是注释行 `: kemo-heartbeat`。事件 sequence 必须严格递增，
 * 终态是 response.completed/incomplete/failed/cancelled 或 error。
 */
async function gatewayChatStream(config = {}, userText, onDelta) {
  const { base } = validateChatArgs(config, userText)
  const requestId = makeRequestId()
  const body = buildChatRequest(config, userText, requestId, true)
  const { terminal, text, firstDeltaAt, deltaCount, startedAt, responseId } =
    await streamResponse(config, base, body, onDelta)
  const finalText = text || extractAssistantText(terminal)
  if (!finalText) throw new Error('Kemo Gateway 流式响应没有 assistant 文本输出')
  return {
    text: finalText,
    request_id: requestId,
    response_id: terminal.id || responseId,
    model: terminal.model,
    usage: terminal.usage,
    latency_ms: Date.now() - startedAt,
    first_delta_ms: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
    delta_count: deltaCount,
  }
}

async function streamResponse(config, base, body, onDelta, allowJson = false) {
  const requestId = body.request_id
  const headers = chatHeaders(config.api_key, requestId, true)
  const timeoutMs = clampTimeoutSeconds(config, 120, 600) * 1000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  let response
  try {
    response = await fetch(`${base}/model/responses`, {
      method: 'POST',
      redirect: 'manual',
      headers,
      body: JSON.stringify(body),
      signal: config.signal ? AbortSignal.any([controller.signal, config.signal]) : controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    const message =
      error && error.name === 'AbortError'
        ? `请求超时（${timeoutMs}ms）`
        : error && error.message
          ? error.message
          : String(error)
    throw new Error(`连接 Kemo Gateway 失败：${message}`)
  }
  if (!response.ok) {
    const text = await response.text()
    clearTimeout(timer)
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    throw httpError(payload, response.status, text)
  }
  const contentType = response.headers.get('content-type') || ''
  if (allowJson && contentType.includes('application/json')) {
    try { return { terminal: await response.json() } }
    finally { clearTimeout(timer) }
  }
  if (!contentType.includes('text/event-stream')) {
    clearTimeout(timer)
    throw new Error(`Kemo Gateway 流式响应 content-type 非 text/event-stream：${contentType}`)
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let lastSequence = -1
  let text = ''
  let deltaCount = 0
  let firstDeltaAt = null
  let terminal = null
  let responseId = null
  let terminalError = null

  const handleFrame = (frame) => {
    let eventName = ''
    const dataLines = []
    for (const rawLine of frame.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue
      if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim()
      else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart())
    }
    if (dataLines.length === 0) return
    let event
    try {
      event = JSON.parse(dataLines.join('\n'))
    } catch {
      throw new Error('Kemo Gateway 流式事件不是合法 JSON')
    }
    if (!event || typeof event !== 'object') throw new Error('Kemo Gateway 流式事件不是 JSON 对象')
    const type = typeof event.type === 'string' ? event.type : eventName
    if (typeof event.sequence !== 'number') throw new Error('Kemo Gateway 流式事件缺少 sequence')
    if (event.sequence !== lastSequence + 1) {
      throw new Error(`Kemo Gateway 流式事件 sequence 不连续（期望 ${lastSequence + 1}，收到 ${event.sequence}）`)
    }
    // 网关用 exclude_none 序列化：首帧可能省略 previous_sequence，等价于 null。
    const previousSequence = event.previous_sequence === undefined ? null : event.previous_sequence
    if (previousSequence !== (lastSequence < 0 ? null : lastSequence)) {
      throw new Error('Kemo Gateway streaming event previous_sequence 不匹配')
    }
    lastSequence = event.sequence
    if (event.request_id !== requestId) throw new Error('Kemo Gateway 流式事件 request_id 与请求不一致')
    if (typeof event.response_id !== 'string') throw new Error('Kemo Gateway 流式事件缺少 response_id')
    if (responseId && responseId !== event.response_id) throw new Error('Kemo Gateway 流式事件 response_id 前后不一致')
    responseId = event.response_id

    if (type === 'output_text.delta') {
      if (typeof event.delta !== 'string') throw new Error('Kemo Gateway output_text.delta 缺少 delta')
      text += event.delta
      deltaCount += 1
      if (firstDeltaAt === null) firstDeltaAt = Date.now()
      if (typeof onDelta === 'function') onDelta(event.delta, event)
      return
    }
    if (type === 'error') {
      const failure = event.error || {}
      const error = new Error(
        `Kemo Gateway 流式错误：${failure.code ?? 'STREAM_ERROR'} ${failure.message ?? ''}`.trim(),
      )
      error.code = failure.code ?? 'STREAM_ERROR'
      error.retryable = Boolean(failure.retryable)
      terminalError = error
      return
    }
    if (type === 'response.completed') {
      terminal = event.response || null
      return
    }
    if (type === 'response.incomplete' || type === 'response.failed' || type === 'response.cancelled') {
      const failure = (event.response && event.response.error) || {}
      const error = new Error(
        `Kemo Gateway 响应未完成：${type} ${failure.code ?? ''} ${failure.message ?? ''}`.trim(),
      )
      error.code = failure.code ?? type
      error.retryable = Boolean(failure.retryable)
      terminalError = error
    }
  }

  const reader = response.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.search(/\r?\n\r?\n/)
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '')
        if (frame.trim()) handleFrame(frame)
        boundary = buffer.search(/\r?\n\r?\n/)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) handleFrame(buffer)
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error(`流式请求超时（${timeoutMs}ms）`)
    throw error
  } finally {
    clearTimeout(timer)
    try {
      reader.releaseLock()
    } catch {
      // 忽略释放失败
    }
  }

  if (terminalError) throw terminalError
  if (!terminal) throw new Error('Kemo Gateway 流式响应未收到终态 response.completed')
  if (terminal.request_id && terminal.request_id !== requestId) {
    throw new Error('Kemo Gateway 终态 request_id 与请求不一致')
  }
  return { terminal, text, firstDeltaAt, deltaCount, startedAt, responseId }
}

// 只执行一次推理。工具声明及历史来自本次 CLI 请求，调用与后续轮次由 CLI 自己管理。
async function gatewayAgentTurn(config, turn, onDelta) {
  const requestId = makeRequestId()
  const base = normalizeBaseUrl(config.base_url)
  const body = { ...turn, protocol_version: PROTOCOL_VERSION, request_id: requestId,
    model: config.model, stream: Boolean(onDelta) }
  applyGeneration(body, config)
  let payload
  if (body.stream) {
    const result = await streamResponse(config, base, body, onDelta, true)
    payload = result.terminal
  } else {
    const response = await requestJson(base + '/model/responses', {
      method: 'POST', headers: chatHeaders(config.api_key, requestId, false), body,
      timeoutMs: clampTimeoutSeconds(config, 120, 600) * 1000, signal: config.signal,
    })
    if (!response.status) throw new Error('连接 Kemo Gateway 失败：' + response.error)
    if (!response.ok) throw httpError(response.json, response.status, response.text)
    payload = response.json
  }
  assertToolResponse(payload, requestId)
  const calls = responseToolCalls(payload)
  if (payload.status === 'requires_action' && !calls.length) throw new Error('网关要求执行工具但没有返回调用')
  return { text: extractAssistantText(payload), calls, usage: payload.usage }
}

function makeItemId(prefix) {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`.toLowerCase()
  return `${prefix}${suffix.replace(/[^a-z0-9_]/g, '')}`
}

function userMessageItem(text) {
  return {
    id: makeItemId('msg_'),
    type: 'message',
    status: 'completed',
    role: 'user',
    content: [{ type: 'text', text }],
  }
}

/** 从 KemoResponse.output 提取 tool_call 项（保留原始字段用于回填多轮输入）。 */
function responseToolCalls(payload) {
  const calls = []
  for (const item of Array.isArray(payload && payload.output) ? payload.output : []) {
    if (!item || item.type !== 'tool_call') continue
    calls.push(item)
  }
  return calls
}

/** 规范化网关返回的 tool_call：校验 call_id/name 前缀，参数解析成对象。 */
function normalizeToolCall(item) {
  const rawCallId = typeof item.call_id === 'string' ? item.call_id.trim() : ''
  const name = typeof item.name === 'string' ? item.name.trim() : ''
  if (!name) throw new Error('Kemo Gateway 返回的 tool_call 缺少 name')
  let arguments_ = item.arguments
  if ((!arguments_ || typeof arguments_ !== 'object') && typeof item.arguments_raw === 'string') {
    try {
      arguments_ = JSON.parse(item.arguments_raw)
    } catch {
      arguments_ = {}
    }
  }
  if (!arguments_ || typeof arguments_ !== 'object') arguments_ = {}
  const callId = /^callid_[A-Za-z0-9_-]+$/.test(rawCallId) ? rawCallId : makeItemId('callid_')
  const itemId = typeof item.id === 'string' && /^call_[A-Za-z0-9_-]+$/.test(item.id) ? item.id : makeItemId('call_')
  return { id: itemId, call_id: callId, name, arguments: arguments_ }
}

/** 回填给网关的 assistant tool_call 项。 */
function assistantToolCallItem(call) {
  return {
    id: call.id,
    type: 'tool_call',
    status: 'completed',
    call_id: call.call_id,
    name: call.name,
    arguments: call.arguments,
  }
}

/** 回填给网关的 tool_result 项（id 必须是 result_ 前缀）。 */
function toolResultItem(call, result) {
  return {
    id: makeItemId('result_'),
    type: 'tool_result',
    status: 'completed',
    call_id: call.call_id,
    name: call.name,
    is_error: Boolean(result.is_error),
    content: [{ type: 'text', text: String(result.text) }],
  }
}

function buildToolRequest(config, userText, requestId, history, tools, toolChoice) {
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  const body = {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    model,
    stream: false,
    system_prompt: typeof config.system_prompt === 'string' ? config.system_prompt : '',
    input: [userMessageItem(userText), ...history],
    tools,
  }
  if (toolChoice === 'required') body.tool_choice = { mode: 'required' }
  applyGeneration(body, config)
  return body
}

function assertToolResponse(payload, requestId) {
  if (!payload || typeof payload !== 'object') throw new Error('Kemo Gateway 响应不是合法 JSON 对象')
  if (payload.object !== 'kemo.response') {
    throw new Error(`Kemo Gateway 响应 object 非 kemo.response：${String(payload.object)}`)
  }
  if (payload.request_id !== requestId) throw new Error('Kemo Gateway 响应 request_id 与请求不一致')
  if (payload.status === 'failed') {
    const failure = payload.error || {}
    const error = new Error(
      `Kemo Gateway 返回失败：${failure.code ?? 'RESPONSE_FAILED'} ${failure.message ?? ''}`.trim(),
    )
    error.code = failure.code ?? 'RESPONSE_FAILED'
    error.retryable = Boolean(failure.retryable)
    throw error
  }
  if (payload.status !== 'completed' && payload.status !== 'requires_action') {
    throw new Error(`Kemo Gateway 响应未完成：${String(payload.status)}`)
  }
}

/**
 * 工具调用多轮循环：请求 → 解析 tool_call → 本地执行内置工具 → 回填
 * assistant tool_call 与 tool_result 继续请求，直到模型给出最终文本。
 * 达到 maxRounds 仍只返回工具调用时按错误处理，避免无限循环。
 */
async function gatewayChatWithTools(config = {}, userText, options = {}) {
  const { base } = validateChatArgs(config, userText)
  const tools = Array.isArray(options.tools) ? options.tools : []
  if (tools.length === 0) throw new Error('工具调用需要至少一个工具定义')
  const maxRounds = Math.min(8, Math.max(1, Number(options.maxRounds) || 4))
  const timeoutMs = clampTimeoutSeconds(config, 120, 600) * 1000
  const log = typeof options.log === 'function' ? options.log : () => {}
  const history = []
  const executed = []
  let lastRequestId = null
  let lastResponseId = null
  let totalLatency = 0

  for (let round = 1; round <= maxRounds; round += 1) {
    const requestId = makeRequestId()
    lastRequestId = requestId
    const body = buildToolRequest(config, userText, requestId, history, tools, options.toolChoice)
    const headers = chatHeaders(config.api_key, requestId, false)
    const response = await requestJson(`${base}/model/responses`, {
      method: 'POST',
      headers,
      body,
      timeoutMs,
      signal: config.signal,
    })
    totalLatency += response.latency_ms || 0
    if (response.status === 0) throw new Error(`连接 Kemo Gateway 失败：${response.error}`)
    if (!response.ok) throw httpError(response.json, response.status, response.text)
    assertToolResponse(response.json, requestId)
    const payload = response.json
    lastResponseId = payload.id || lastResponseId
    const calls = responseToolCalls(payload)
    const text = extractAssistantText(payload)
    if (calls.length === 0) {
      if (!text) throw new Error('Kemo Gateway 响应没有 assistant 文本输出')
      return {
        text,
        rounds: round,
        tool_calls: executed,
        request_id: lastRequestId,
        response_id: lastResponseId,
        model: payload.model,
        usage: payload.usage,
        latency_ms: totalLatency,
      }
    }
    if (round === maxRounds) {
      throw new Error(`工具调用循环达到上限 ${maxRounds} 轮，模型仍在请求工具`)
    }
    for (const rawCall of calls) {
      const call = normalizeToolCall(rawCall)
      if (!tools.some(tool => tool.name === call.name)) throw new Error('网关请求了未授权工具')
      const result = runTool(call.name, call.arguments)
      executed.push({ round, name: call.name, is_error: result.is_error })
      log('info', `工具调用：${call.name}${result.is_error ? '（失败）' : ''}`, {
        round,
        call_id: call.call_id,
      })
      history.push(assistantToolCallItem(call))
      history.push(toolResultItem(call, result))
    }
  }
  throw new Error('工具调用循环未产生最终文本')
}

function requireRetrievalArgs(config, what) {
  const base = normalizeBaseUrl(config && config.base_url)
  if (!base) throw new Error(`缺少 Kemo Gateway 地址：请在工作台设置中连接网关`)
  const model = config && typeof config.model === 'string' ? config.model.trim() : ''
  if (!model) throw new Error(`缺少模型 ID：请在 ${what} 节点或「模型配置」节点填写 model`)
  return base
}

function retrievalHeaders(apiKey, requestId, accept = 'application/json') {
  return {
    'content-type': 'application/json',
    accept,
    'x-kemo-protocol-version': PROTOCOL_VERSION,
    'x-request-id': requestId,
    'idempotency-key': requestId,
    ...(typeof apiKey === 'string' && apiKey.trim() ? { authorization: `Bearer ${apiKey.trim()}` } : {}),
  }
}

/**
 * POST {base}/model/embeddings（向量化，Kemo Protocol 2.0）。
 *
 * texts 为文本数组，返回 { model, model_version, vector_space_id, dimensions,
 * data:[{id,index,vector}], usage, latency_ms }；严格校验 object、request_id、
 * 向量条数/维度与有限数，避免注册包内的错误数据静默进入下游节点。
 */
async function embedTexts(config = {}, options = {}) {
  const base = requireRetrievalArgs(config, 'embedding')
  const texts = Array.isArray(options.texts)
    ? options.texts.filter((item) => typeof item === 'string' && item.trim().length > 0)
    : []
  if (texts.length === 0) throw new Error('embedding 需要至少一段非空文本')
  const inputType = options.inputType === 'query' ? 'query' : 'document'
  const requestId = makeRequestId()
  const body = {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    model: config.model,
    input_type: inputType,
    inputs: texts.map((text, index) => ({ id: `emb_${index}`, text })),
  }
  if (typeof options.dimensions === 'number' && Number.isInteger(options.dimensions) && options.dimensions > 0) {
    body.dimensions = options.dimensions
  }
  if (typeof options.normalize === 'boolean') body.normalize = options.normalize
  if (options.providerOptions && typeof options.providerOptions === 'object') {
    body.provider_options = options.providerOptions
  }
  const headers = retrievalHeaders(config.api_key, requestId)
  const response = await requestJson(`${base}/model/embeddings`, {
    method: 'POST',
    headers,
    body,
    timeoutMs: clampTimeoutSeconds(config, 30, 600) * 1000,
  })
  if (response.status === 0) throw new Error(`连接 Kemo Gateway 失败：${response.error}`)
  if (!response.ok) throw httpError(response.json, response.status, response.text)
  const payload = response.json
  if (!payload || typeof payload !== 'object') throw new Error('Kemo Gateway embedding 响应不是合法 JSON 对象')
  if (payload.object !== 'kemo.embedding_list') {
    throw new Error(`Kemo Gateway embedding 响应 object 非 kemo.embedding_list：${String(payload.object)}`)
  }
  if (payload.request_id !== requestId) throw new Error('Kemo Gateway embedding 响应 request_id 与请求不一致')
  if (typeof payload.dimensions !== 'number' || payload.dimensions <= 0) {
    throw new Error('Kemo Gateway embedding 响应缺少合法 dimensions')
  }
  const data = Array.isArray(payload.data) ? payload.data : []
  if (data.length !== texts.length) {
    throw new Error(`Kemo Gateway embedding 响应向量条数不一致（期望 ${texts.length}，收到 ${data.length}）`)
  }
  const seen = new Set()
  for (const item of data) {
    if (!item || typeof item.id !== 'string' || !item.id) throw new Error('Kemo Gateway embedding 向量缺少 id')
    if (seen.has(item.id)) throw new Error(`Kemo Gateway embedding 向量 id 重复：${item.id}`)
    seen.add(item.id)
    if (!Array.isArray(item.vector) || item.vector.length !== payload.dimensions) {
      throw new Error(`Kemo Gateway embedding 向量长度与 dimensions 不一致：${item.id}`)
    }
    if (!item.vector.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error(`Kemo Gateway embedding 向量包含非有限数：${item.id}`)
    }
  }
  return {
    model: payload.model,
    model_version: payload.model_version,
    vector_space_id: payload.vector_space_id,
    dimensions: payload.dimensions,
    data,
    usage: payload.usage,
    latency_ms: response.latency_ms,
  }
}

/**
 * POST {base}/model/rerank（重排，Kemo Protocol 2.0）。
 *
 * documents 为 [{id?, text}] 或字符串数组，返回
 * { model, model_version, score_semantics, results:[{rank,document_id,index,relevance_score,document?}], usage }。
 */
async function rerankDocuments(config = {}, options = {}) {
  const base = requireRetrievalArgs(config, 'rerank')
  const query = typeof options.query === 'string' ? options.query.trim() : ''
  if (!query) throw new Error('rerank 需要非空 query')
  const rawDocuments = Array.isArray(options.documents) ? options.documents : []
  const documents = rawDocuments
    .map((item, index) => {
      if (typeof item === 'string') return { id: `doc_${index}`, text: item }
      if (item && typeof item === 'object' && typeof item.text === 'string') {
        return { id: typeof item.id === 'string' && item.id ? item.id : `doc_${index}`, text: item.text }
      }
      return null
    })
    .filter((item) => item && item.text.trim().length > 0)
  if (documents.length === 0) throw new Error('rerank 需要至少一个非空文档')
  const ids = new Set()
  for (const document of documents) {
    if (ids.has(document.id)) throw new Error(`rerank 文档 id 重复：${document.id}`)
    ids.add(document.id)
  }
  const requestId = makeRequestId()
  const body = {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    model: config.model,
    query,
    documents: documents.map((document) => ({ id: document.id, text: document.text })),
  }
  if (typeof options.topN === 'number' && Number.isInteger(options.topN) && options.topN > 0) {
    body.top_n = Math.min(options.topN, documents.length)
  }
  if (typeof options.returnDocuments === 'boolean') body.return_documents = options.returnDocuments
  const headers = retrievalHeaders(config.api_key, requestId)
  const response = await requestJson(`${base}/model/rerank`, {
    method: 'POST',
    headers,
    body,
    timeoutMs: clampTimeoutSeconds(config, 30, 600) * 1000,
  })
  if (response.status === 0) throw new Error(`连接 Kemo Gateway 失败：${response.error}`)
  if (!response.ok) throw httpError(response.json, response.status, response.text)
  const payload = response.json
  if (!payload || typeof payload !== 'object') throw new Error('Kemo Gateway rerank 响应不是合法 JSON 对象')
  if (payload.object !== 'kemo.rerank') {
    throw new Error(`Kemo Gateway rerank 响应 object 非 kemo.rerank：${String(payload.object)}`)
  }
  if (payload.request_id !== requestId) throw new Error('Kemo Gateway rerank 响应 request_id 与请求不一致')
  if (payload.score_semantics !== 'higher_is_more_relevant') {
    throw new Error(`Kemo Gateway rerank 响应 score_semantics 不支持：${String(payload.score_semantics)}`)
  }
  const results = Array.isArray(payload.results) ? payload.results : []
  if (results.length === 0) throw new Error('Kemo Gateway rerank 响应 results 为空')
  let previousRank = 0
  for (const result of results) {
    if (!result || !Number.isInteger(result.rank) || result.rank !== previousRank + 1) {
      throw new Error('Kemo Gateway rerank 响应 rank 不是从 1 开始的连续整数')
    }
    previousRank = result.rank
    if (typeof result.relevance_score !== 'number' || !Number.isFinite(result.relevance_score)) {
      throw new Error('Kemo Gateway rerank 响应 relevance_score 不是有限数')
    }
  }
  return {
    model: payload.model,
    model_version: payload.model_version,
    score_semantics: payload.score_semantics,
    results,
    usage: payload.usage,
    latency_ms: response.latency_ms,
  }
}

module.exports = {
  PROTOCOL_VERSION,
  gatewayConnection,
  normalizeBaseUrl,
  clampTimeoutSeconds,
  makeRequestId,
  discoverModels,
  gatewayChat,
  gatewayChatStream,
  gatewayChatWithTools,
  gatewayAgentTurn,
  makeItemId,
  embedTexts,
  rerankDocuments,
  requestJson,
}
