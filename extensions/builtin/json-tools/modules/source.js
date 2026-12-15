'use strict'

/**
 * JSON 工具包：输入模块。
 * config.value 是 JSON 文本（或已解析对象）；输出统一为 object 端口。
 */
module.exports = async function source({ config }) {
  const raw = config && config.value
  if (raw == null || raw === '') {
    throw new Error('JSON 内容为空，请填写 JSON 文本')
  }
  let document = raw
  if (typeof raw === 'string') {
    try {
      document = JSON.parse(raw)
    } catch (error) {
      throw new Error(`JSON 解析失败：${error.message}`)
    }
  }
  if (document == null || typeof document !== 'object') {
    throw new Error('JSON 内容必须是对象或数组')
  }
  return { source: document }
}
