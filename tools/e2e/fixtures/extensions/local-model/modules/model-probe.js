'use strict'

/**
 * 工作流模块：模型端点探活。
 *
 * 输入：无（配置来自节点 config 或「模型配置」上游）。
 * 输出：result（object）= { reachable, protocol, base_url, models, latency_ms, error? }
 */
const { listModels, normalizeBaseUrl } = require('../lib/http')

module.exports = async function modelProbe({ config = {}, context = {}, log }) {
  const secrets = context && typeof context.secrets === 'object' && context.secrets ? context.secrets : {}
  const baseUrl = normalizeBaseUrl(config.base_url || config.model_config?.base_url)
  if (!baseUrl) throw new Error('缺少 base_url（探活配置）')
  const apiKey =
    (typeof config.api_key === 'string' && config.api_key) ||
    (typeof config.model_config?.api_key === 'string' && config.model_config.api_key) ||
    secrets.KEMO_MODEL_API_KEY ||
    ''
  log('info', `探活端点 ${baseUrl}`)
  const result = await listModels({
    base_url: baseUrl,
    api_key: apiKey,
    timeout_seconds: config.timeout_seconds,
  })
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
