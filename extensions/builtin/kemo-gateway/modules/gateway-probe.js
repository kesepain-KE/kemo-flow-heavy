'use strict'

/**
 * 模块：Kemo Gateway 探活（script）。
 *
 * 直接调用注册包内的 Kemo Protocol 工具列出网关模型目录；
 * 输出契约要求一个 object 端口 result。
 */
const { discoverModels, gatewayConnection } = require('../lib/kemo-gateway-http')

module.exports = async function gatewayProbe({ config = {}, context = {}, log }) {
  const { baseUrl, apiKey } = gatewayConnection(context, config)
  log('info', `探活 Kemo Gateway ${baseUrl}`)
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
      count: discovery.models.length,
      latency_ms: discovery.latency_ms,
      ...(discovery.error ? { error: discovery.error } : {}),
    },
  }
}
