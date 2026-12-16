'use strict'

/**
 * API 适配器：Kemo Gateway（Kemo Protocol 2.0）。
 *
 * 由宿主以一次性执行器调用（config.action = "probe"），
 * 输出契约要求一个 object 端口 result：
 *   { reachable, protocol, protocol_version, base_url, models: string[], count, latency_ms, error? }
 *
 * 本文件完全位于注册包内：核心框架不认识 Kemo Gateway 或 /model/models。
 */
const { discoverModels, normalizeBaseUrl } = require('../lib/kemo-gateway-http')

module.exports = async function kemoGatewayAdapter({ config = {}, context = {}, log }) {
  const baseUrl = normalizeBaseUrl(config.base_url)
  if (!baseUrl) throw new Error('缺少 base_url（Kemo Gateway 地址）')
  const secrets = context && typeof context.secrets === 'object' && context.secrets ? context.secrets : {}
  const apiKey =
    (typeof config.api_key === 'string' && config.api_key) ||
    secrets.KEMO_GATEWAY_API_KEY ||
    secrets.KEMO_MODEL_API_KEY ||
    ''
  log('info', `探测 Kemo Gateway ${baseUrl}`, { protocol: '2.0' })
  const discovery = await discoverModels({
    base_url: baseUrl,
    api_key: apiKey,
    timeout_seconds: config.timeout_seconds,
  })
  return {
    result: {
      reachable: discovery.reachable,
      protocol: 'kemo-gateway-v2',
      protocol_version: discovery.protocol_version ?? '2.0',
      base_url: baseUrl,
      models: discovery.models.map((model) => model.id),
      catalog: discovery.models.map(({ id, task }) => ({ id, task })),
      count: discovery.models.length,
      latency_ms: discovery.latency_ms,
      ...(discovery.error ? { error: discovery.error } : {}),
    },
  }
}
