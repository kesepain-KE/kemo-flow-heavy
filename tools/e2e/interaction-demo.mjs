// Phase 1 人工交互端到端验证：创建工作流 → 运行 → 挂起 → 决策 → 产物。
import { base as hostBase } from './support/base.mjs'
const BASE = hostBase + '/api'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  const payload = text ? JSON.parse(text) : null
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path} → ${response.status}: ${text}`)
  return payload
}

const name = `Phase1 人工交互演示 ${Date.now()}`
const created = await api('/workflows', { method: 'POST', body: { name, description: 'constant → approve → report' } })
const workflow = created.workflow
const document = {
  ...workflow,
  description: 'Phase 1 人工交互演示：常量文本经人工审批后写入报告。',
  nodes: [
    {
      id: 'text',
      type: 'module',
      label: '文本常量',
      position: { x: 80, y: 160 },
      config: { value: '请审批：KEMO-FLOW-HEAVY Phase 1' },
      module: 'kemo.builtin.text-tools/constant',
    },
    {
      id: 'approve',
      type: 'module',
      label: '人工审批',
      position: { x: 360, y: 160 },
      config: {},
      module: 'kemo.builtin.text-tools/approve',
    },
    {
      id: 'report',
      type: 'module',
      label: '文本报告',
      position: { x: 640, y: 160 },
      config: {},
      module: 'kemo.builtin.text-tools/report',
    },
  ],
  edges: [
    {
      id: 'edge_text_approve',
      source_node: 'text',
      source_port: 'text',
      target_node: 'approve',
      target_port: 'text_in',
      kind: 'data',
    },
    {
      id: 'edge_approve_report',
      source_node: 'approve',
      source_port: 'text_out',
      target_node: 'report',
      target_port: 'text_in',
      kind: 'data',
    },
  ],
}
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'PUT', body: document })
const validation = await api(`/workflows/${encodeURIComponent(workflow.id)}/validate`, { method: 'POST', body: {} })
if (!validation.valid) throw new Error(`校验失败：${validation.problems.join('；')}`)
console.log('validate ok:', validation.node_count, 'nodes')

const run = await api(`/workflows/${encodeURIComponent(workflow.id)}/runs`, { method: 'POST', body: {} })
console.log('run:', run.run_id)

let events = []
let seq = 0
let interaction = null
let runState = 'created'
for (let attempt = 0; attempt < 120; attempt += 1) {
  const page = await api(`/runs/${encodeURIComponent(run.run_id)}/events?since_seq=${seq}&limit=500`)
  if (page.events.length > 0) {
    events.push(...page.events)
    seq = page.last_seq
    for (const event of page.events) {
      if (event.type === 'node.interaction_requested') interaction = event.payload
    }
  }
  const record = await api(`/runs/${encodeURIComponent(run.run_id)}`)
  runState = record.state
  if (interaction) break
  if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(runState)) break
  await wait(250)
}
if (!interaction) throw new Error(`未进入 waiting_interaction，最终状态 ${runState}；事件：${events.map((e) => e.type).join(',')}`)
console.log('waiting_interaction:', interaction.interaction_id, '·', interaction.schema.title)
console.log('run state while waiting:', (await api(`/runs/${encodeURIComponent(run.run_id)}`)).state)
const nodesWhileWaiting = await api(`/runs/${encodeURIComponent(run.run_id)}/nodes`)
console.log('node states while waiting:', nodesWhileWaiting.nodes.map((node) => `${node.node_id}:${node.state}`).join(' '))

await api(`/runs/${encodeURIComponent(run.run_id)}/interactions/${encodeURIComponent(interaction.interaction_id)}`, {
  method: 'POST',
  body: { decision: { approved: true, values: { approve: true } } },
})
console.log('decision submitted: approved')

for (let attempt = 0; attempt < 120; attempt += 1) {
  await wait(250)
  const page = await api(`/runs/${encodeURIComponent(run.run_id)}/events?since_seq=${seq}&limit=500`)
  if (page.events.length > 0) {
    events.push(...page.events)
    seq = page.last_seq
  }
  const record = await api(`/runs/${encodeURIComponent(run.run_id)}`)
  runState = record.state
  if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(runState)) break
}
console.log('final run state:', runState)
const finalNodes = await api(`/runs/${encodeURIComponent(run.run_id)}/nodes`)
for (const node of finalNodes.nodes) {
  const outputs = node.outputs ? JSON.stringify(node.outputs) : ''
  console.log(`node ${node.node_id} ${node.state} ${outputs.slice(0, 140)}`)
}
const artifacts = events.filter((event) => event.type === 'node.artifact')
console.log('artifact events:', artifacts.length, artifacts[0] ? JSON.stringify(artifacts[0].payload) : '')
const types = [...new Set(events.map((event) => event.type))]
console.log('event types:', types.join(','))
if (runState !== 'succeeded') throw new Error(`运行未成功：${runState}`)
if (!artifacts.length) throw new Error('没有 artifact 事件')
console.log('PHASE1 interaction demo OK')

await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'DELETE' })
console.log('fixture workflow deleted')
