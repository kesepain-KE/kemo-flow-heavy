// KEMO-FLOW-HEAVY Phase 3 KEMO 系列互联演示（E2E）：Kemo Gateway 模型网关
//
// 验证「跨项目互联不修改核心框架」：
// 1) 注册包 kemo.builtin.kemo-gateway 贡献 API 适配器 / Agent 运行器 / 探活模块，
//    宿主只通过注册包声明的适配器探测网关目录（GET /model/models）；
// 2) 运行时 api_config(模块) --config--> gateway_chat(agent 模块) 经 Kemo Protocol 2.0
//    的 POST /model/responses 调用网关，输出 assistant 文本；
// 3) wrong-key / 未授权路径错误原样回传。
//
// 使用 Node 内置 http 启动模拟 Kemo Gateway（严格校验协议头、认证与幂等键）。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动（自带 text-tools + kemo-gateway 注册包）。
import http from 'node:http'
import process from 'node:process'

const BASE = process.env.KEMO_E2E_BASE ?? 'http://127.0.0.1:8790'
const GATEWAY_KEY = 'demo-gateway-key'
const GATEWAY_MODEL = 'kemo-gateway-demo'
const GATEWAY_EMBED_MODEL = 'kemo-gateway-embed'
const GATEWAY_RERANK_MODEL = 'kemo-gateway-rerank'

const api = async (method, path, body) => {
  const response = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  if (!response.ok) throw new Error(`${method} ${path} ${response.status}: ${text.slice(0, 500)}`)
  return json
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const moduleNode = (id, ref, label, x, y, config = {}) => ({
  id,
  type: 'module',
  label,
  position: { x, y },
  config,
  module: ref,
})

let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}

