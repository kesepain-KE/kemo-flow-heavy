// KEMO-FLOW-HEAVY Phase 2 故障恢复演示：
// 注册包内 flaky 模块注入可重试失败，内核按 limits.max_retries 指数退避重试；
// 重试预算耗尽时 run 失败且错误携带执行器原因。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动（text-tools 0.3.0）。
const BASE = 'http://127.0.0.1:8790/api'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(method, path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 400)}`)
  return payload
}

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
  for (let attempt = 0; attempt < 160; attempt += 1) {
    await wait(120)
    const detail = await api('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      const nodes = (await api('GET', `/runs/${runId}/nodes`)).nodes
      const events = (await api('GET', `/runs/${runId}/events`)).events
      return { runId, detail, nodes, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

function retryStates(events, nodeId) {
  return events
    .filter(
      (event) =>
        event.type === 'node.state_changed' &&
        event.node_id === nodeId &&
        event.payload?.to === 'retrying',
    )
    .map((event) => event.payload?.attempt)
}

function startedAttempts(events, nodeId) {
  return events
    .filter((event) => event.type === 'node.started' && event.node_id === nodeId)
    .map((event) => event.payload?.attempt)
}

const created = await api('POST', '/workflows', {
  name: 'Phase2 故障恢复演示',
  description: 'retryable failure + exponential backoff + retry budget',
})
const id = created.workflow.id
console.log(`workflow: ${id}`)

const document = {
  schema_version: 1,
  id,
  name: 'Phase2 故障恢复演示',
  description: 'retryable failure + exponential backoff + retry budget',
  revision: created.workflow.revision,
  nodes: [
    {
      id: 'seed',
      type: 'module',
      label: '文本常量',
      position: { x: 80, y: 160 },
      config: { value: 'hello' },
      module: 'kemo.builtin.text-tools/constant',
    },
    {
      id: 'flaky',
      type: 'module',
      label: '瞬时失败',
      position: { x: 360, y: 160 },
      config: { behavior: { fail_times: 2 } },
      module: 'kemo.builtin.text-tools/flaky',
    },
    {
      id: 'sink',
      type: 'module',
      label: '报告输出',
      position: { x: 640, y: 160 },
      config: { title: '故障恢复报告' },
      module: 'kemo.builtin.text-tools/report',
    },
  ],
  edges: [
    {
      id: 'e1',
      kind: 'data',
      source: 'seed',
      source_port: 'text',
      target: 'flaky',
      target_port: 'text_in',
    },
    {
      id: 'e2',
      kind: 'data',
      source: 'flaky',
      source_port: 'text',
      target: 'sink',
      target_port: 'text_in',
    },
  ],
  metadata: {},
}

try {
  const extensions = (await api('GET', '/extensions')).extensions
  const flaky = extensions.modules.find((module) => module.ref === 'kemo.builtin.text-tools/flaky')
  check('注册包注册了 flaky 模块', Boolean(flaky), String(flaky?.ref ?? ''))
  check('注册包版本为 0.3.0', flaky?.version === '0.3.0', String(flaky?.version))

  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate retryable workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  // 场景一：前 2 次尝试失败，max_retries=2 → 第 3 次成功。
  const first = await runAndCollect(id)
  check('注入失败后运行最终成功', first.detail.state === 'succeeded', first.detail.state)
  check('第一次重试 attempt=1', retryStates(first.events, 'flaky')[0] === 1, JSON.stringify(retryStates(first.events, 'flaky')))
  check('第二次重试 attempt=2', retryStates(first.events, 'flaky')[1] === 2, JSON.stringify(retryStates(first.events, 'flaky')))
  check(
    '执行尝试次数为 1/2/3',
    JSON.stringify(startedAttempts(first.events, 'flaky')) === JSON.stringify([1, 2, 3]),
    JSON.stringify(startedAttempts(first.events, 'flaky')),
  )
  check(
    '重试事件携带 max_retries=2',
    first.events
      .filter((event) => event.type === 'node.state_changed' && event.payload?.to === 'retrying')
      .every((event) => event.payload?.max_retries === 2),
    '',
  )
  const flakyNode = first.nodes.find((item) => item.node_id === 'flaky')
  check(
    '最终输出来自成功尝试',
    flakyNode?.outputs?.text?.[0]?.value === '稳定输出：hello',
    JSON.stringify(flakyNode?.outputs?.text?.[0]?.value),
  )
  const sinkNode = first.nodes.find((item) => item.node_id === 'sink')
  const sinkArtifact = first.events.find(
    (event) => event.type === 'node.artifact' && event.node_id === 'sink',
  )
  check(
    '下游节点正常消费重试后的输出',
    sinkNode?.state === 'succeeded' && Boolean(sinkArtifact?.payload?.asset_id),
    JSON.stringify(sinkArtifact?.payload ?? {}),
  )

  // 场景二：fail_times=5 超过 max_retries=2 → run 失败，错误携带执行器原因。
  const current = await api('GET', `/workflows/${id}`)
  current.workflow.nodes.find((item) => item.id === 'flaky').config.behavior.fail_times = 5
  await api('PUT', `/workflows/${id}`, current.workflow)
  const second = await runAndCollect(id)
  check('超出重试预算后运行失败', second.detail.state === 'failed', second.detail.state)
  check('失败错误包含重试耗尽原因', String(second.detail.error?.message ?? '').includes('模拟瞬时失败'), JSON.stringify(second.detail.error ?? {}))
  check('只重试两次', retryStates(second.events, 'flaky').length === 2, JSON.stringify(retryStates(second.events, 'flaky')))
  check(
    '最终只发出一次 node.failed',
    second.events.filter((event) => event.type === 'node.failed' && event.node_id === 'flaky').length === 1,
    '',
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'RETRY DEMO FAILED' : 'RETRY DEMO OK')
process.exit(failed ? 1 : 0)
