// KEMO-FLOW-HEAVY Phase 2 节点级缓存演示：
// 创建夹具工作流（文本常量 → 文本大写），同一输入连跑两次验证第二次命中缓存，
// 修改输入后验证缓存自然失效；全程只通过注册包与扩展点完成，不改内核。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动（text-tools 0.3.0，upper 声明 cacheable）。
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
  for (let attempt = 0; attempt < 120; attempt += 1) {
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

const created = await api('POST', '/workflows', {
  name: 'Phase2 节点缓存演示',
  description: 'node cache demo：同输入复用、输入变化失效',
})
const id = created.workflow.id
console.log(`workflow: ${id}`)

// 用唯一输入保证首跑一定是冷缓存（该演示会重复运行，缓存是跨 run 持久化的）。
const seedValue = `hello-${Date.now()}`
const upperValue = seedValue.toUpperCase()

try {
  const extensions = (await api('GET', '/extensions')).extensions
  const upper = extensions.modules.find((module) => module.ref === 'kemo.builtin.text-tools/upper')
  check('注册包已升级到 0.3.0', upper?.version === '0.3.0', String(upper?.version))

  const document = {
    schema_version: 1,
    id,
    name: 'Phase2 节点缓存演示',
    description: 'node cache demo：同输入复用、输入变化失效',
    revision: created.workflow.revision,
    nodes: [
      {
        id: 'seed',
        type: 'module',
        label: '文本常量',
        position: { x: 80, y: 160 },
        config: { value: seedValue },
        module: 'kemo.builtin.text-tools/constant',
      },
      {
        id: 'upper',
        type: 'module',
        label: '文本大写',
        position: { x: 360, y: 160 },
        config: {},
        module: 'kemo.builtin.text-tools/upper',
      },
    ],
    edges: [
      {
        id: 'e1',
        kind: 'data',
        source: 'seed',
        source_port: 'text',
        target: 'upper',
        target_port: 'text_in',
      },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate cacheable workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  const first = await runAndCollect(id)
  const firstUpper = first.nodes.find((item) => item.node_id === 'upper')
  check('首次运行成功', first.detail.state === 'succeeded', first.detail.state)
  check(
    '首次运行输出为大写输入',
    firstUpper?.outputs?.text?.[0]?.value === upperValue,
    JSON.stringify(firstUpper?.outputs?.text?.[0]?.value),
  )
  check(
    '首次运行没有 cache_hit',
    first.events.every((event) => event.type !== 'node.cache_hit'),
    '',
  )

  const second = await runAndCollect(id)
  const secondUpper = second.nodes.find((item) => item.node_id === 'upper')
  const hit = second.events.find((event) => event.type === 'node.cache_hit' && event.node_id === 'upper')
  const succeeded = second.events.find((event) => event.type === 'node.succeeded' && event.node_id === 'upper')
  check('第二次运行成功', second.detail.state === 'succeeded', second.detail.state)
  check('第二次运行命中 upper 缓存', Boolean(hit), JSON.stringify(hit?.payload ?? {}))
  check(
    '缓存键为 64 位 sha256',
    typeof hit?.payload?.cache_key === 'string' && /^[0-9a-f]{64}$/.test(hit.payload.cache_key),
    String(hit?.payload?.cache_key ?? '').slice(0, 12),
  )
  check(
    '命中节点输出与首次一致',
    secondUpper?.outputs?.text?.[0]?.value === upperValue,
    JSON.stringify(secondUpper?.outputs?.text?.[0]?.value),
  )
  check(
    '命中节点执行耗时为 0ms',
    succeeded?.payload?.duration_ms === 0,
    String(succeeded?.payload?.duration_ms),
  )

  const current = await api('GET', `/workflows/${id}`)
  current.workflow.nodes.find((item) => item.id === 'seed').config.value = `${seedValue} world`
  await api('PUT', `/workflows/${id}`, current.workflow)
  const third = await runAndCollect(id)
  const thirdUpper = third.nodes.find((item) => item.node_id === 'upper')
  check(
    '输入变化后不再命中缓存',
    third.events.every((event) => event.type !== 'node.cache_hit'),
    '',
  )
  check(
    '输入变化后输出为新值',
    thirdUpper?.outputs?.text?.[0]?.value === `${seedValue} world`.toUpperCase(),
    JSON.stringify(thirdUpper?.outputs?.text?.[0]?.value),
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'CACHE DEMO FAILED' : 'CACHE DEMO OK')
process.exit(failed ? 1 : 0)
