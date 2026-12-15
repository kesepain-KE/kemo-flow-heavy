'use strict'

/**
 * 文本常量：把节点 config 中的 value 作为字符串输出。
 * @type {import('node:module').Module['exports']}
 */
module.exports = async function constant({ config }) {
  const value = config && config.value !== undefined ? config.value : ''
  return { text: typeof value === 'string' ? value : JSON.stringify(value) }
}
