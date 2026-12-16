'use strict'

const markdown = require('./markdown')

module.exports = function proposal({ inputs, context }) {
  const text = inputs.text?.[0]?.value?.trim()
  const sources = inputs.sources?.[0]?.value
  if (!text || !sources?.items?.length) throw new Error('缺少方案或检索来源。')
  const references = sources.items.map(({ number, title, year, url }, i) => {
    if (number !== i + 1 || !/^https:\/\/openalex\.org\/W\d+$/.test(url)) throw new Error('文献来源不合法。')
    const label = String(title).replace(/[\r\n<>\\[\]*_`]/g, ' ').trim()
    return '- [' + number + '] ' + label + (Number.isInteger(year) ? '（' + year + '）' : '') + ' <' + url + '>'
  })
  const citations = [...text.matchAll(/\[(\d+)\]/g)]
  if (!citations.length || citations.some(([, n]) => Number(n) < 1 || Number(n) > references.length)) {
    throw new Error('模型未正确标注文献编号，请查看模型输出，不导出无依据的方案。')
  }
  const body = [text, '## 检索记录', 'OpenAlex · 仅依据摘要，未核对全文。检索词：' + sources.query,
    references.join('\n')].join('\n\n')
  return { file: markdown(context, '新方案.md', body) }
}
