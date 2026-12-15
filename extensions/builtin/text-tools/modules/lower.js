'use strict'

function readText(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`输入端口 ${port} 缺少数据`)
  }
  const value = values[0] && values[0].value
  if (typeof value !== 'string') {
    throw new Error(`输入端口 ${port} 需要字符串，实际为 ${typeof value}`)
  }
  return value
}

/** 文本小写。 */
module.exports = async function lower({ inputs }) {
  return { text: readText(inputs, 'text_in').toLowerCase() }
}