async function runAndCollect(id) {
  const started = await api('POST', `/workflows/${id}/runs`, {})
  const runId = started.run_id
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await sleep(120)
    const detail = await api('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      const nodes = (await api('GET', `/runs/${runId}/nodes`)).nodes
      const events = (await api('GET', `/runs/${runId}/events`)).events
      return { runId, detail, nodes, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

// ---------------------------------------------------------------- 模拟 Kemo Gateway
const requests = []
const streamRequests = []
const toolRequests = []
const multimodalRequests = []
const retrievalRequests = []
const iso = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')

const errorPayload = (requestId, code, message, retryable = false) =>
  JSON.stringify({
    protocol_version: '2.0',
    request_id: requestId,
    error: { type: 'gateway_error', code, message, retryable },
  })

const catalogPayload = () =>
  JSON.stringify({
    protocol_version: '2.0',
    object: 'kemo.model_list',
    count: 3,
    data: [
      {
        id: GATEWAY_MODEL,
        object: 'kemo.model',
        provider_id: 'mock',
        provider_model: 'mock-llm',
        task: 'llm',
        capabilities_available: true,
        capabilities_url: `/model/models/${GATEWAY_MODEL}/capabilities`,
      },
      {
        id: GATEWAY_EMBED_MODEL,
        object: 'kemo.model',
        provider_id: 'mock',
        provider_model: 'mock-embed',
        task: 'embedding',
        capabilities_available: true,
        capabilities_url: `/model/models/${GATEWAY_EMBED_MODEL}/capabilities`,
      },
      {
        id: GATEWAY_RERANK_MODEL,
        object: 'kemo.model',
        provider_id: 'mock',
        provider_model: 'mock-rerank',
        task: 'rerank',
        capabilities_available: true,
        capabilities_url: `/model/models/${GATEWAY_RERANK_MODEL}/capabilities`,
      },
    ],
  })

const mock = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    const raw = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : ''
    let payload = null
    try {
      payload = raw ? JSON.parse(raw) : null
    } catch {
      payload = null
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers, payload })
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')

    if (req.method === 'GET' && req.url === '/healthz') {
      res.end(JSON.stringify({ status: 'ok', protocol_version: '2.0' }))
      return
    }

    const protocolVersion = req.headers['x-kemo-protocol-version']
    if (protocolVersion !== '2.0') {
      res.statusCode = 400
      res.end(errorPayload('req_mock', 'PROTOCOL_VERSION_MISMATCH', '必须携带 X-Kemo-Protocol-Version: 2.0'))
      return
    }
    const authorization = req.headers.authorization ?? ''
    if (authorization !== `Bearer ${GATEWAY_KEY}`) {
      res.statusCode = 401
      res.end(errorPayload(payload?.request_id ?? 'req_mock', 'UNAUTHORIZED', '网关密钥无效或缺失'))
      return
    }

    if (req.method === 'GET' && req.url === '/model/models') {
      res.end(catalogPayload())
      return
    }
    if (req.method === 'GET' && /^\/model\/models\/[^/]+\/capabilities$/.test(req.url)) {
      const modelId = decodeURIComponent(req.url.split('/')[3] ?? '')
      const task = modelId === GATEWAY_EMBED_MODEL ? 'embedding' : modelId === GATEWAY_RERANK_MODEL ? 'rerank' : 'llm'
      res.end(
        JSON.stringify({
          protocol_version: '2.0',
          model: modelId,
          task,
          input_modalities: ['text'],
          output_modalities: task === 'embedding' ? ['embedding'] : task === 'rerank' ? ['ranking'] : ['text'],
          streaming: task === 'llm',
          tool_calling: false,
          structured_output: false,
        }),
      )
      return
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.end(JSON.stringify({ object: 'list', data: [{ id: GATEWAY_MODEL, object: 'model', created: 0, owned_by: 'mock' }] }))
      return
    }

    if (req.method === 'POST' && req.url === '/model/responses') {
      const requestId = typeof payload?.request_id === 'string' ? payload.request_id : 'req_mock'
      if (!payload || payload.protocol_version !== '2.0') {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'PROTOCOL_VERSION_MISMATCH', '正文 protocol_version 必须为 2.0'))
        return
      }
      if (!/^req_[A-Za-z0-9_-]+$/.test(payload.request_id ?? '') || (payload.request_id ?? '').length > 128) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'INVALID_REQUEST', 'request_id 必须使用 req_ 前缀'))
        return
      }
      if (req.headers['idempotency-key'] !== payload.request_id) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'INVALID_REQUEST', 'Idempotency-Key 必须等于 request_id'))
        return
      }
      if (payload.model !== GATEWAY_MODEL) {
        res.statusCode = 404
        res.end(errorPayload(requestId, 'MODEL_NOT_FOUND', `未知模型 ${String(payload.model)}`))
        return
      }
      const userText = (payload.input ?? [])
        .filter((item) => item && item.type === 'message' && item.role === 'user')
        .flatMap((item) => item.content ?? [])
        .filter((block) => block && block.type === 'text')
        .map((block) => block.text)
        .join('')
      if (!userText) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'INVALID_REQUEST', '缺少 user message 文本'))
        return
      }
      // 多模态：记录 user 消息里的 image content part（source.kind / data / uri）。
      const imageParts = (payload.input ?? [])
        .filter((item) => item && item.type === 'message' && item.role === 'user')
        .flatMap((item) => item.content ?? [])
        .filter((block) => block && block.type === 'image')
      multimodalRequests.push({
        request_id: requestId,
        image_sources: imageParts.map((block) => block.source),
      })
      if (userText.includes('GATEWAY_FAIL')) {
        res.statusCode = 500
        res.end(errorPayload(requestId, 'PROVIDER_ERROR', '模拟上游模型失败', true))
        return
      }
      // 工具调用：第一轮返回 tool_call；收到 tool_result 后按 call_id 校验配对并回填结果。
      const tools = Array.isArray(payload.tools) ? payload.tools : []
      if (tools.length > 0) {
        const toolNames = tools.map((tool) => tool && tool.name).filter(Boolean)
        const inputItems = Array.isArray(payload.input) ? payload.input : []
        const callItem = inputItems.find((item) => item && item.type === 'tool_call')
        const resultItem = inputItems.find((item) => item && item.type === 'tool_result')
        toolRequests.push({
          request_id: requestId,
          tools: toolNames,
          tool_choice: payload.tool_choice && payload.tool_choice.mode ? payload.tool_choice.mode : null,
          has_tool_result: Boolean(resultItem),
          call_id: (callItem && callItem.call_id) || (resultItem && resultItem.call_id) || null,
          input_types: inputItems.map((item) => (item && item.type) || null),
        })
        if (toolNames.length === 0) {
          res.statusCode = 400
          res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'tools 不能为空'))
          return
        }
        if (!resultItem) {
          const name = toolNames[0]
          const args = name === 'kemo_math' ? { expression: '6*7' } : name === 'kemo_echo' ? { text: 'hello' } : {}
          res.end(
            JSON.stringify({
              protocol_version: '2.0',
              id: `resp_${Math.random().toString(36).slice(2, 10)}`,
              request_id: requestId,
              object: 'kemo.response',
              status: 'completed',
              model: payload.model,
              output: [
                {
                  id: `msg_${Math.random().toString(36).slice(2, 10)}`,
                  type: 'message',
                  status: 'completed',
                  role: 'assistant',
                  phase: 'commentary',
                  content: [{ type: 'text', text: `准备调用工具：${name}` }],
                },
                {
                  id: 'call_mock_1',
                  type: 'tool_call',
                  status: 'completed',
                  call_id: 'callid_mock_1',
                  name,
                  arguments: args,
                },
              ],
              created_at: iso(),
              completed_at: iso(),
            }),
          )
          return
        }
        if (!callItem || callItem.call_id !== resultItem.call_id) {
          res.statusCode = 400
          res.end(errorPayload(requestId, 'TOOL_LINKAGE_ERROR', 'tool_call 与 tool_result 的 call_id 必须配对'))
          return
        }
        const resultText = (resultItem.content ?? [])
          .filter((block) => block && block.type === 'text')
          .map((block) => block.text)
          .join('')
        res.end(
          JSON.stringify({
            protocol_version: '2.0',
            id: `resp_${Math.random().toString(36).slice(2, 10)}`,
            request_id: requestId,
            object: 'kemo.response',
            status: 'completed',
            model: payload.model,
            output: [
              {
                id: `msg_${Math.random().toString(36).slice(2, 10)}`,
                type: 'message',
                status: 'completed',
                role: 'assistant',
                phase: 'final_answer',
                content: [{ type: 'text', text: `工具 ${callItem.name} 的执行结果：${resultText}` }],
              },
            ],
            created_at: iso(),
            completed_at: iso(),
          }),
        )
        return
      }
      const replyText = `Kemo Gateway 回声（${payload.model}）：${userText}`
      if (payload.stream === true) {
        if (!String(req.headers.accept ?? '').includes('text/event-stream')) {
          res.statusCode = 400
          res.end(errorPayload(requestId, 'INVALID_REQUEST', 'stream=true 时 Accept 必须为 text/event-stream'))
          return
        }
        const responseId = `resp_${Math.random().toString(36).slice(2, 10)}`
        const itemId = `msg_${Math.random().toString(36).slice(2, 10)}`
        const finishedAt = iso()
        let sequence = 0
        const writeEvent = (type, body) => {
          const event = {
            type,
            event_id: `evt_${Math.random().toString(36).slice(2, 10)}`,
            sequence,
            previous_sequence: sequence === 0 ? null : sequence - 1,
            request_id: requestId,
            response_id: responseId,
            timestamp: iso(),
            ...body,
          }
          sequence += 1
          res.write(`id: ${event.event_id}\nevent: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
        }
        res.statusCode = 200
        res.setHeader('content-type', 'text/event-stream; charset=utf-8')
        res.setHeader('cache-control', 'no-cache')
        res.write(': kemo-heartbeat\n\n')
        writeEvent('response.created', {})
        writeEvent('output_item.added', {
          item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant' },
        })
        const chunks = replyText.match(/.{1,6}/gu) ?? [replyText]
        streamRequests.push({
          request_id: requestId,
          body_stream: payload.stream,
          accept: req.headers.accept,
          delta_count: chunks.length,
        })
        for (const delta of chunks) {
          writeEvent('output_text.delta', { item_id: itemId, content_index: 0, delta })
        }
        writeEvent('output_text.done', { item_id: itemId, content_index: 0, text: replyText })
        writeEvent('response.completed', {
          response: {
            protocol_version: '2.0',
            id: responseId,
            request_id: requestId,
            object: 'kemo.response',
            status: 'completed',
            model: payload.model,
            output: [
              {
                id: itemId,
                type: 'message',
                status: 'completed',
                role: 'assistant',
                phase: 'final_answer',
                content: [{ type: 'text', text: replyText }],
              },
            ],
            system_prompt: payload.system_prompt,
            created_at: finishedAt,
            completed_at: finishedAt,
          },
        })
        res.end()
        return
      }
      const createdAt = iso()
      res.end(
        JSON.stringify({
          protocol_version: '2.0',
          id: `resp_${Math.random().toString(36).slice(2, 10)}`,
          request_id: requestId,
          object: 'kemo.response',
          status: 'completed',
          model: payload.model,
          output: [
            {
              id: `msg_${Math.random().toString(36).slice(2, 10)}`,
              type: 'message',
              status: 'completed',
              role: 'assistant',
              phase: 'final_answer',
              content: [{ type: 'text', text: `Kemo Gateway 回声（${payload.model}）：${userText}` }],
            },
          ],
          system_prompt: payload.system_prompt,
          created_at: createdAt,
          completed_at: createdAt,
        }),
      )
      return
    }

    const requireProtocolBody = (kind) => {
      const requestId = typeof payload?.request_id === 'string' ? payload.request_id : 'req_mock'
      if (!payload || payload.protocol_version !== '2.0') {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'PROTOCOL_VERSION_MISMATCH', '正文 protocol_version 必须为 2.0'))
        return null
      }
      if (!/^req_[A-Za-z0-9_-]+$/.test(payload.request_id ?? '') || (payload.request_id ?? '').length > 128) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'INVALID_REQUEST', 'request_id 必须使用 req_ 前缀'))
        return null
      }
      if (req.headers['idempotency-key'] !== payload.request_id) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'INVALID_REQUEST', `Idempotency-Key 必须等于 request_id（${kind}）`))
        return null
      }
      return requestId
    }

    if (req.method === 'POST' && req.url === '/model/embeddings') {
      const requestId = requireProtocolBody('embeddings')
      if (!requestId) return
      if (payload.model !== GATEWAY_EMBED_MODEL) {
        res.statusCode = 404
        res.end(errorPayload(requestId, 'MODEL_NOT_FOUND', `未知向量模型 ${String(payload.model)}`))
        return
      }
      if (payload.input_type !== 'document' && payload.input_type !== 'query') {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'input_type 必须为 document 或 query'))
        return
      }
      const inputs = Array.isArray(payload.inputs) ? payload.inputs : []
      if (inputs.length === 0) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'inputs 不能为空'))
        return
      }
      const ids = inputs.map((item) => (item && typeof item.id === 'string' ? item.id : ''))
      if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'inputs[].id 必须为非空且唯一字符串'))
        return
      }
      if (inputs.some((item) => !item || typeof item.text !== 'string' || !item.text.trim())) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'inputs[].text 必须为非空字符串'))
        return
      }
      const dimensions =
        Number.isInteger(payload.dimensions) && payload.dimensions > 0 ? Math.min(payload.dimensions, 64) : 4
      const normalize = payload.normalize === true
      const data = inputs.map((item, index) => {
        let seed = 7
        for (const char of item.text) seed = (Math.imul(seed, 31) + char.codePointAt(0)) >>> 0
        let vector = Array.from({ length: dimensions }, (_, position) => {
          const value = (((Math.imul(seed + position + 1, 1103515245) + 12345) >>> 0) % 2000) / 1000 - 1
          return Number(value.toFixed(6))
        })
        if (normalize) {
          const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1
          vector = vector.map((value) => Number((value / length).toFixed(6)))
        }
        return { id: item.id, index, vector }
      })
      retrievalRequests.push({
        endpoint: 'embeddings',
        request_id: requestId,
        idempotency_key: req.headers['idempotency-key'],
        protocol_version: req.headers['x-kemo-protocol-version'],
        model: payload.model,
        input_type: payload.input_type,
        ids,
        texts: inputs.map((item) => item.text),
        dimensions,
        normalize,
      })
      res.end(
        JSON.stringify({
          protocol_version: '2.0',
          object: 'kemo.embedding_list',
          request_id: requestId,
          model: payload.model,
          model_version: 'mock-embed-1',
          vector_space_id: `${payload.model}@mock-embed-1:${dimensions}:${normalize ? 'normalized' : 'raw'}`,
          dimensions,
          data,
          usage: { input_tokens: inputs.reduce((sum, item) => sum + item.text.length, 0) },
        }),
      )
      return
    }

    if (req.method === 'POST' && req.url === '/model/rerank') {
      const requestId = requireProtocolBody('rerank')
      if (!requestId) return
      if (payload.model !== GATEWAY_RERANK_MODEL) {
        res.statusCode = 404
        res.end(errorPayload(requestId, 'MODEL_NOT_FOUND', `未知重排模型 ${String(payload.model)}`))
        return
      }
      if (typeof payload.query !== 'string' || !payload.query.trim()) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'query 不能为空'))
        return
      }
      const documents = Array.isArray(payload.documents) ? payload.documents : []
      if (documents.length === 0 || documents.some((item) => !item || typeof item.text !== 'string' || !item.text.trim())) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'documents 必须为非空数组且每项 text 非空'))
        return
      }
      const docIds = documents.map((item) => (item && typeof item.id === 'string' ? item.id : ''))
      if (docIds.some((id) => !id) || new Set(docIds).size !== docIds.length) {
        res.statusCode = 400
        res.end(errorPayload(requestId, 'VALIDATION_ERROR', 'documents[].id 必须唯一'))
        return
      }
      const topN =
        Number.isInteger(payload.top_n) && payload.top_n > 0 ? Math.min(payload.top_n, documents.length) : documents.length
      const queryTokens = payload.query.toLowerCase().split(/\s+/).filter(Boolean)
      const scored = documents
        .map((item, index) => {
          const text = item.text.toLowerCase()
          const hits = queryTokens.filter((token) => text.includes(token)).length
          return { id: item.id, index, text: item.text, score: hits * 2 + Math.min(10, text.length) / 100 }
        })
        .sort((left, right) => right.score - left.score)
        .slice(0, topN)
      retrievalRequests.push({
        endpoint: 'rerank',
        request_id: requestId,
        idempotency_key: req.headers['idempotency-key'],
        protocol_version: req.headers['x-kemo-protocol-version'],
        model: payload.model,
        query: payload.query,
        documents: documents.map((item) => ({ id: item.id, text: item.text })),
        top_n: payload.top_n ?? null,
        return_documents: payload.return_documents ?? null,
      })
      res.end(
        JSON.stringify({
          protocol_version: '2.0',
          object: 'kemo.rerank',
          request_id: requestId,
          model: payload.model,
          model_version: 'mock-rerank-1',
          score_semantics: 'higher_is_more_relevant',
          results: scored.map((item, position) => ({
            rank: position + 1,
            document_id: item.id,
            index: item.index,
            relevance_score: Number(item.score.toFixed(3)),
            ...(payload.return_documents === true ? { document: { id: item.id, text: item.text } } : {}),
          })),
          usage: { query_tokens: queryTokens.length },
        }),
      )
      return
    }

    res.statusCode = 404
    res.end(JSON.stringify({ protocol_version: '2.0', error: { type: 'not_found', code: 'NOT_FOUND', message: req.url } }))
  })
})
const gatewayPort = await new Promise((resolve, reject) => {
  mock.once('error', reject)
  mock.listen(0, '127.0.0.1', () => resolve(mock.address().port))
})
const gatewayBase = `http://127.0.0.1:${gatewayPort}`
console.log(`mock Kemo Gateway: ${gatewayBase}`)

const closedBase = `http://127.0.0.1:49872`

let exitCode = 0
try {
  // ------------------------------------------------------------ 注册包可见性
  const extensions = (await api('GET', '/extensions')).extensions
  check(
    '注册包提供 Kemo Gateway 适配器',
    (extensions.api_adapters ?? []).some((adapter) => adapter.ref === 'kemo.builtin.kemo-gateway/kemo-gateway'),
    `${(extensions.api_adapters ?? []).length} 个适配器`,
  )
  for (const ref of ['gateway_chat', 'gateway_probe', 'gateway_embedding', 'gateway_rerank']) {
    check(
      `注册包提供模块 ${ref}`,
      (extensions.modules ?? []).some((module) => module.ref === `kemo.builtin.kemo-gateway/${ref}`),
    )
  }
  check(
    '注册包提供 Agent 运行器 kemo-gateway-chat',
    (extensions.agent_runtimes ?? []).some((runtime) => runtime.ref === 'kemo.builtin.kemo-gateway/kemo-gateway-chat'),
  )

  // ------------------------------------------------------------ 平台探活接口（经注册包适配器）
  const probeOk = await api('POST', '/models/probe', {
    adapter: 'kemo.builtin.kemo-gateway/kemo-gateway',
    base_url: gatewayBase,
    api_key: GATEWAY_KEY,
    timeout_seconds: 5,
  })
  check('探活成功返回 ok=true', probeOk.ok === true, JSON.stringify(probeOk.error ?? ''))
  check('探活结果 reachable=true', probeOk.result?.reachable === true, JSON.stringify(probeOk.result ?? {}))
  check('探活结果声明 kemo-gateway-v2 协议', probeOk.result?.protocol === 'kemo-gateway-v2' && probeOk.result?.protocol_version === '2.0')
  check('探活结果透出网关模型目录', (probeOk.result?.models ?? []).includes(GATEWAY_MODEL), JSON.stringify(probeOk.result?.models ?? []))
  const probeAdapterRef =
    typeof probeOk.adapter === 'string' ? probeOk.adapter : probeOk.adapter?.reference ?? probeOk.adapter?.ref ?? JSON.stringify(probeOk.adapter)
  check('探活使用注册包声明的适配器', probeAdapterRef === 'kemo.builtin.kemo-gateway/kemo-gateway', probeAdapterRef)
  check(
    '探活请求携带 Kemo 协议头',
    requests.some((item) => item.url === '/model/models' && item.headers['x-kemo-protocol-version'] === '2.0'),
  )

  const probeUnreachable = await api('POST', '/models/probe', {
    adapter: 'kemo.builtin.kemo-gateway/kemo-gateway',
    base_url: closedBase,
    api_key: GATEWAY_KEY,
    timeout_seconds: 3,
  })
  check(
    '不可达网关返回 ok=true 且 reachable=false',
    probeUnreachable.ok === true && probeUnreachable.result?.reachable === false,
    JSON.stringify(probeUnreachable.result ?? {}),
  )

  const probeBadKey = await api('POST', '/models/probe', {
    adapter: 'kemo.builtin.kemo-gateway/kemo-gateway',
    base_url: gatewayBase,
    api_key: 'wrong-key',
    timeout_seconds: 5,
  })
  check(
    '错误密钥被网关拒绝并回传',
    probeBadKey.ok === true &&
      probeBadKey.result?.reachable === true &&
      String(probeBadKey.result?.error ?? '').includes('401') &&
      String(probeBadKey.result?.error ?? '').includes('UNAUTHORIZED'),
    JSON.stringify(probeBadKey.result ?? {}),
  )

  // ------------------------------------------------------------ 运行时链路：api_config --config--> gateway_chat
  const created = await api('POST', '/workflows', { name: 'Phase3 KEMO 系列互联演示', description: 'kemo gateway interop' })
  const workflowId = created.workflow.id
  console.log(`workflow: ${workflowId}`)
  const prompt = '你好，KEMO 家族'
  const document = {
    schema_version: 1,
    id: workflowId,
    name: 'Phase3 KEMO 系列互联演示',
    description: 'kemo gateway interop',
    revision: created.workflow.revision,
    nodes: [
      moduleNode('seed', 'kemo.builtin.text-tools/constant', '提示文本', 0, 260, { value: prompt }),
      moduleNode('api', 'kemo.builtin.text-tools/api_config', 'Kemo Gateway 配置', 0, 130, {
        base_url: gatewayBase,
        model: GATEWAY_MODEL,
        api_key: GATEWAY_KEY,
      }),
      moduleNode('chat', 'kemo.builtin.kemo-gateway/gateway_chat', 'Kemo Gateway 对话', 320, 130, {
        system: '你是 KEMO 家族里的网关助手。',
      }),
      moduleNode('probe', 'kemo.builtin.kemo-gateway/gateway_probe', 'Gateway 探活', 320, 330, {
        base_url: gatewayBase,
        api_key: GATEWAY_KEY,
      }),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'chat', target_port: 'text_in' },
      { id: 'c1', kind: 'config', source: 'api', source_port: 'config', target: 'chat', target_port: 'model' },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${workflowId}`, document)
  const validation = await api('POST', `/workflows/${workflowId}/validate`, {})
  check('validate Kemo Gateway 工作流', validation.valid, JSON.stringify(validation.problems ?? []))

  const run = await runAndCollect(workflowId)
  check('运行成功', run.detail.state === 'succeeded', `${run.detail.state} ${run.detail.error?.message ?? ''}`)
  const chatOutput = run.nodes.find((item) => item.node_id === 'chat')?.outputs?.text?.[0]?.value
  check(
    'gateway_chat 输出经网关回显',
    typeof chatOutput === 'string' && chatOutput.includes(`Kemo Gateway 回声（${GATEWAY_MODEL}）：${prompt}`),
    JSON.stringify(chatOutput ?? ''),
  )
  const probeOutput = run.nodes.find((item) => item.node_id === 'probe')?.outputs?.result?.[0]?.value
  check(
    'gateway_probe 模块独立探活成功',
    Boolean(probeOutput && probeOutput.reachable === true && (probeOutput.models ?? []).includes(GATEWAY_MODEL)),
    JSON.stringify(probeOutput ?? {}),
  )
  check(
    '节点日志包含网关调用信息',
    run.events.some(
      (event) =>
        event.type === 'node.log' && event.node_id === 'chat' && String(event.payload?.message ?? '').includes('KEMO Gateway'),
    ),
    JSON.stringify(run.events.filter((event) => event.type === 'node.log').map((event) => event.payload?.message).slice(0, 3)),
  )

  // ------------------------------------------------------------ Kemo Protocol 2.0 请求格式断言
  const chatRequest = [...requests].reverse().find((item) => item.url === '/model/responses')
  check('网关收到 POST /model/responses', Boolean(chatRequest), String(chatRequest?.url ?? ''))
  if (chatRequest) {
    check('请求携带 X-Kemo-Protocol-Version: 2.0', chatRequest.headers['x-kemo-protocol-version'] === '2.0')
    check('请求携带 Bearer 网关密钥', chatRequest.headers.authorization === `Bearer ${GATEWAY_KEY}`)
    check('正文 protocol_version=2.0 且 request_id 为 req_ 前缀', chatRequest.payload?.protocol_version === '2.0' && /^req_/.test(chatRequest.payload?.request_id ?? ''))
    check('Idempotency-Key 等于 request_id', chatRequest.headers['idempotency-key'] === chatRequest.payload?.request_id)
    check('正文 model 来自 API 配置', chatRequest.payload?.model === GATEWAY_MODEL, JSON.stringify(chatRequest.payload?.model))
    check('正文 system_prompt 来自节点配置', chatRequest.payload?.system_prompt === '你是 KEMO 家族里的网关助手。', JSON.stringify(chatRequest.payload?.system_prompt))
    check(
      '正文 input 为用户消息且端口数据正确',
      chatRequest.payload?.input?.[0]?.role === 'user' && chatRequest.payload?.input?.[0]?.content?.[0]?.text === prompt,
      JSON.stringify(chatRequest.payload?.input ?? null),
    )
  }

  // ------------------------------------------------------------ SSE 流式链路
  document.nodes.find((node) => node.id === 'api').config.api_key = GATEWAY_KEY
  const chatNode = document.nodes.find((node) => node.id === 'chat')
  chatNode.config.stream = true
  await api('PUT', `/workflows/${workflowId}`, document)
  const streamValidation = await api('POST', `/workflows/${workflowId}/validate`, {})
  check('流式工作流通过校验', streamValidation.valid, JSON.stringify(streamValidation.problems ?? []))
  const streamRun = await runAndCollect(workflowId)
  check('流式运行成功', streamRun.detail.state === 'succeeded', `${streamRun.detail.state} ${streamRun.detail.error?.message ?? ''}`)
  const streamOutput = streamRun.nodes.find((item) => item.node_id === 'chat')?.outputs?.text?.[0]?.value
  check(
    '流式 delta 聚合为完整文本输出',
    typeof streamOutput === 'string' && streamOutput === `Kemo Gateway 回声（${GATEWAY_MODEL}）：${prompt}`,
    JSON.stringify(streamOutput ?? ''),
  )
  const chatLogs = streamRun.events
    .filter((event) => event.type === 'node.log' && event.node_id === 'chat')
    .map((event) => String(event.payload?.message ?? ''))
  check(
    '流式日志记录增量数与首字延迟',
    chatLogs.some((message) => message.includes('流式响应完成') && message.includes('增量')) &&
      chatLogs.some((message) => message.includes('（流式）')),
    JSON.stringify(chatLogs),
  )
  const streamRequest = streamRequests[streamRequests.length - 1]
  check('流式请求正文 stream=true', streamRequest?.body_stream === true, JSON.stringify(streamRequest ?? null))
  check(
    '流式请求携带 Accept: text/event-stream',
    String(streamRequest?.accept ?? '').includes('text/event-stream'),
    JSON.stringify(streamRequest ?? null),
  )
  check('流式响应由多个 delta 组成', (streamRequest?.delta_count ?? 0) >= 2, String(streamRequest?.delta_count))

  // ------------------------------------------------------------ 多模态图片输入
  document.nodes.find((node) => node.id === 'api').config.api_key = GATEWAY_KEY
  chatNode.config.stream = false
  const pixelPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  chatNode.config.image_url = pixelPng
  await api('PUT', `/workflows/${workflowId}`, document)
  const imageValidation = await api('POST', `/workflows/${workflowId}/validate`, {})
  check('多模态工作流通过校验', imageValidation.valid, JSON.stringify(imageValidation.problems ?? []))
  const imageRun = await runAndCollect(workflowId)
  check('多模态运行成功', imageRun.detail.state === 'succeeded', `${imageRun.detail.state} ${imageRun.detail.error?.message ?? ''}`)
  const imageOutput = imageRun.nodes.find((item) => item.node_id === 'chat')?.outputs?.text?.[0]?.value
  check(
    '多模态输出仍为完整文本',
    typeof imageOutput === 'string' && imageOutput.includes(`Kemo Gateway 回声（${GATEWAY_MODEL}）：${prompt}`),
    JSON.stringify(imageOutput ?? ''),
  )
  const imageRequest = multimodalRequests[multimodalRequests.length - 1]
  check(
    '网关收到 image content part',
    Boolean(imageRequest && imageRequest.image_sources.length === 1),
    JSON.stringify(imageRequest ?? null),
  )
  check(
    '图片以 data_url 内联发送',
    imageRequest?.image_sources?.[0]?.kind === 'data_url' &&
      String(imageRequest?.image_sources?.[0]?.uri ?? '').startsWith('data:image/png'),
    JSON.stringify(imageRequest?.image_sources?.[0] ?? null),
  )
  chatNode.config.image_url = ''

  // ------------------------------------------------------------ 网关错误路径
  document.nodes.find((node) => node.id === 'api').config.api_key = 'wrong-key'
  chatNode.config.stream = false
  await api('PUT', `/workflows/${workflowId}`, document)
  const failedRun = await runAndCollect(workflowId)
  check('错误密钥使运行失败', failedRun.detail.state === 'failed', failedRun.detail.state)
  const failedNode = failedRun.nodes.find((item) => item.node_id === 'chat')
  check(
    '网关错误信息回传（401/UNAUTHORIZED）',
    /401|UNAUTHORIZED/.test(String(failedNode?.error?.message ?? '')),
    JSON.stringify(failedNode?.error ?? null),
  )
  check(
    '失败事件进入事件流',
    (failedRun.events ?? []).some((event) => event.type === 'node.failed' && event.node_id === 'chat'),
  )

  // ------------------------------------------------------------ 工具调用（多轮 tool_call/tool_result）
  document.nodes.find((node) => node.id === 'api').config.api_key = GATEWAY_KEY
  chatNode.config.stream = false
  chatNode.config.tools = 'kemo_math'
  chatNode.config.tool_choice = 'required'
  chatNode.config.max_tool_rounds = 4
  await api('PUT', `/workflows/${workflowId}`, document)
  const toolValidation = await api('POST', `/workflows/${workflowId}/validate`, {})
  check('工具工作流通过校验', toolValidation.valid, JSON.stringify(toolValidation.problems ?? []))
  const toolRun = await runAndCollect(workflowId)
  check('工具调用运行成功', toolRun.detail.state === 'succeeded', `${toolRun.detail.state} ${toolRun.detail.error?.message ?? ''}`)
  const toolOutput = toolRun.nodes.find((item) => item.node_id === 'chat')?.outputs?.text?.[0]?.value
  check(
    '工具执行结果回填为最终文本',
    typeof toolOutput === 'string' && toolOutput.includes('工具 kemo_math 的执行结果') && toolOutput.includes('42'),
    JSON.stringify(toolOutput ?? ''),
  )
  check('工具调用共两轮请求', toolRequests.length === 2, `toolRequests=${toolRequests.length}`)
  const firstToolRequest = toolRequests[0]
  const secondToolRequest = toolRequests[1]
  check(
    '第一轮携带 tools 定义与 tool_choice=required',
    Boolean(firstToolRequest) &&
      firstToolRequest.tools.includes('kemo_math') &&
      firstToolRequest.tool_choice === 'required' &&
      firstToolRequest.has_tool_result === false,
    JSON.stringify(firstToolRequest ?? null),
  )
  check(
    '第二轮回填 tool_call 与 tool_result 且 call_id 配对',
    Boolean(secondToolRequest) &&
      secondToolRequest.has_tool_result === true &&
      secondToolRequest.call_id === 'callid_mock_1' &&
      secondToolRequest.input_types.includes('tool_call') &&
      secondToolRequest.input_types.includes('tool_result'),
    JSON.stringify(secondToolRequest ?? null),
  )
  const toolLogs = toolRun.events
    .filter((event) => event.type === 'node.log' && event.node_id === 'chat')
    .map((event) => String(event.payload?.message ?? ''))
  check(
    '工具日志记录调用与完成轮数',
    toolLogs.some((message) => message.includes('工具调用：kemo_math')) &&
      toolLogs.some((message) => message.includes('工具调用完成：2 轮')),
    JSON.stringify(toolLogs),
  )

  // 工具循环上限：max_tool_rounds=1 时模型仍在请求工具 → 节点失败而不是死循环。
  chatNode.config.max_tool_rounds = 1
  await api('PUT', `/workflows/${workflowId}`, document)
  const limitRun = await runAndCollect(workflowId)
  check('工具循环上限触发节点失败', limitRun.detail.state === 'failed', limitRun.detail.state)
  const limitNode = limitRun.nodes.find((item) => item.node_id === 'chat')
  check(
    '循环上限错误信息可读',
    String(limitNode?.error?.message ?? '').includes('工具调用循环达到上限'),
    JSON.stringify(limitNode?.error ?? null),
  )

  // 未知工具名在本地校验阶段失败（不会向网关发对话请求；探活模块仍会拉目录）。
  chatNode.config.tools = 'kemo_unknown'
  chatNode.config.max_tool_rounds = 4
  await api('PUT', `/workflows/${workflowId}`, document)
  const chatRequestsBefore = requests.filter((item) => item.url === '/model/responses').length
  const unknownRun = await runAndCollect(workflowId)
  check('未知工具使运行失败', unknownRun.detail.state === 'failed', unknownRun.detail.state)
  const unknownNode = unknownRun.nodes.find((item) => item.node_id === 'chat')
  check(
    '未知工具错误列出可用工具',
    String(unknownNode?.error?.message ?? '').includes('未知的内置工具') &&
      String(unknownNode?.error?.message ?? '').includes('kemo_now'),
    JSON.stringify(unknownNode?.error ?? null),
  )
  const chatRequestsAfter = requests.filter((item) => item.url === '/model/responses').length
  check('未知工具不向网关发对话请求', chatRequestsAfter === chatRequestsBefore, `before=${chatRequestsBefore} after=${chatRequestsAfter}`)

  // ------------------------------------------------------------ 检索模型：向量化 + 重排（two-module 注册包链路）
  const retrievalCreated = await api('POST', '/workflows', { name: 'Phase3 KEMO 检索模型演示', description: 'embedding + rerank' })
  const retrievalId = retrievalCreated.workflow.id
  const embedText = 'KEMO 向量检索演示：工作流框架'
  const candidateDocs = 'KEMO 是一个工作流框架\nDeepSeek 是一个模型家族\n今天天气不错'
  const retrievalDocument = {
    schema_version: 1,
    id: retrievalId,
    name: 'Phase3 KEMO 检索模型演示',
    description: 'embedding + rerank',
    revision: retrievalCreated.workflow.revision,
    nodes: [
      moduleNode('seed', 'kemo.builtin.text-tools/constant', '查询文本', 0, 130, { value: embedText }),
      moduleNode('docs', 'kemo.builtin.text-tools/constant', '候选文档', 0, 330, { value: candidateDocs }),
      moduleNode('api_embed', 'kemo.builtin.text-tools/api_config', '向量模型配置', 0, -60, {
        base_url: gatewayBase,
        model: GATEWAY_EMBED_MODEL,
        api_key: GATEWAY_KEY,
      }),
      moduleNode('api_rerank', 'kemo.builtin.text-tools/api_config', '重排模型配置', 0, 530, {
        base_url: gatewayBase,
        model: GATEWAY_RERANK_MODEL,
        api_key: GATEWAY_KEY,
      }),
      moduleNode('embed', 'kemo.builtin.kemo-gateway/gateway_embedding', '文本向量化', 340, 130, {}),
      moduleNode('rerank', 'kemo.builtin.kemo-gateway/gateway_rerank', '候选重排', 340, 330, {
        top_n: 2,
        return_documents: true,
      }),
    ],
    edges: [
      { id: 'r1', kind: 'data', source: 'seed', source_port: 'text', target: 'embed', target_port: 'text_in' },
      { id: 'r2', kind: 'data', source: 'docs', source_port: 'text', target: 'rerank', target_port: 'documents' },
      { id: 'r3', kind: 'data', source: 'seed', source_port: 'text', target: 'rerank', target_port: 'text_in' },
      { id: 'r4', kind: 'config', source: 'api_embed', source_port: 'config', target: 'embed', target_port: 'model' },
      { id: 'r5', kind: 'config', source: 'api_rerank', source_port: 'config', target: 'rerank', target_port: 'model' },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${retrievalId}`, retrievalDocument)
  const retrievalValidation = await api('POST', `/workflows/${retrievalId}/validate`, {})
  check('检索模型工作流通过校验', retrievalValidation.valid, JSON.stringify(retrievalValidation.problems ?? []))
  const retrievalRun = await runAndCollect(retrievalId)
  check('检索模型运行成功', retrievalRun.detail.state === 'succeeded', `${retrievalRun.detail.state} ${retrievalRun.detail.error?.message ?? ''}`)
  const embeddingOutput = retrievalRun.nodes.find((item) => item.node_id === 'embed')?.outputs?.embedding?.[0]?.value
  check(
    '向量结果含向量空间与维度',
    Boolean(embeddingOutput) &&
      embeddingOutput.dimensions === 4 &&
      embeddingOutput.model_version === 'mock-embed-1' &&
      String(embeddingOutput.vector_space_id ?? '').includes(`${GATEWAY_EMBED_MODEL}@mock-embed-1:4:raw`),
    JSON.stringify(embeddingOutput ?? {}),
  )
  check(
    '向量数组长度与维度一致且全为有限数',
    Boolean(embeddingOutput) &&
      Array.isArray(embeddingOutput.data) &&
      embeddingOutput.data.length === 1 &&
      Array.isArray(embeddingOutput.data[0].vector) &&
      embeddingOutput.data[0].vector.length === 4 &&
      embeddingOutput.data[0].vector.every((value) => Number.isFinite(value)),
    JSON.stringify(embeddingOutput?.data ?? null),
  )
  const rankingOutput = retrievalRun.nodes.find((item) => item.node_id === 'rerank')?.outputs?.ranking?.[0]?.value
  check(
    '重排结果按 top_n 截断且 rank 连续',
    Boolean(rankingOutput) &&
      rankingOutput.score_semantics === 'higher_is_more_relevant' &&
      Array.isArray(rankingOutput.results) &&
      rankingOutput.results.length === 2 &&
      rankingOutput.results[0].rank === 1 &&
      rankingOutput.results[1].rank === 2 &&
      rankingOutput.results[0].relevance_score >= rankingOutput.results[1].relevance_score,
    JSON.stringify(rankingOutput?.results ?? null),
  )
  check(
    '重排结果回传文档原文',
    Boolean(rankingOutput) && rankingOutput.results.every((result) => typeof result.document?.text === 'string'),
    JSON.stringify(rankingOutput?.results?.map((result) => result.document?.text) ?? null),
  )
  const embeddingRequest = [...retrievalRequests].reverse().find((item) => item.endpoint === 'embeddings')
  check(
    '网关收到 /model/embeddings 且协议头/幂等键正确',
    Boolean(embeddingRequest) &&
      embeddingRequest.protocol_version === '2.0' &&
      embeddingRequest.idempotency_key === embeddingRequest.request_id &&
      embeddingRequest.model === GATEWAY_EMBED_MODEL &&
      embeddingRequest.input_type === 'document' &&
      new Set(embeddingRequest.ids).size === embeddingRequest.ids.length,
    JSON.stringify(embeddingRequest ?? null),
  )
  const rerankRequest = [...retrievalRequests].reverse().find((item) => item.endpoint === 'rerank')
  check(
    '网关收到 /model/rerank 且候选文档按行拆分',
    Boolean(rerankRequest) &&
      rerankRequest.idempotency_key === rerankRequest.request_id &&
      rerankRequest.model === GATEWAY_RERANK_MODEL &&
      rerankRequest.documents.length === 3 &&
      rerankRequest.query === embedText &&
      rerankRequest.top_n === 2 &&
      rerankRequest.return_documents === true,
    JSON.stringify(rerankRequest ?? null),
  )

  exitCode = failed > 0 ? 1 : 0
} catch (error) {
  console.error('kemo-gateway-demo 失败:', error)
  exitCode = 1
} finally {
  mock.close()
}
console.log(`\n${failed === 0 ? 'kemo-gateway-demo: 全部通过' : `kemo-gateway-demo: ${failed} 项失败`}`)
process.exit(exitCode)
