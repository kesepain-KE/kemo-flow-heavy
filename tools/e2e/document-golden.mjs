// 从真实 docx 字节开始。只替换模型上游：Pandoc、CLI、工具、运行时、CAS 和 SQLite 都实际执行。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import path from 'node:path'
import { sandbox } from './support/base.mjs'
import { startHost } from './support/host.mjs'
import { client, node, edge, until } from './support/workflow.mjs'
import { sendStream } from './support/stream.mjs'

const marker = randomUUID().split('-')[0]
const docx = execFileSync('pandoc', ['-f', 'markdown', '-t', 'docx', '-o', '-'], {
  input: '# 对照试验\n\n批次 ' + marker + '，观察组比基准组多完成 7 项。\n', windowsHide: true,
})
const model = 'golden-offline'
const key = randomUUID()
const analysis = '初步结论：观察组领先。'
const note = '核查原始记录 ' + marker + '：差值为 7 项。'
const checked = '核查结果：' + marker + ' 的差值确认为 7 项。'
const proposal = '# 新方案\n\n基于 ' + marker + ' 的 7 项差异，增加一轮交叉验证。'
const script = [
  { name: 'write', args: { path: 'analysis.md', content: note }, input: [marker, '多完成 7 项'], text: analysis },
  { name: 'Read', args: { file_path: 'reference.md' }, input: [analysis, 'reference.md'], text: checked },
  { name: 'write', args: { path: 'proposal.md', content: proposal }, input: [checked], text: '已交付方案' },
]
let calls = 0
let fault
const gateway = createServer(async (req, res) => {
  try {
    assert.equal(req.headers.authorization, 'Bearer ' + key)
    assert.equal(req.headers['x-kemo-protocol-version'], '2.0')
    if (req.url === '/model/models') return res.end(JSON.stringify({ protocol_version: '2.0', data: [{ id: model, task: 'llm' }] }))
    assert.equal(req.url, '/model/responses')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const step = script[Math.floor(calls / 2)]
    const followup = calls++ % 2 === 1
    assert.ok(step, '不应多次推理')
    assert.equal(body.model, model)
    assert.ok(body.tools.some(t => t.name === step.name))
    const messages = JSON.stringify(body.input.filter(i => i.type === 'message' && i.role === 'user'))
    for (const expected of step.input) assert.ok(messages.includes(expected), '缺少上游输入：' + expected)
    if (followup) {
      const result = body.input.find(i => i.type === 'tool_result' && i.name === step.name)
      assert.equal(result?.is_error, false)
      if (step.name === 'Read') assert.ok(JSON.stringify(result.content).includes(note), '必须读到上游文件正文')
    }
    const output = followup
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: step.text }] }]
      : [{ type: 'tool_call', id: 'call_' + calls, call_id: 'callid_' + calls, name: step.name, arguments: step.args }]
    sendStream(res, { object: 'kemo.response', request_id: body.request_id, model,
      status: followup ? 'completed' : 'requires_action', output }, followup ? [step.text] : [])
  } catch (err) {
    fault ??= err
    res.writeHead(400).end('{}')
  }
})
const data = path.join(sandbox, 'documents')
let host
try {
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  host = await startHost(data)
  let c = client(host.base)
  const upload = await fetch(host.base + '/api/assets?file_name=trial.docx', { method: 'POST', body: docx,
    headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } })
  assert.equal(upload.status, 201)
  const { asset } = await upload.json()
  const agent = (id, agent, output_file) => node(id, 'kemo-gateway/gateway_agent',
    { agent, model, delivery: output_file ? 'named' : 'text', output_file })
  const { route, revision } = await c.save('文档研读 · 离线黄金工作流', [
    node('source', 'media-tools/asset_input', { asset_id: asset.asset_id, file_name: asset.file_name,
      mime_type: asset.mime_type, size_bytes: asset.size_bytes }),
    node('markdown', 'document-tools/word_markdown'), agent('analyse', 'Pi', 'analysis.md'),
    agent('review', 'Claude Code'), agent('propose', 'Pi', 'proposal.md'), node('report', 'text-tools/report'),
  ], [edge('source', 'file', 'markdown', 'source'), edge('markdown', 'text', 'analyse', 'text_in'),
    edge('analyse', 'text', 'review', 'text_in'), edge('analyse', 'file', 'review', 'source'),
    edge('review', 'text', 'propose', 'text_in'), edge('propose', 'text', 'report', 'text_in')])
  const request = { revision, gateway: { base_url: 'http://127.0.0.1:' + gateway.address().port, api_key: key } }
  const { run_id: id } = await c.api(route + '/runs', request)
  const approved = new Set()
  await until(async () => {
    if (fault) throw fault
    const run = await c.api('runs/' + id)
    if (run.state === 'succeeded') return c.state(id, 'succeeded')
    assert.ok(['created', 'running', 'waiting_interaction'].includes(run.state), JSON.stringify(run.error))
    for (const event of await c.events(id)) {
      if (event.type !== 'node.interaction_requested' || approved.has(event.node_id)) continue
      assert.equal(event.node_id, ['analyse', 'review', 'propose'][approved.size])
      assert.equal(event.payload.schema.fields[0].type, 'approve_reject')
      approved.add(event.node_id)
      await c.api('runs/' + id + '/interactions/' + event.payload.interaction_id, { decision: { approved: true } })
    }
  }, '三次授权和文档交付', 90000)
  assert.equal(approved.size, 3)
  assert.equal(calls, 6)
  const events = await c.events(id)
  assert.ok(!JSON.stringify(events).includes(key))
  const documents = events.filter(e => e.type === 'node.artifact' && ['markdown', 'analyse', 'propose'].includes(e.node_id))
  assert.deepEqual(documents.map(e => e.payload.file_name), ['原文.md', 'analysis.md', 'proposal.md'])
  const report = events.find(e => e.type === 'node.artifact' && e.node_id === 'report')
  assert.match(report.payload.file_name, /^proposal \(\d{4}-\d\d-\d\d \d\d-\d\d-\d\d-\d{3}\)\.md$/)
  assert.ok((await c.download(report)).toString().includes('已交付方案'))
  const original = (await c.download(documents[0])).toString()
  assert.match(original, /# 对照试验/)
  assert.ok(original.includes(marker))
  assert.equal((await c.download(documents[1])).toString().trim(), note)
  assert.equal((await c.download(documents[2])).toString().trim(), proposal)
  console.log('PASS Word → Markdown → Pi 写分析 → Claude Code 读取并核查 → Pi 交付方案')
  await host.stop()
  host = await startHost(data)
  c = client(host.base)
  const persisted = await c.events(id)
  assert.deepEqual(persisted.filter(e => documents.some(d => d.seq === e.seq)), documents)
  assert.equal((await c.download(documents[2])).toString().trim(), proposal)
  const resumed = await c.api('runs/' + id + '/resume', request)
  await c.state(resumed.run_id, 'succeeded')
  assert.ok(!(await c.events(resumed.run_id)).some(e => ['node.started', 'node.artifact'].includes(e.type)))
  assert.equal(calls, 6)
  console.log('PASS 宿主重启后按交付事件回读，恢复成功且无重复推理和交付')
} finally {
  await host?.stop()
  gateway.close()
}
