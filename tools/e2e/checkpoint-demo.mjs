// Phase 1 检查点恢复端到端验证：
// 运行 → 等待人工交互 → 取消 → 从检查点恢复 → 已完成节点不重跑 → 完成决策 → 成功并产出。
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
  if (!options.expectError && !response.ok) {
    throw new Error(`${options.method ?? 'GET'} ${path} → ${response.status}: ${text}`)
  }
  return { status: response.status, payload, text }
}

let passed = 0
const check = (name, ok, detail = '') => {
  if (!ok) throw new Error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
  passed += 1
  console.log(`  PASS ${name}${detail ? `（${detail}）` : ''}`)
}

async function fetchEvents(runId, sinceSeq) {
  const page = await api(`/runs/${encodeURIComponent(runId)}/events?since_seq=${sinceSeq}&limit=1000`)
  return page.payload
}

async function waitFor(predicate, description, attempts = 160) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await predicate()
    if (result) return result
    await wait(250)
  }
  throw new Error(`等待超时：${description}`)
}

const name = `Phase1 检查点恢复 ${Date.now()}`
const created = await api('/workflows', { method: 'POST', body: { name, description: 'cancel → resume 演示' } })
const workflow = created.payload.workflow
const document = {
  ...workflow,
  description: '检查点恢复演示：文本常量 → 人工审批 → 文本报告。取消后从检查点恢复，已完成节点不重跑。',
  nodes: [
    {
      id: 'text',
      type: 'module',
      label: '文本常量',
      position: { x: 80, y: 160 },
      config: { value: '检查点恢复：已完成节点不应重跑' },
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
const validation = (await api(`/workflows/${encodeURIComponent(workflow.id)}/validate`, { method: 'POST', body: {} })).payload
check('工作流校验通过', validation.valid, `${validation.node_count} nodes`)

// 1) 运行并等待人工交互。
const run = (await api(`/workflows/${encodeURIComponent(workflow.id)}/runs`, { method: 'POST', body: {} })).payload
console.log('parent run:', run.run_id)
const parentEvents = []
let parentSeq = 0
const parentInteraction = await waitFor(async () => {
  const page = await fetchEvents(run.run_id, parentSeq)
  parentSeq = page.last_seq
  parentEvents.push(...page.events)
  const event = page.events.find((item) => item.type === 'node.interaction_requested')
  return event ? event.payload : null
}, '父运行进入人工交互')
check('父运行进入 waiting_interaction', Boolean(parentInteraction.interaction_id))
const parentRecord = (await api(`/runs/${encodeURIComponent(run.run_id)}`)).payload
check('交互期间 run.state=waiting_interaction', parentRecord.state === 'waiting_interaction', parentRecord.state)

// 2) 运行中不允许恢复。
const activeResume = await api(`/runs/${encodeURIComponent(run.run_id)}/resume`, {
  method: 'POST',
  body: {},
  expectError: true,
})
check('运行中恢复被拒绝（409）', activeResume.status === 409, `status=${activeResume.status}`)

// 3) 取消父运行。
await api(`/runs/${encodeURIComponent(run.run_id)}/cancel`, { method: 'POST', body: {} })
const cancelled = await waitFor(async () => {
  const record = (await api(`/runs/${encodeURIComponent(run.run_id)}`)).payload
  return ['cancelled', 'failed', 'succeeded'].includes(record.state) ? record : null
}, '父运行取消')
check('父运行已取消', cancelled.state === 'cancelled', cancelled.state)
const parentNodes = (await api(`/runs/${encodeURIComponent(run.run_id)}/nodes`)).payload.nodes
const parentText = parentNodes.find((node) => node.node_id === 'text')
check('取消前已完成 text 节点', parentText?.state === 'succeeded', JSON.stringify(parentNodes.map((n) => `${n.node_id}:${n.state}`)))

// 4) 从检查点恢复。
const resumed = (await api(`/runs/${encodeURIComponent(run.run_id)}/resume`, { method: 'POST', body: {} })).payload
console.log('resumed run:', resumed.run_id, '← parent', resumed.parent_run_id)
check('恢复创建新 run 并记录父 run', resumed.run_id !== run.run_id && resumed.parent_run_id === run.run_id)
check('恢复响应 trigger=resume', resumed.trigger === 'resume')

const resumedEvents = []
let resumedSeq = 0
const createdEvent = await waitFor(async () => {
  const page = await fetchEvents(resumed.run_id, resumedSeq)
  resumedSeq = page.last_seq
  resumedEvents.push(...page.events)
  return page.events.find((item) => item.type === 'run.created') ?? null
}, '恢复运行 run.created')
check('run.created 标记 trigger=resume', createdEvent.payload.trigger === 'resume')
check(
  'run.created 携带已恢复节点',
  Array.isArray(createdEvent.payload.resumed_nodes) && createdEvent.payload.resumed_nodes.includes('text'),
  JSON.stringify(createdEvent.payload.resumed_nodes ?? []),
)

const resumedNodes = (await api(`/runs/${encodeURIComponent(resumed.run_id)}/nodes`)).payload.nodes
check(
  '恢复运行的记录包含继承的 text 节点',
  resumedNodes.some((node) => node.node_id === 'text' && node.state === 'succeeded'),
  JSON.stringify(resumedNodes.map((n) => `${n.node_id}:${n.state}`)),
)

const resumedInteraction = await waitFor(async () => {
  const page = await fetchEvents(resumed.run_id, resumedSeq)
  resumedSeq = page.last_seq
  resumedEvents.push(...page.events)
  const event = page.events.find((item) => item.type === 'node.interaction_requested')
  return event ? event.payload : null
}, '恢复运行进入人工交互')
check('恢复运行重新挂起人工交互', Boolean(resumedInteraction.interaction_id))
check(
  '已完成节点未重新启动（无 text 的 node.started）',
  !resumedEvents.some((event) => event.type === 'node.started' && event.node_id === 'text'),
)
check(
  '恢复后只重跑未完成节点（approve 重新启动）',
  resumedEvents.some((event) => event.type === 'node.started' && event.node_id === 'approve'),
)

await api(`/runs/${encodeURIComponent(resumed.run_id)}/interactions/${encodeURIComponent(resumedInteraction.interaction_id)}`, {
  method: 'POST',
  body: { decision: { approved: true } },
})
console.log('decision submitted on resumed run: approved')

const finalRecord = await waitFor(async () => {
  const page = await fetchEvents(resumed.run_id, resumedSeq)
  resumedSeq = page.last_seq
  resumedEvents.push(...page.events)
  const record = (await api(`/runs/${encodeURIComponent(resumed.run_id)}`)).payload
  return ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(record.state) ? record : null
}, '恢复运行结束')
check('恢复运行成功', finalRecord.state === 'succeeded', finalRecord.state)
const artifacts = resumedEvents.filter((event) => event.type === 'node.artifact')
check('恢复运行产出产物', artifacts.length >= 1, artifacts[0] ? JSON.stringify(artifacts[0].payload) : '')
console.log('event types:', [...new Set(resumedEvents.map((event) => event.type))].join(','))
console.log('CHECKPOINT RESUME DEMO OK')

await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'DELETE' })
console.log('fixture workflow deleted')
console.log(`\n${passed} checks passed`)
