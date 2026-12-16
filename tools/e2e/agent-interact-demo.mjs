// Phase 3 Agent 节点内交互端到端验证：Agent 运行器在节点执行中调用 interact()，
// 运行挂起等待人工决策，决策后继续执行并产出下游报告（全程由注册包实现，核心零修改）。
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

const created = await api('/workflows', {
  method: 'POST',
  body: { name: `Phase3 Agent 交互演示 ${Date.now()}`, description: 'constant → agent_echo(confirm) → report' },
})
const workflow = created.workflow
const document = {
  ...workflow,
  name: `${workflow.name}（Agent 节点内交互）`,
  description: 'Phase 3 演示：Agent 运行器在节点内请求人工确认，运行挂起后继续并写入报告。',
  nodes: [
    {
      id: 'text',
      type: 'module',
      label: '文本常量',
      position: { x: 80, y: 160 },
      config: { value: 'Agent 节点内交互测试文本' },
      module: 'kemo.builtin.text-tools/constant',
    },
    {
      id: 'agent',
      type: 'module',
      label: '确认型 Agent',
      position: { x: 360, y: 160 },
      config: {
        confirm: true,
        title: '是否允许该 Agent 继续？',
        description: 'Phase 3 Agent 节点内交互：由 Agent 运行器在节点执行过程中发起。',
      },
      module: 'kemo.builtin.text-tools/agent_echo',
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
    { id: 'e_text_agent', source_node: 'text', source_port: 'text', target_node: 'agent', target_port: 'text_in', kind: 'data' },
    { id: 'e_agent_report', source_node: 'agent', source_port: 'summary', target_node: 'report', target_port: 'text_in', kind: 'data' },
  ],
}
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'PUT', body: document })
const validation = await api(`/workflows/${encodeURIComponent(workflow.id)}/validate`, { method: 'POST', body: {} })
if (!validation.valid) throw new Error(`校验失败：${JSON.stringify(validation.problems)}`)
console.log('workflow validated:', validation.valid)

async function runWithDecision(approved, label) {
  const run = await api(`/workflows/${encodeURIComponent(workflow.id)}/runs`, { method: 'POST', body: {} })
  let seq = 0
  const events = []
  let interaction = null
  let runState = 'created'
  for (let attempt = 0; attempt < 160; attempt += 1) {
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
  if (!interaction) throw new Error(`[${label}] Agent 未进入交互，最终状态 ${runState}`)
  if (runState !== 'waiting_interaction') throw new Error(`[${label}] 挂起状态应为 waiting_interaction，实际 ${runState}`)
  const nodesWaiting = await api(`/runs/${encodeURIComponent(run.run_id)}/nodes`)
  if (!nodesWaiting.nodes.some((node) => node.state === 'waiting_interaction')) {
    throw new Error(`[${label}] 没有等待交互的节点：${JSON.stringify(nodesWaiting.nodes)}`)
  }
  if (!interaction.schema || interaction.schema.title !== '是否允许该 Agent 继续？') {
    throw new Error(`[${label}] 交互标题不符：${JSON.stringify(interaction.schema)}`)
  }
  console.log(`[${label}] waiting_interaction:`, interaction.interaction_id, '·', interaction.schema.title)
  await api(`/runs/${encodeURIComponent(run.run_id)}/interactions/${encodeURIComponent(interaction.interaction_id)}`, {
    method: 'POST',
    body: { decision: { approved, values: { approve: approved } } },
  })
  console.log(`[${label}] decision submitted:`, approved)
  for (let attempt = 0; attempt < 160; attempt += 1) {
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
  if (runState !== 'succeeded') throw new Error(`[${label}] 决策后运行未成功：${runState}`)
  // 状态与事件分属不同请求；看到终态后继续追平最后一页，避免把尚未读到的 run.finished 判为缺失。
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const page = await api(`/runs/${encodeURIComponent(run.run_id)}/events?since_seq=${seq}&limit=500`)
    if (page.events.length > 0) {
      events.push(...page.events)
      seq = page.last_seq
    }
    if (!page.has_more) break
  }
  const types = new Set(events.map((event) => event.type))
  for (const expected of ['node.interaction_requested', 'node.interaction_resolved', 'node.succeeded', 'run.finished']) {
    if (!types.has(expected)) throw new Error(`[${label}] 缺少事件类型 ${expected}`)
  }
  const nodes = await api(`/runs/${encodeURIComponent(run.run_id)}/nodes`)
  const agentNode = nodes.nodes.find((node) => node.node_id === 'agent')
  const outputs = agentNode && agentNode.outputs ? JSON.stringify(agentNode.outputs) : ''
  const expectedText = approved ? '已确认' : '已驳回'
  if (!outputs.includes(expectedText)) throw new Error(`[${label}] Agent 输出应包含 ${expectedText}：${outputs}`)
  const artifacts = events.filter((event) => event.type === 'node.artifact')
  if (artifacts.length < 1) throw new Error(`[${label}] 缺少下游产物`)
  console.log(`[${label}] run succeeded, artifact=${JSON.stringify(artifacts[0].payload).slice(0, 120)}`)
}

await runWithDecision(true, 'approve')
await runWithDecision(false, 'reject')
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'DELETE' })
console.log('PHASE3 agent-interact demo OK')
