'use strict'

/**
 * API 适配器：OpenAI 兼容（openai-chat-completions）。
 *
 * 由宿主以一次性执行器调用（config.action = "probe"），
 * 输出契约要求一个 object 端口 result：
 *   { reachable, models: string[], latency_ms, error? }
 *
 * 本文件完全位于注册包内：核心框架不认识 OpenAI 协议。
 */
const { listModels, normalizeBaseUrl } = require('../lib/http')

module.exports = async function openAiCompatible({ config = {}, context = {}, log }) {
  const baseUrl = normalizeBaseUrl(config.base_url)
  if (!baseUrl) throw new Error('缺少 base_url（API 适配器配置）')
  const secrets = context && typeof context.secrets === 'object' && context.secrets ? context.secrets : {}
  const apiKey =
    (typeof config.api_key === 'string' && config.api_key) || secrets.KEMO_MODEL_API_KEY || ''
  const probeConfig = {
    base_url: baseUrl,
    api_key: apiKey,
    timeout_seconds: config.timeout_seconds,
  }
  log('info', `探测 OpenAI 兼容端点 ${baseUrl}`, { model: config.model })
  const result = await listModels(probeConfig)
  return {
    result: {
      reachable: result.reachable,
      protocol: 'openai-chat-completions',
      base_url: baseUrl,
      models: result.models,
      latency_ms: result.latency_ms,
      ...(result.error ? { error: result.error } : {}),
    },
  }
}
