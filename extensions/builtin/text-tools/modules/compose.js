'use strict'

function readText(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`输入端口 ${port} 缺少数据`)
  }
  return values[0] && values[0].value
}

/** 使用配置总线提供的提示词与 API 配置组装文本。 */
module.exports = async function compose({ inputs, config_inputs: configInputs, log }) {
  const text = readText(inputs, 'text_in')
  if (typeof text !== 'string') throw new Error('text_in 需要字符串')
  const prompt = configInputs && configInputs.prompt
  const api = configInputs && configInputs.api
  if (!prompt || typeof prompt !== 'object') throw new Error('缺少 prompt 配置输入')
  if (!api || typeof api !== 'object') throw new Error('缺少 api 配置输入')
  const system = typeof prompt.system === 'string' ? prompt.system : '你是 KEMO 助手。'
  const template = typeof prompt.user === 'string' ? prompt.user : '{{text}}'
  const model = typeof api.model === 'string' ? api.model : 'kemo-local'
  log('info', `compose model=${model}`)
  return {
    text: JSON.stringify({
      model,
      base_url: api.base_url,
      temperature: api.temperature,
      system,
      user: template.replace('{{text}}', text),
    }),
  }
}
