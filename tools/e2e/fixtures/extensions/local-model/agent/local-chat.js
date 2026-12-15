'use strict'

/**
 * Agent 运行器：本地模型对话（local-chat）。
 *
 * 约定：由宿主把节点 inputs / config / config_inputs 直接传入；
 * 模型端点与协议细节全部封装在本注册包内。
 */
const { chatCompletion, normalizeBaseUrl } = require('../lib/http')

function firstValue(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) return undefined
  return values[0] && values[0].value
}

module.exports = async function localChat({ inputs = {}, config = {}, config_inputs: configInputs = {}, context = {}, log }) {
  const textIn = firstValue(inputs, 'text_in')
  if (typeof textIn !== 'string' || !textIn.trim()) {
    throw new Error('输入端口 text_in 需要非空字符串')
  }

  // config_inputs 的值是上游 api_config 模块输出的普通对象。
  const modelConfig = configInputs && typeof configInputs.model === 'object' && configInputs.model ? configInputs.model : {}
  const secrets = context && typeof context.secrets === 'object' && context.secrets ? context.secrets : {}
  const baseUrl = normalizeBaseUrl(modelConfig.base_url || config.base_url)
  if (!baseUrl) throw new Error('缺少模型 API 地址：请在「模型配置」节点填写 base_url')

  const temperature =
    typeof config.temperature === 'number'
      ? config.temperature
      : typeof modelConfig.temperature === 'number'
        ? modelConfig.temperature
        : 0.7
  const system =
    (typeof config.system === 'string' && config.system.trim()) ||
    (typeof modelConfig.system === 'string' && modelConfig.system.trim()) ||
    '你是 KEMO 本地助手。'
  const apiKey =
    (typeof modelConfig.api_key === 'string' && modelConfig.api_key) || secrets.KEMO_MODEL_API_KEY || ''

  log('info', `调用本地模型 ${modelConfig.model ?? '(默认)'} @ ${baseUrl}`)
  const completion = await chatCompletion(
    {
      base_url: baseUrl,
      api_key: apiKey,
      model: modelConfig.model,
      temperature,
      timeout_seconds: modelConfig.timeout_seconds,
    },
    [
      { role: 'system', content: system },
      { role: 'user', content: textIn },
    ],
  )

  return { text: completion.text }
}
