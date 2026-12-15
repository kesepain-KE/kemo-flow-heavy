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

/** 统计文本的词数或字符数；演示 script 实现的模块。 */
module.exports = async function wordCount({ inputs, config, log }) {
  const text = readText(inputs, 'text_in')
  const unit = config && config.unit === 'char' ? 'char' : 'word'
  const count = unit === 'char' ? text.replace(/\s/g, '').length : text.trim().split(/\s+/).filter(Boolean).length
  log('info', `stat unit=${unit} count=${count}`)
  return {
    count,
    summary: `${unit === 'char' ? '字符' : '词'}数 ${count}：${text.slice(0, 60)}${text.length > 60 ? '…' : ''}`,
  }
}
