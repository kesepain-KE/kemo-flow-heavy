'use strict'

function readDocument(inputs) {
  const values = inputs && inputs.source
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('输入端口 source 缺少数据')
  }
  const value = values[0] && values[0].value
  if (value == null || typeof value !== 'object') {
    throw new Error(`输入端口 source 需要对象，实际为 ${typeof value}`)
  }
  return value
}

const DEFAULT_PATHS = ['order.id', 'order.amount', 'customer.name', 'customer.level']

function parsePaths(raw) {
  if (raw == null || raw === '') return DEFAULT_PATHS
  if (Array.isArray(raw)) return raw.map(String).map((item) => item.trim()).filter(Boolean)
  if (typeof raw !== 'string') throw new Error('config.paths 必须是字符串或字符串数组')
  const text = raw.trim()
  if (!text) return DEFAULT_PATHS
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return parsed.map(String).map((item) => item.trim()).filter(Boolean)
    } catch (error) {
      throw new Error(`config.paths JSON 解析失败：${error.message}`)
    }
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function lookup(document, dottedPath) {
  const segments = dottedPath.split('.').map((segment) => segment.trim()).filter(Boolean)
  let current = document
  for (const segment of segments) {
    if (current == null || typeof current !== 'object') return undefined
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

/**
 * 字段抽取：按点路径从 JSON 文档中抽取字段，输出 object。
 */
module.exports = async function extract({ inputs, config, log }) {
  const document = readDocument(inputs)
  const paths = parsePaths(config && config.paths)
  const fields = {}
  for (const path of paths) {
    const value = lookup(document, path)
    fields[path] = value === undefined ? null : value
  }
  log('info', `字段抽取完成：${paths.length} 条路径`)
  return { fields }
}
