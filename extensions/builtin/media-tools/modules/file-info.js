'use strict'

/**
 * 资产信息模块：读取 source 端口的资产引用，输出可读摘要。
 * 输入值来自上游媒体端口的 AssetRef（运行时保证资产存在）。
 */
module.exports = async function fileInfo({ inputs, log }) {
  const values = inputs && inputs.source
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('输入端口 source 缺少资产')
  }
  const reference = values[0] && values[0].value
  if (!reference || typeof reference.asset_id !== 'string') {
    throw new Error('输入端口 source 不是合法的资产引用（缺少 asset_id）')
  }
  const name = typeof reference.file_name === 'string' ? reference.file_name : reference.asset_id
  const mime = typeof reference.mime_type === 'string' ? reference.mime_type : 'application/octet-stream'
  const size = typeof reference.size_bytes === 'number' ? `${reference.size_bytes} B` : '大小未知'
  const summary = `${name} · ${mime} · ${size}`
  if (typeof log === 'function') {
    log('info', summary)
  }
  return { summary }
}
