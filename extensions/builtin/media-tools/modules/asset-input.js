'use strict'

/**
 * 资产输入模块：把节点配置中的资产引用原样输出到 file 端口。
 * 输出值可以是既有资产（AssetRef 透传），由运行时校验资产存在。
 */
module.exports = async function assetInput({ config, log }) {
  const assetId = config && config.asset_id
  if (typeof assetId !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(assetId)) {
    throw new Error('请先通过扩展面板上传资产，或在节点配置中填写合法的 asset_id（sha256:…）')
  }
  const reference = { asset_id: assetId }
  if (config.file_name) reference.file_name = String(config.file_name)
  if (config.mime_type) reference.mime_type = String(config.mime_type)
  if (typeof config.size_bytes === 'number') reference.size_bytes = config.size_bytes
  if (typeof log === 'function') {
    log('info', `引用资产 ${assetId}`)
  }
  return { file: reference }
}
