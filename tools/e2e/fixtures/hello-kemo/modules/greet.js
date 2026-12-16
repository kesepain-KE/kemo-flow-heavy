'use strict'

/** 问候模块：读取 name，返回带前缀的 greeting。 */
module.exports = async function greet({ inputs, config }) {
  const values = inputs && inputs.name
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('输入端口 name 缺少数据')
  }
  const value = values[0] && values[0].value
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('输入端口 name 需要非空字符串')
  }
  const prefix = typeof (config && config.prefix) === 'string' && config.prefix ? config.prefix : '你好'
  return { greeting: `${prefix}，${value.trim()}！` }
}
