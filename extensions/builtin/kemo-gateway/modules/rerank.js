'use strict'

/**
 * 脚本模块：经 Kemo Gateway 对候选文档重排（POST /model/rerank）。
 *
 * 输入 text_in 为查询（单条），documents 为候选文档（每个输入项一段，
 * 也允许用换行分隔的多行文本）；输出 ranking 对象：
 * model / model_version / score_semantics / results[{rank,document_id,index,relevance_score,document?}]。
 * top_n 默认 3，return_documents 默认 true —— 下游通常需要文档原文做后续生成。
 */
const { rerankDocuments, normalizeBaseUrl } = require('../lib/kemo-gateway-http')

function firstValue(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) return undefined
  return values[0] && values[0].value
}

function documentValues(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values)) return []
  return values
    .map((item) => (item && typeof item.value === 'string' ? item.value : ''))
    .flatMap((text) => text.split(/\r?\n/))
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
}

module.exports = async function rerank({ inputs = {}, config = {}, config_inputs: configInputs = {}, context = {}, log }) {
  const query = firstValue(inputs, 'text_in')
  if (typeof query !== 'string' || !query.trim()) throw new Error('输入端口 text_in 需要非空查询字符串')
  const documents = documentValues(inputs, 'documents')
  if (documents.length === 0) throw new Error('输入端口 documents 需要至少一段非空候选文档')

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

  const topN =
    Number.isInteger(config.top_n) && config.top_n > 0
      ? Math.min(config.top_n, documents.length)
      : Math.min(3, documents.length)
  const returnDocuments = config.return_documents !== false

  log('info', `Rerank ${documents.length} 段文档（top_n=${topN}）· ${model} @ ${baseUrl}`)
  const ranking = await rerankDocuments(
    {
      base_url: baseUrl,
      api_key: apiKey,
      model,
      timeout_seconds: typeof config.timeout_seconds === 'number' ? config.timeout_seconds : modelConfig.timeout_seconds,
    },
    { query: query.trim(), documents, topN, returnDocuments },
  )
  return { ranking }
}
