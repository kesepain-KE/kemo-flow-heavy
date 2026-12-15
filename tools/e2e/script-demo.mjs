// KEMO-FLOW-HEAVY Phase 1 脚本模块演示：
// 创建夹具工作流（文本常量 → 词数统计），验证 registration package 通过
// script 贡献提供的模块可直接执行 → 切换统计单位再运行 → 删除夹具。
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
      const nodes = (await api('GET', `/runs/${runId}/nodes`)).nodes
      const events = (await api('GET', `/runs/${runId}/events`)).events
      return { runId, detail, nodes, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

const created = await api('POST', '/workflows', { name: 'Phase1 脚本模块演示', description: 'script module demo' })
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const extensions = (await api('GET', '/extensions')).extensions
  const wordCount = extensions.modules.find((module) => module.ref === 'kemo.builtin.text-tools/word_count')
  check('注册包提供脚本模块', Boolean(wordCount), `${extensions.modules.length} 个模块`)
  check(
    '模块实现为 script',
    !wordCount?.implementation || wordCount.implementation.type === 'script',
    JSON.stringify(wordCount?.implementation ?? {}),
  )

  const document = {
    schema_version: 1,
    id,
    name: 'Phase1 脚本模块演示',
    description: 'script module demo',
    revision: created.workflow.revision,
    nodes: [
      node('seed', 'constant', '种子文本', 0, 0, { value: 'alpha beta gamma' }),
      node('counter', 'word_count', '词数统计', 260, 0, { unit: 'word' }),
    ],
    edges: [{ id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'counter', target_port: 'text_in' }],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate script module workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  const first = await runAndCollect(id)
  const counter = first.nodes.find((item) => item.node_id === 'counter')
  const countValue = counter?.outputs?.count?.[0]?.value
  const summaryValue = counter?.outputs?.summary?.[0]?.value
  check('运行成功', first.detail.state === 'succeeded', first.detail.state)
  check('按词统计计数为 3', countValue === 3, JSON.stringify(countValue))
  check('摘要包含统计单位', typeof summaryValue === 'string' && summaryValue.includes('词数 3'), String(summaryValue))

  // 切换统计单位为字符并重跑。
  const current = await api('GET', `/workflows/${id}`)
  const updated = current.workflow
  updated.nodes.find((item) => item.id === 'counter').config.unit = 'char'
  await api('PUT', `/workflows/${id}`, updated)
  const second = await runAndCollect(id)
  const charCount = second.nodes.find((item) => item.node_id === 'counter')?.outputs?.count?.[0]?.value
  check('按字符统计计数为 14', charCount === 14, JSON.stringify(charCount))
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'SCRIPT DEMO FAILED' : 'SCRIPT DEMO OK')
process.exit(failed ? 1 : 0)
