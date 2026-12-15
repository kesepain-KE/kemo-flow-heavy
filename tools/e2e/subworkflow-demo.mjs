// KEMO-FLOW-HEAVY Phase 2 子工作流演示：
// 内置 text_pipeline（注册的子工作流模块）→ 运行 → 校验嵌套执行与产物；
// 再验证缺少输入绑定时静态校验失败；最后删除夹具。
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
      const events = (await api('GET', `/runs/${runId}/events`)).events
      return { runId, detail, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

const created = await api('POST', '/workflows', { name: 'Phase2 子工作流演示', description: 'subworkflow demo' })
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const extensions = (await api('GET', '/extensions')).extensions
  const pipeline = extensions.modules.find((module) => module.ref === 'kemo.builtin.text-tools/text_pipeline')
  check(
    '注册表包含子工作流模块',
    Boolean(pipeline) && pipeline.module_type === 'subworkflow',
    JSON.stringify(pipeline?.module_type ?? null),
  )

  const document = {
    schema_version: 1,
    id,
    name: 'Phase2 子工作流演示',
    description: 'subworkflow demo',
    revision: created.workflow.revision,
    nodes: [
      node('seed', 'constant', '种子文本', 0, 0, { value: 'Hello Kemo' }),
      node('pipe', 'text_pipeline', '文本管线（子工作流）', 280, 0),
      node('report', 'report', '报告产物', 560, 0, { file_name: 'subworkflow-report.md' }),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'pipe', target_port: 'text_in' },
      { id: 'e2', kind: 'data', source: 'pipe', source_port: 'text', target: 'report', target_port: 'text_in' },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate subworkflow workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  const run = await runAndCollect(id)
  check('子工作流运行成功', run.detail.state === 'succeeded', run.detail.state)

  const artifactEvent = run.events.find(
    (event) => event.type === 'node.artifact' && event.node_id === 'report',
  )
  check('外层产物事件存在', Boolean(artifactEvent), JSON.stringify(artifactEvent?.payload ?? {}))

  const assetId = artifactEvent?.payload?.asset_id
  if (assetId) {
    const content = await fetch(`${BASE}/api/assets/${encodeURIComponent(assetId)}/content`).then((r) =>
      r.text(),
    )
    check(
      '产物内容为嵌套工作流最终结果',
      content.includes('hello kemo'),
      JSON.stringify(content.slice(0, 80)),
    )
  } else {
    check('产物内容为嵌套工作流最终结果', false, '缺少 asset_id')
  }

  // 缺少 text_in 上游时，静态校验必须失败。
  const broken = structuredClone(document)
  broken.edges = broken.edges.filter((edge) => edge.id !== 'e1')
  await api('PUT', `/workflows/${id}`, broken)
  const brokenValidation = await api('POST', `/workflows/${id}/validate`, {})
  check(
    '缺少子工作流输入时报校验失败',
    brokenValidation.valid === false,
    JSON.stringify(brokenValidation.problems ?? []),
  )
  check(
    '校验问题指向缺失的 text_in',
    (brokenValidation.problems ?? []).some((problem) => String(problem).includes('text_in')),
    JSON.stringify(brokenValidation.problems ?? []),
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'SUBWORKFLOW DEMO FAILED' : 'SUBWORKFLOW DEMO OK')
process.exit(failed ? 1 : 0)
