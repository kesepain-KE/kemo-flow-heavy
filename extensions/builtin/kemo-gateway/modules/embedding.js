'use strict'

/**
 * 脚本模块：经 Kemo Gateway 做文本向量化（POST /model/embeddings）。
 *
 * 输入 text_in 的每个输入项是一段待向量化文本（一次运行可批量多条）；
 * 模型/网关地址/密钥来自上游「模型配置」（api_config）节点，节点级可覆盖。
 * 输出 embedding 对象：model / model_version / vector_space_id / dimensions /
 * data[{id,index,vector}] / usage，供下游检索、聚类或向量库写入节点使用。
 */
const { embedTexts, normalizeBaseUrl } = require('../lib/kemo-gateway-http')

function inputValues(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values)) return []
  return values.map((item) => (item && typeof item.value === 'string' ? item.value : '')).filter((text) => text.trim())
}

module.exports = async function embedding({ inputs = {}, config = {}, config_inputs: configInputs = {}, context = {}, log }) {
  const texts = inputValues(inputs, 'text_in')
  if (texts.length === 0) throw new Error('输入端口 text_in 需要至少一段非空文本')

  const modelConfig = configInputs && typeof configInputs.model === 'object' && configInputs.model ? configInputs.model : {}
  const secrets = context && typeof context.secrets === 'object' && context.secrets ? context.secrets : {}
  const baseUrl = normalizeBaseUrl(modelConfig.base_url || config.base_url)
  if (!baseUrl) throw new Error('缺少 Kemo Gateway 地址：请在「模型配置」节点填写 base_url')
  const model =
    (typeof config.model === 'string' && config.model.trim()) ||
    (typeof modelConfig.model === 'string' && modelConfig.model.trim()) ||
    ''
  if (!model) throw new Error('缺少模型 ID：请在节点或「模型配置」节点填写 model')
  const apiKey =
    (typeof modelConfig.api_key === 'string' && modelConfig.api_key) ||
    (typeof config.api_key === 'string' && config.api_key) ||
    secrets.KEMO_GATEWAY_API_KEY ||
    secrets.KEMO_MODEL_API_KEY ||
    ''

  const dimensions =
    Number.isInteger(config.dimensions) && config.dimensions > 0 ? config.dimensions : undefined
  const normalize = typeof config.normalize === 'boolean' ? config.normalize : undefined
  const inputType = config.input_type === 'query' ? 'query' : 'document'

  log('info', `Embedding ${texts.length} 段文本 · ${model} @ ${baseUrl}`)
  const embedding = await embedTexts(
    {
      base_url: baseUrl,
      api_key: apiKey,
      model,
      timeout_seconds: typeof config.timeout_seconds === 'number' ? config.timeout_seconds : modelConfig.timeout_seconds,
    },
    { texts, inputType, dimensions, normalize },
  )
  return { embedding }
}
