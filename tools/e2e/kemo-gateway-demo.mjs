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
import process from 'node:process'

import { base as BASE } from './support/base.mjs'
import { GATEWAY_KEY, GATEWAY_MODEL, GATEWAY_EMBED_MODEL, GATEWAY_RERANK_MODEL,
  mock, gatewayBase, requests, streamRequests, toolRequests, multimodalRequests, retrievalRequests } from './support/gateway.mjs'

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
        reasoning_effort: 'medium',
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
    const reasoning = chatRequest.payload?.reasoning
    check('对话继承网关配置思考程度', reasoning?.enabled && reasoning.effort === 'medium' && reasoning.return === 'auto')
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
  chatNode.config.reasoning_effort = 'none'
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
  check('流式请求显式关闭思考', requests.filter(r => r.url === '/model/responses').at(-1)?.payload?.reasoning?.enabled === false)
  delete chatNode.config.reasoning_effort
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
  chatNode.config.reasoning_effort = 'high'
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
  check('工具调用每轮使用节点思考程度', requests.filter(r => r.url === '/model/responses').slice(-2).every(r => r.payload.reasoning?.effort === 'high'))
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
