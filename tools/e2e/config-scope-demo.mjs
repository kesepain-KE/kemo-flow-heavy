// KEMO-FLOW-HEAVY Phase 1 配置作用域/默认值演示：
// 验证配置解析链：注册默认（端口 default）→ 工作流 shared_config → 配置模块节点局部覆写。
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
      return { runId, detail, nodes }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

const composedOf = (run) => {
  const value = run.nodes.find((item) => item.node_id === 'compose')?.outputs?.text?.[0]?.value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const created = await api('POST', '/workflows', { name: 'Phase1 配置作用域演示', description: 'config scope demo' })
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const baseDocument = {
    schema_version: 1,
    id,
    name: 'Phase1 配置作用域演示',
    description: 'config scope demo',
    revision: created.workflow.revision,
    nodes: [
      moduleNode('seed', 'constant', '种子文本', 0, 260, { value: 'hello scope' }),
      moduleNode('prompt', 'prompt_template', '提示词配置', 0, 0),
      moduleNode('api', 'api_config', 'API 配置', 0, 130),
      moduleNode('compose', 'compose', '配置组装', 300, 130),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'compose', target_port: 'text_in' },
      { id: 'c1', kind: 'config', source: 'prompt', source_port: 'config', target: 'compose', target_port: 'prompt' },
      { id: 'c2', kind: 'config', source: 'api', source_port: 'config', target: 'compose', target_port: 'api' },
    ],
    metadata: {},
    shared_config: {},
  }

  // 第 1 层：仅注册默认值。
  await api('PUT', `/workflows/${id}`, baseDocument)
  const defaultsRun = await runAndCollect(id)
  check('默认值运行成功', defaultsRun.detail.state === 'succeeded', defaultsRun.detail.state)
  const defaults = composedOf(defaultsRun)
  check('默认 system 生效', defaults?.system === '你是 KEMO 助手。', JSON.stringify(defaults?.system))
  check('默认 user 模板生效', defaults?.user === '请总结：hello scope', JSON.stringify(defaults?.user))
  check('默认 model 为空（注册默认不再携带模型）', defaults?.model === '', JSON.stringify(defaults?.model))
  check('默认无 temperature（采样参数需显式配置）', defaults?.temperature === undefined, JSON.stringify(defaults?.temperature))

  // 第 2 层：工作流共享配置覆盖注册默认。
  const sharedDocument = structuredClone(baseDocument)
  sharedDocument.revision = (await api('GET', `/workflows/${id}`)).workflow.revision
  sharedDocument.shared_config = {
    'kemo.builtin.text-tools/prompt_template': { user: '共享提示：{{text}}' },
    'kemo.builtin.text-tools/api_config': { model: 'shared-model', temperature: 0.2 },
  }
  await api('PUT', `/workflows/${id}`, sharedDocument)
  const stored = (await api('GET', `/workflows/${id}`)).workflow
  check('shared_config 持久化保存', stored.shared_config?.['kemo.builtin.text-tools/api_config']?.model === 'shared-model')
  const sharedRun = await runAndCollect(id)
  const shared = composedOf(sharedRun)
  check('共享配置覆盖 user 模板', shared?.user === '共享提示：hello scope', JSON.stringify(shared?.user))
  check('共享配置覆盖 model', shared?.model === 'shared-model', JSON.stringify(shared?.model))
  check('共享配置未覆盖的默认值保留', shared?.system === '你是 KEMO 助手。', JSON.stringify(shared?.system))
  check('共享配置 temperature 生效', shared?.temperature === 0.2, JSON.stringify(shared?.temperature))

  // 第 3 层：配置模块节点局部覆写优先于共享配置。
  const overrideDocument = structuredClone(sharedDocument)
  overrideDocument.revision = stored.revision
  overrideDocument.nodes = overrideDocument.nodes.map((node) =>
    node.id === 'prompt' ? { ...node, config: { user: '节点覆写：{{text}}' } } : node,
  )
  await api('PUT', `/workflows/${id}`, overrideDocument)
  const overrideRun = await runAndCollect(id)
  const override = composedOf(overrideRun)
  check('节点局部覆写优先', override?.user === '节点覆写：hello scope', JSON.stringify(override?.user))
  check('节点覆写不影响其他共享配置', override?.model === 'shared-model', JSON.stringify(override?.model))

  // 未知 shared_config 键：校验通过但给出警告。
  const warnDocument = structuredClone(overrideDocument)
  warnDocument.revision = (await api('GET', `/workflows/${id}`)).workflow.revision
  warnDocument.shared_config = { ...warnDocument.shared_config, 'kemo.builtin.text-tools/nope': {} }
  await api('PUT', `/workflows/${id}`, warnDocument)
  const warned = await api('POST', `/workflows/${id}/validate`, {})
  check('未知 shared_config 键校验通过', warned.valid, JSON.stringify(warned.problems ?? []))
  check(
    '未知 shared_config 键返回警告',
    (warned.warnings ?? []).some((warning) => warning.includes('未匹配到工作流中的配置模块')),
    JSON.stringify(warned.warnings ?? []),
  )

  // 非对象 shared_config：校验失败。
  const invalidDocument = structuredClone(warnDocument)
  invalidDocument.revision = (await api('GET', `/workflows/${id}`)).workflow.revision
  invalidDocument.shared_config = { 'kemo.builtin.text-tools/prompt_template': '坏值' }
  await api('PUT', `/workflows/${id}`, invalidDocument)
  const invalid = await api('POST', `/workflows/${id}/validate`, {})
  check('非对象 shared_config 校验失败', !invalid.valid, JSON.stringify(invalid.problems ?? []))
  check(
    '错误信息指向 shared_config',
    (invalid.problems ?? []).some((problem) => problem.includes('shared_config')),
    JSON.stringify(invalid.problems ?? []),
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'CONFIG SCOPE DEMO FAILED' : 'CONFIG SCOPE DEMO OK')
process.exit(failed ? 1 : 0)
