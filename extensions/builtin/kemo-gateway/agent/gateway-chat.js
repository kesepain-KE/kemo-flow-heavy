'use strict'

/**
 * Agent 运行器：经 Kemo Gateway 对话（kemo-gateway-chat）。
 *
 * 约定：由宿主把节点 inputs / config / config_inputs 直接传入；
 * Kemo Protocol 2.0 的请求编码与响应解析全部位于本注册包内。
 */
const { gatewayChat, gatewayChatStream, gatewayChatWithTools, normalizeBaseUrl, discoverModels } = require('../lib/kemo-gateway-http')
const { parseToolNames, resolveToolDefinitions } = require('../lib/kemo-tools')

// 独占模式：宿主通过 ExecutionContext 注入固定网关地址与密钥；
// 进程内缓存官方模型目录，避免每个对话节点重复拉取。
let catalogCache = null
const CATALOG_TTL_MS = 30_000

async function assertModelInCatalog(model, baseUrl, apiKey, log) {
  const now = Date.now()
  if (!catalogCache || catalogCache.baseUrl !== baseUrl || now - catalogCache.at > CATALOG_TTL_MS) {
    const discovery = await discoverModels({ base_url: baseUrl, api_key: apiKey, timeout_seconds: 10 })
    if (!discovery.reachable) {
      throw new Error(`无法访问 KEMO Gateway 官方目录：${discovery.error || '网关不可达'}`)
    }
    catalogCache = {
      at: now,
      baseUrl,
      models: new Set((discovery.models || []).map((item) => item.id).filter(Boolean)),
    }
  }
  if (!catalogCache.models.has(model)) {
    throw new Error(`模型 ${model} 不在 KEMO Gateway 官方目录中（独占模式只允许官方模型）`)
  }
  if (log) log('info', `官方模型目录校验通过：${model}（目录内 ${catalogCache.models.size} 个模型）`)
}

function firstValue(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) return undefined
  return values[0] && values[0].value
}

