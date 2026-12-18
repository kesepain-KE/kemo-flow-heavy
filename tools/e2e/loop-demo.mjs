// KEMO-FLOW-HEAVY Phase 1 有界回环演示：
// 创建独立夹具工作流 → 触发超过 max_iterations 的回环（预期失败且事件完整）→
// 路由键不匹配时正常结束 → 删除夹具。
import process from 'node:process'

import { base as BASE } from './support/base.mjs'

const api = async (method, path, body) => {
  const response = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  if (!response.ok) throw new Error(`${method} ${path} ${response.status}: ${text.slice(0, 500)}`)
  return json
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const node = (id, moduleId, label, x, y, config = {}) => ({
  id,
  type: 'module',
  label,
  position: { x, y },
  config,
  module: `kemo.builtin.text-tools/${moduleId}`,
})

let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}

async function runAndCollect(id) {
  const started = await api('POST', `/workflows/${id}/runs`, {})
  const runId = started.run_id
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await sleep(120)
    const detail = await api('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      const events = (await api('GET', `/runs/${runId}/events`)).events
      // 状态改变、run.finished 和最终错误入库是三个观察点；不能在第一个终态响应上提前断言。
      if (!events.some(event => event.type === 'run.finished')) continue
      if (detail.state === 'failed' && !detail.error) continue
      return { runId, detail, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

const created = await api('POST', '/workflows', { name: 'Phase1 有界回环演示', description: 'bounded loop demo' })
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const extensions = (await api('GET', '/extensions')).extensions
  check(
    '内置包提供回环闸门模块',
    extensions.modules.some((module) => module.ref === 'kemo.builtin.text-tools/loop_gate'),
    `${extensions.modules.length} 个模块`,
  )

  const document = {
    schema_version: 1,
    id,
    name: 'Phase1 有界回环演示',
    description: 'bounded loop demo',
    revision: created.workflow.revision,
    nodes: [
      node('seed', 'constant', '种子文本', 0, 0, { value: 'loop demo' }),
      node('upper', 'upper', '文本大写', 260, 0),
      node('gate', 'loop_gate', '回环闸门', 520, 0, { route: 'retry' }),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'upper', target_port: 'text_in' },
      { id: 'e2', kind: 'data', source: 'upper', source_port: 'text', target: 'gate', target_port: 'text_in' },
      {
        id: 'c1',
        kind: 'control',
        source: 'gate',
        source_port: 'route',
        target: 'upper',
        target_port: 'control',
        label: 'retry',
        loop: { max_iterations: 2 },
      },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate loop edge', validation.valid, JSON.stringify(validation.problems ?? []))

  const overBudget = await runAndCollect(id)
  const events = overBudget.events
  const iterations = events.filter((event) => event.type === 'loop.iteration')
  const attempts = events
    .filter((event) => event.type === 'node.started' && event.node_id === 'upper')
    .map((event) => event.payload?.attempt)
  const identities = events.filter(e => e.type === 'node.started' && e.node_id === 'upper').map(e => e.payload.operation_id)
  check('回环三次派发使用独立操作身份', identities.every(Boolean) && new Set(identities).size === 3)
  const budget = events.find((event) => event.type === 'budget.exceeded')

  check('超过预算时运行失败', overBudget.detail.state === 'failed', overBudget.detail.state)
  check(
    '错误码为 LOOP_BUDGET_EXCEEDED',
    overBudget.detail.error?.code === 'LOOP_BUDGET_EXCEEDED' &&
      events.some(event => event.type === 'run.finished' && event.payload?.error?.code === 'LOOP_BUDGET_EXCEEDED'),
    JSON.stringify(overBudget.detail.error ?? {}),
  )
  check('记录 2 次回环迭代', iterations.length === 2, JSON.stringify(iterations.map((event) => event.payload)))
  check('回环体每次重跑 attempt 递增', JSON.stringify(attempts) === JSON.stringify([1, 2, 3]), JSON.stringify(attempts))
  check(
    '发出 budget.exceeded 事件',
    Boolean(budget) && budget.payload?.limit === 2 && budget.payload?.used === 2,
    JSON.stringify(budget?.payload ?? {}),
  )
  check(
    '回环迭代事件带作用域',
    iterations[0]?.payload?.scope?.length === 1 && iterations[0]?.payload?.scope?.[0] === 'upper',
    JSON.stringify(iterations[0]?.payload ?? {}),
  )

  // 路由键不匹配控制边时，不触发回环，运行正常结束。
  const current = await api('GET', `/workflows/${id}`)
  const relaxed = current.workflow
  relaxed.nodes.find((item) => item.id === 'gate').config.route = 'continue'
  await api('PUT', `/workflows/${id}`, relaxed)
  const noLoop = await runAndCollect(id)
  check('路由键不匹配时不回环', noLoop.detail.state === 'succeeded', noLoop.detail.state)
  check(
    '不匹配时无回环事件',
    noLoop.events.every((event) => event.type !== 'loop.iteration' && event.type !== 'budget.exceeded'),
    `${noLoop.events.length} 个事件`,
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'LOOP DEMO FAILED' : 'LOOP DEMO OK')
process.exit(failed ? 1 : 0)
