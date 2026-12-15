// KEMO-FLOW-HEAVY Phase 1 配置模块演示：
// 提示词配置 + API 配置（均为无 implementation 的静态配置模块）通过 config 边
// 向“配置组装”模块提供运行时配置 → 校验必填配置绑定 → 运行并检查组装结果。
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

const moduleNode = (id, moduleId, label, x, y, config = {}) => ({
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

const created = await api('POST', '/workflows', { name: 'Phase1 配置模块演示', description: 'config module demo' })
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const extensions = (await api('GET', '/extensions')).extensions
  for (const ref of ['prompt_template', 'api_config', 'compose']) {
    check(
      `注册包提供模块 ${ref}`,
      extensions.modules.some((module) => module.ref === `kemo.builtin.text-tools/${ref}`),
      `${extensions.modules.length} 个模块`,
    )
  }

  const document = {
    schema_version: 1,
    id,
    name: 'Phase1 配置模块演示',
    description: 'config module demo',
    revision: created.workflow.revision,
    nodes: [
      moduleNode('seed', 'constant', '种子文本', 0, 260, { value: 'hello config' }),
      moduleNode('prompt', 'prompt_template', '提示词配置', 0, 0, {
        system: '你是 KEMO 摘要助手。',
        user: '请总结：{{text}}',
      }),
      moduleNode('api', 'api_config', 'API 配置', 0, 130, {
        model: 'kemo-test-model',
        base_url: 'http://127.0.0.1:11434/v1',
        temperature: 0.2,
      }),
      moduleNode('compose', 'compose', '配置组装', 300, 130),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'compose', target_port: 'text_in' },
      { id: 'c1', kind: 'config', source: 'prompt', source_port: 'config', target: 'compose', target_port: 'prompt' },
      { id: 'c2', kind: 'config', source: 'api', source_port: 'config', target: 'compose', target_port: 'api' },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate config bus workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  // 必填 config input 未绑定时应校验失败。
  const missing = structuredClone(document)
  missing.edges = missing.edges.filter((edge) => edge.id !== 'c2')
  await api('PUT', `/workflows/${id}`, missing)
  const missingValidation = await api('POST', `/workflows/${id}/validate`, {})
  check('缺少必填配置绑定时校验失败', !missingValidation.valid, JSON.stringify(missingValidation.problems ?? []))
  check(
    '错误信息指向 config input',
    (missingValidation.problems ?? []).some((problem) => problem.includes('config input api')),
    JSON.stringify(missingValidation.problems ?? []),
  )
  await api('PUT', `/workflows/${id}`, document)

  const run = await runAndCollect(id)
  check('运行成功', run.detail.state === 'succeeded', run.detail.state)
  const composed = run.nodes.find((item) => item.node_id === 'compose')?.outputs?.text?.[0]?.value
  let parsed = null
  try {
    parsed = JSON.parse(composed)
  } catch {
    parsed = null
  }
  check('配置模块不产生节点事件', run.events.every((event) => !['prompt', 'api'].includes(event.node_id ?? '')), `${run.events.length} 个事件`)
  check('组装结果包含模型', parsed?.model === 'kemo-test-model', String(composed).slice(0, 120))
  check('组装结果包含提示词插值', parsed?.user === '请总结：hello config', String(parsed?.user))
  check('组装结果包含系统提示词', parsed?.system === '你是 KEMO 摘要助手。', String(parsed?.system))
  check('组装结果包含温度覆写', parsed?.temperature === 0.2, String(parsed?.temperature))
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'CONFIG DEMO FAILED' : 'CONFIG DEMO OK')
process.exit(failed ? 1 : 0)
