import http from 'node:http'

export const GATEWAY_KEY = 'demo-gateway-key'
export const GATEWAY_MODEL = 'kemo-gateway-demo'
export const GATEWAY_EMBED_MODEL = 'kemo-gateway-embed'
export const GATEWAY_RERANK_MODEL = 'kemo-gateway-rerank'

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
export { mock, gatewayBase, requests, streamRequests, toolRequests, multimodalRequests, retrievalRequests }