module.exports = async function kemoGatewayChat({
  inputs = {},
  config = {},
  config_inputs: configInputs = {},
  context = {},
  log,
}) {
  const textIn = firstValue(inputs, 'text_in')
  if (typeof textIn !== 'string' || !textIn.trim()) {
    throw new Error('输入端口 text_in 需要非空字符串')
  }

  // config_inputs 的值是上游 api_config 模块输出的普通对象。
  const modelConfig = configInputs && typeof configInputs.model === 'object' && configInputs.model ? configInputs.model : {}
  const secrets = context && typeof context.secrets === 'object' && context.secrets ? context.secrets : {}
  const hostEnv = context && typeof context.env === 'object' && context.env ? context.env : {}
  // 独占模式（宿主注入固定地址 + 密钥）：忽略节点与 API 配置节点中的连接信息。
  const hostBaseUrl = normalizeBaseUrl(hostEnv.KEMO_GATEWAY_BASE_URL)
  const hostApiKey = typeof secrets.KEMO_GATEWAY_API_KEY === 'string' ? secrets.KEMO_GATEWAY_API_KEY : ''
  const enforced = Boolean(hostBaseUrl && hostApiKey)
  if (enforced && (modelConfig.base_url || modelConfig.api_key || config.base_url || config.api_key)) {
    if (log) log('warn', '独占模式：节点/API 配置中的 base_url、api_key 被宿主注入值替代')
  }
  const baseUrl = enforced ? hostBaseUrl : normalizeBaseUrl(modelConfig.base_url || config.base_url)
  if (!baseUrl) throw new Error('缺少 Kemo Gateway 地址：请在「模型配置」节点填写 base_url')

  const model =
    (typeof config.model === 'string' && config.model.trim()) ||
    (typeof modelConfig.model === 'string' && modelConfig.model.trim()) ||
    ''
  if (!model) throw new Error('缺少模型 ID：请在节点或「模型配置」节点填写 model')
  if (enforced) await assertModelInCatalog(model, baseUrl, hostApiKey, log)

  const apiKey = enforced
    ? hostApiKey
    : (typeof modelConfig.api_key === 'string' && modelConfig.api_key) ||
      (typeof config.api_key === 'string' && config.api_key) ||
      secrets.KEMO_GATEWAY_API_KEY ||
      secrets.KEMO_MODEL_API_KEY ||
      ''
  const system =
    (typeof config.system === 'string' && config.system.trim()) ||
    (typeof modelConfig.system === 'string' && modelConfig.system.trim()) ||
    '你是通过 KEMO Gateway 调用的助手。'
  // 采样字段只认节点显式配置：api_config 的注册默认 temperature（0.7）来自
  // 本地模型包，Kemo Gateway 的模型能力差异很大（部分模型声明不支持采样字段），
  // 因此不把配置提供方的默认值透传给网关。需要采样时在本节点 config 显式写 temperature。
  const temperature = typeof config.temperature === 'number' ? config.temperature : undefined
  // 多模态：节点上显式提供 image_url（http(s):// 或 data:image/...）时，
  // 把它作为 image content part 加入同一条 user 消息，其余归 Kemo Protocol 处理。
  const imageUrl = typeof config.image_url === 'string' && config.image_url.trim() ? config.image_url.trim() : ''
  const stream = config.stream === true
  const toolNames = parseToolNames(config.tools)
  const maxToolRounds = Math.min(8, Math.max(1, Number(config.max_tool_rounds) || 4))
  const toolChoice = config.tool_choice === 'required' ? 'required' : 'auto'
  // 非流式沿用 API 配置节点的超时；流式或工具调用默认 120s（节点可覆盖），
  // 避免把 api_config 的探活默认 10s 用在长回答 / 多轮工具调用上。
  const timeoutSeconds =
    stream || toolNames.length > 0
      ? typeof config.timeout_seconds === 'number'
        ? config.timeout_seconds
        : 120
      : modelConfig.timeout_seconds ?? config.timeout_seconds

  log('info', `调用 KEMO Gateway ${model} @ ${baseUrl}${stream ? '（流式）' : ''}`, {
    protocol: '2.0',
    stream,
    image: Boolean(imageUrl),
  })
  const request = {
    base_url: baseUrl,
    api_key: apiKey,
    model,
    system_prompt: system,
    temperature,
    image_url: imageUrl || undefined,
    timeout_seconds: timeoutSeconds,
  }

  // 工具调用：工具定义与执行全部在本注册包内（lib/kemo-tools.js），
  // 多轮 assistant tool_call + tool_result 回填由 lib/kemo-gateway-http.js 处理。
  if (toolNames.length > 0) {
    const tools = resolveToolDefinitions(toolNames)
    if (stream) {
      log('warn', '启用工具调用时改用非流式多轮请求（SSE 仅用于无工具对话）')
    }
    log('info', `工具调用模式：${toolNames.join('、')}，最多 ${maxToolRounds} 轮，tool_choice=${toolChoice}`)
    const completion = await gatewayChatWithTools(
      { ...request, timeout_seconds: timeoutSeconds },
      textIn,
      { tools, maxRounds: maxToolRounds, toolChoice, log },
    )
    log(
      'info',
      `工具调用完成：${completion.rounds} 轮，共 ${completion.tool_calls.length} 次工具执行，总耗时 ${completion.latency_ms}ms`,
      { rounds: completion.rounds, tool_calls: completion.tool_calls.length },
    )
    return { text: completion.text }
  }

  // 流式模式下 delta 只在包内累积：节点日志保持一条开始 + 一条汇总，
  // 不按 token 刷屏；完整文本仍是节点输出 port 的唯一来源。
  const completion = stream
    ? await gatewayChatStream(request, textIn, () => {})
    : await gatewayChat(request, textIn)

  if (stream) {
    log(
      'info',
      `流式响应完成：${completion.delta_count} 个文本增量，首字 ${completion.first_delta_ms ?? '-'}ms，总耗时 ${completion.latency_ms}ms`,
      { deltas: completion.delta_count, first_delta_ms: completion.first_delta_ms },
    )
  }

  return { text: completion.text }
}
