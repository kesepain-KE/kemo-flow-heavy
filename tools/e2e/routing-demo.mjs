// KEMO-FLOW-HEAVY Phase 1 条件路由演示：
// 创建独立夹具工作流 → 路由 left/right/未知值各跑一次 → 校验跳过集合与产物 → 删除夹具。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动（自带 text-tools 注册包）。
import process from 'node:process'

const BASE = process.env.KEMO_E2E_BASE ?? 'http://127.0.0.1:8790'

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

const created = await api('POST', '/workflows', { name: 'Phase1 条件路由演示', description: 'control routing demo' })
const id = created.workflow.id
console.log(`workflow: ${id}`)

let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}

async function runWithRoute(route) {
  const current = await api('GET', `/workflows/${id}`)
  const document = current.workflow
  document.nodes.find((item) => item.id === 'router').config.route = route
  await api('PUT', `/workflows/${id}`, document)

  const started = await api('POST', `/workflows/${id}/runs`, {})
  const runId = started.run_id
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await sleep(120)
    const detail = await api('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      const events = (await api('GET', `/runs/${runId}/events`)).events
      const states = new Map()
      let controlSignal = null
      for (const event of events) {
        if (event.type === 'node.succeeded') states.set(event.node_id, 'succeeded')
        if (event.type === 'node.skipped') states.set(event.node_id, 'skipped')
        if (event.type === 'node.failed') states.set(event.node_id, 'failed')
        if (event.type === 'control.signal') controlSignal = event.payload
      }
      const byState = (value) =>
        [...states.entries()].filter(([, state]) => state === value).map(([nodeId]) => nodeId).sort()
      return {
        state: detail.state,
        skipped: byState('skipped'),
        succeeded: byState('succeeded'),
        controlSignal,
        artifacts: events.filter((event) => event.type === 'node.artifact').length,
        events: events.length,
      }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

try {
  const document = {
    schema_version: 1,
    id,
    name: 'Phase1 条件路由演示',
    description: 'control routing demo',
    revision: created.workflow.revision,
    nodes: [
      node('const', 'constant', '文本常量', 0, 0, { value: 'route demo' }),
      node('router', 'router', '条件路由', 260, 0, { route: 'left' }),
      node('upper', 'upper', '文本大写', 520, -100),
      node('lower', 'lower', '文本小写', 520, 100),
      node('report_l', 'report', '左侧报告', 780, -100),
      node('report_r', 'report', '右侧报告', 780, 100),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'const', source_port: 'text', target: 'upper', target_port: 'text_in' },
      { id: 'e2', kind: 'data', source: 'const', source_port: 'text', target: 'lower', target_port: 'text_in' },
      { id: 'c1', kind: 'control', source: 'router', source_port: 'route', target: 'upper', target_port: 'control', label: 'left' },
      { id: 'c2', kind: 'control', source: 'router', source_port: 'route', target: 'lower', target_port: 'control', label: 'right' },
      { id: 'e3', kind: 'data', source: 'upper', source_port: 'text', target: 'report_l', target_port: 'text_in' },
      { id: 'e4', kind: 'data', source: 'lower', source_port: 'text', target: 'report_r', target_port: 'text_in' },
    ],
    metadata: {},
  }
  const saved = await api('PUT', `/workflows/${id}`, document)
  console.log(`saved revision: ${saved.revision}`)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate control edges', validation.valid, JSON.stringify(validation.problems ?? []))

  const left = await runWithRoute('left')
  check(
    'left branch',
    left.state === 'succeeded' &&
      left.controlSignal?.signal === 'route' &&
      left.controlSignal?.route === 'left' &&
      JSON.stringify(left.skipped) === JSON.stringify(['lower', 'report_r']) &&
      left.succeeded.includes('upper') &&
      left.artifacts === 1,
    JSON.stringify(left),
  )

  const right = await runWithRoute('right')
  check(
    'right branch',
    right.state === 'succeeded' &&
      right.controlSignal?.route === 'right' &&
      JSON.stringify(right.skipped) === JSON.stringify(['report_l', 'upper']) &&
      right.succeeded.includes('lower') &&
      right.artifacts === 1,
    JSON.stringify(right),
  )

  const unknown = await runWithRoute('sideways')
  check(
    'unknown route runs nothing downstream',
    unknown.state === 'succeeded' &&
      unknown.controlSignal?.route === 'sideways' &&
      unknown.skipped.length === 4 &&
      unknown.artifacts === 0,
    JSON.stringify(unknown),
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'ROUTING DEMO FAILED' : 'ROUTING DEMO OK')
process.exit(failed ? 1 : 0)
