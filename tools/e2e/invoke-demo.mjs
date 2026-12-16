// Phase 3 程序化工作流调用端到端验证：
// 1) POST /api/workflows/{id}/invoke 同步等待运行结束后返回终态与节点输出；
// 2) 交互型工作流挂起时提前返回 waiting_interaction + interaction，可直接提交决策完成调用；
// 3) 不存在的工作流返回 404。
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
  if (!response.ok) {
    const error = new Error(`${options.method ?? 'GET'} ${path} → ${response.status}`)
    error.status = response.status
    error.payload = payload
    throw error
  }
  return payload
}

async function createWorkflow(name, description, nodes, edges) {
  const created = await api('/workflows', { method: 'POST', body: { name, description } })
  const workflow = created.workflow
  const document = { ...workflow, nodes, edges }
  await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'PUT', body: document })
  const validation = await api(`/workflows/${encodeURIComponent(workflow.id)}/validate`, { method: 'POST', body: {} })
  if (!validation.valid) throw new Error(`校验失败：${JSON.stringify(validation.problems)}`)
  return workflow
}

const suffix = Date.now()
const simple = await createWorkflow(
  `Phase3 程序化调用演示 ${suffix}`,
  'constant → upper → report（invoke 同步等待）',
  [
    { id: 'text', type: 'module', label: '文本常量', position: { x: 80, y: 160 }, config: { value: 'kemo invoke' }, module: 'kemo.builtin.text-tools/constant' },
    { id: 'upper', type: 'module', label: '转大写', position: { x: 360, y: 160 }, config: {}, module: 'kemo.builtin.text-tools/upper' },
    { id: 'report', type: 'module', label: '文本报告', position: { x: 640, y: 160 }, config: {}, module: 'kemo.builtin.text-tools/report' },
  ],
  [
    { id: 'e1', source_node: 'text', source_port: 'text', target_node: 'upper', target_port: 'text_in', kind: 'data' },
    { id: 'e2', source_node: 'upper', source_port: 'text', target_node: 'report', target_port: 'text_in', kind: 'data' },
  ],
)
console.log('simple workflow:', simple.id)

const invocation = await api(`/workflows/${encodeURIComponent(simple.id)}/invoke`, { method: 'POST', body: { timeout_ms: 30000 } })
if (invocation.state !== 'succeeded') throw new Error(`invoke 未成功：${invocation.state} ${JSON.stringify(invocation.error)}`)
if (invocation.timed_out !== false) throw new Error('普通工作流不应超时')
if (invocation.waiting_interaction !== false) throw new Error('普通工作流不应等待交互')
if (!(invocation.duration_ms >= 0)) throw new Error('缺少 duration_ms')
if (!invocation.events_url || !invocation.events_url.includes(invocation.run_id)) throw new Error('缺少 events_url')
const nodeStates = invocation.nodes.map((node) => `${node.node_id}:${node.state}`).join(' ')
if (invocation.nodes.length !== 3) throw new Error(`节点数不符：${nodeStates}`)
if (invocation.nodes.some((node) => node.state !== 'succeeded')) throw new Error(`节点未全部成功：${nodeStates}`)
const upperNode = invocation.nodes.find((node) => node.node_id === 'upper')
const upperOutputs = upperNode && upperNode.outputs ? JSON.stringify(upperNode.outputs) : ''
if (!upperOutputs.includes('KEMO INVOKE')) throw new Error(`upper 输出不符：${upperOutputs}`)
console.log(`invoke succeeded in ${invocation.duration_ms}ms · nodes ${nodeStates}`)

const record = await api(`/runs/${encodeURIComponent(invocation.run_id)}`)
if (record.state !== 'succeeded') throw new Error(`运行记录状态不符：${record.state}`)
console.log('run record:', record.state, '· revision', record.workflow_revision)

// 交互型工作流：挂起时提前返回，并携带可提交的 interaction。
const interactive = await createWorkflow(
  `Phase3 程序化调用（交互） ${suffix}`,
  'constant → approve（invoke 在挂起时返回）',
  [
    { id: 'text', type: 'module', label: '文本常量', position: { x: 80, y: 160 }, config: { value: 'invoke 交互' }, module: 'kemo.builtin.text-tools/constant' },
    { id: 'approve', type: 'module', label: '人工审批', position: { x: 360, y: 160 }, config: {}, module: 'kemo.builtin.text-tools/approve' },
  ],
  [{ id: 'e1', source_node: 'text', source_port: 'text', target_node: 'approve', target_port: 'text_in', kind: 'data' }],
)
const pending = await api(`/workflows/${encodeURIComponent(interactive.id)}/invoke`, { method: 'POST', body: { timeout_ms: 30000 } })
if (pending.state !== 'waiting_interaction' || pending.waiting_interaction !== true) {
  throw new Error(`交互工作流应在挂起时返回：${JSON.stringify(pending)}`)
}
if (!pending.interaction || !pending.interaction.interaction_id) throw new Error('挂起结果缺少 interaction')
console.log('invoke paused at:', pending.state, '·', pending.interaction.interaction_id)
await api(`/runs/${encodeURIComponent(pending.run_id)}/interactions/${encodeURIComponent(pending.interaction.interaction_id)}`, {
  method: 'POST',
  body: { decision: { approved: true, values: { approve: true } } },
})
let interactiveState = ''
for (let attempt = 0; attempt < 120; attempt += 1) {
  await wait(250)
  interactiveState = (await api(`/runs/${encodeURIComponent(pending.run_id)}`)).state
  if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(interactiveState)) break
}
if (interactiveState !== 'succeeded') throw new Error(`交互决策后运行未成功：${interactiveState}`)
console.log('interactive decision resumed run:', interactiveState)

// 不存在的工作流 → 404。
try {
  await api('/workflows/wf-does-not-exist/invoke', { method: 'POST', body: {} })
  throw new Error('不存在的 workflow 应返回 404')
} catch (error) {
  if (error.status !== 404) throw new Error(`错误状态应为 404，实际 ${error.status}`)
  console.log('missing workflow →', error.status)
}

await api(`/workflows/${encodeURIComponent(simple.id)}`, { method: 'DELETE' })
await api(`/workflows/${encodeURIComponent(interactive.id)}`, { method: 'DELETE' })
console.log('PHASE3 invoke demo OK')
