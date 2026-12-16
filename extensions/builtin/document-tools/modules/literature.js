'use strict'

function abstract(index) {
  const words = []
  for (const [word, positions] of Object.entries(index ?? {})) {
    if (!Array.isArray(positions)) continue
    for (const i of positions) {
      if (Number.isInteger(i) && i >= 0 && i < 600) words[i] = word
    }
  }
  const text = words.join(' ').replace(/\s+/g, ' ').trim()
  return text.length > 2600 ? text.slice(0, 2600) + '…' : text
}

async function search(query) {
  const url = new URL('https://api.openalex.org/works')
  url.search = new URLSearchParams({
    search: query, filter: 'has_abstract:true,is_retracted:false',
    select: 'id,title,publication_year,abstract_inverted_index', per_page: '6',
  })
  let results
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(18000) })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    results = (await response.json()).results
  } catch (error) {
    throw new Error('OpenAlex 检索失败，未生成方案。请检查网络或稍后重试：' + error.message)
  }
  const papers = []
  for (const work of results ?? []) {
    if (!/^https:\/\/openalex\.org\/W\d+$/.test(work.id) || !work.title) continue
    const summary = abstract(work.abstract_inverted_index)
    if (summary.length < 60 || papers.some(item => item.url === work.id)) continue
    papers.push({ number: papers.length + 1, title: work.title, year: work.publication_year, url: work.id, summary })
    if (papers.length === 4) break
  }
  if (!papers.length) throw new Error('未检索到可引用的文献摘要，未生成方案。请重试并换用更简短的英文关键词。')
  return papers
}

module.exports = async function literature({ inputs, interact, log }) {
  const analysis = inputs.analysis?.[0]?.value?.trim()
  if (!analysis) throw new Error('缺少初步结论。')
  const match = analysis.match(/^检索词[：:][ \t]*(.{2,100})$/m)
  const decision = await interact({
    title: '确认公开检索词',
    description: '只将下方关键词发给 OpenAlex 检索论文摘要。可改写，勿含姓名、内部项目或密钥。',
    fields: [{ id: 'query', label: '检索词（建议英文）', type: 'text', default: match?.[1]?.trim() ?? '', max_length: 100 }],
    submit_label: '联网检索', allow_cancel: true,
  }, { timeoutSeconds: 600 })
  const query = typeof decision?.query === 'string' ? decision.query.trim() : ''
  if (!/^[\p{L}\p{N} +.-]{2,100}$/u.test(query) || !/\p{L}/u.test(query)) {
    throw new Error('未发送检索请求。请使用 2–100 个字符的简短公开关键词。')
  }
  const papers = await search(query)
  log('info', 'OpenAlex 返回 ' + papers.length + ' 篇带摘要的文献。')
  return {
    evidence: JSON.stringify({ analysis, query, papers }),
    sources: { query, items: papers.map(({ number, title, year, url }) => ({ number, title, year, url })) },
  }
}
