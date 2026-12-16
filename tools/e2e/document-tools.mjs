// 无密钥、离线：检索前的确认、检索失败与来源编号校验。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import convert from '../../extensions/builtin/document-tools/modules/word-markdown.js'
import literature from '../../extensions/builtin/document-tools/modules/literature.js'
import proposal from '../../extensions/builtin/document-tools/modules/proposal.js'

const value = v => [{ value: v }]
const inputs = { analysis: value('内部文件不能外传\n检索词：memory retention') }
const log = () => {}

test('Word 输入拒绝旧格式、缺失的资产和超大文件，不读取用户提供的路径', () => {
  const run = (file_name, asset) => convert({
    inputs: { source: value({ file_name, asset_id: 'test', path: 'untrusted' }) },
    context: { assets: { test: asset } },
  })
  assert.throws(() => run('旧文件.doc'), /docx/)
  assert.throws(() => run('缺失.docx'), /未提供/)
  assert.throws(() => run('过大.docx', { size_bytes: 17 * 1024 * 1024, path: 'unread' }), /16 MiB/)
})

test('等待确认，只发送最后确认的关键词；导出校验引用范围', async t => {
  const title = 'A study of memory'
  const work = {
    id: 'https://openalex.org/W123', title, publication_year: 2024,
    abstract_inverted_index: { retained: [1, 4], 'Participants': [0], 'more words after spaced practice.': [2, 5] },
  }
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.origin, 'https://api.openalex.org')
    assert.equal(url.searchParams.get('search'), 'spaced learning')
    assert.ok(!decodeURIComponent(url.href).includes('内部'))
    return Response.json({ results: [work, work] })
  })
  const interact = async schema => {
    assert.equal(fetch.mock.callCount(), 0)
    assert.equal(schema.fields[0].default, 'memory retention')
    return { query: 'spaced learning' }
  }
  const { evidence, sources } = await literature({ inputs, interact, log })
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(sources.items.length, 1)
  assert.equal(sources.items[0].url, work.id)
  assert.ok(JSON.parse(evidence).papers[0].summary.startsWith('Participants retained'))
  for (const text of ['没有引用', '编号越界 [2]']) {
    assert.throws(() => proposal({ inputs: { text: value(text), sources: value(sources) } }), /文献编号/)
  }
})

test('不确认、非法输入、无摘要和网络失败均不产生核查材料', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [] }))
  const run = query => literature({ inputs, log, interact: async () => ({ query }) })
  for (const query of [undefined, '', 'a@example.com', 'https://example.org']) {
    await assert.rejects(run(query), /未发送/)
  }
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(run('memory'), /未检索到/)
  fetch.mock.mockImplementation(async () => new Response('', { status: 429 }))
  await assert.rejects(run('memory'), /检索失败.*429/)
})
