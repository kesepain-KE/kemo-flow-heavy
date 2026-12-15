// KEMO-FLOW-HEAVY Phase 1 Agent 运行器演示：
// 注册包新增 agent_runtime 贡献与 module_type=agent 的模块；模块 implementation 只引用
// runtime 引用，宿主按 runtime.execution 拉起执行器 —— 内核无任何 agent 专属代码。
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

const created = await api('POST', '/workflows', {
  name: 'Phase1 Agent 运行器演示',
  description: 'agent runtime demo',
})
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const extensions = (await api('GET', '/extensions')).extensions
  const runtime = (extensions.agent_runtimes ?? []).find(
    (item) => item.ref === 'kemo.builtin.text-tools/echo-agent',
  )
  check('注册包提供 Agent 运行器', Boolean(runtime), `${(extensions.agent_runtimes ?? []).length} 个运行器`)
  check(
    '运行器声明执行入口',
    runtime?.execution?.entry === 'agent/echo-agent.js',
    JSON.stringify(runtime?.execution),
  )
  const agentModule = extensions.modules.find(
    (module) => module.ref === 'kemo.builtin.text-tools/agent_echo',
  )
  check('注册包提供 agent 模块', Boolean(agentModule), `${extensions.modules.length} 个模块`)
  check(
    'agent 模块仅引用 runtime',
    agentModule?.implementation?.type === 'agent_runtime' &&
      agentModule?.implementation?.runtime === 'kemo.builtin.text-tools/echo-agent',
    JSON.stringify(agentModule?.implementation),
  )

  const document = {
    schema_version: 1,
    id,
    name: 'Phase1 Agent 运行器演示',
    description: 'agent runtime demo',
    revision: created.workflow.revision,
    nodes: [
      moduleNode('seed', 'constant', '种子文本', 0, 260, { value: 'hello agent' }),
      moduleNode('api', 'api_config', 'API 配置', 0, 80, {
        model: 'kemo-agent-model',
        base_url: 'http://127.0.0.1:11434/v1',
      }),
      moduleNode('agent', 'agent_echo', 'Echo Agent', 300, 200),
    ],
    edges: [
      { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'agent', target_port: 'text_in' },
      { id: 'c1', kind: 'config', source: 'api', source_port: 'config', target: 'agent', target_port: 'model' },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate agent workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  const run = await runAndCollect(id)
  check('运行成功', run.detail.state === 'succeeded', run.detail.state)
  const agentNode = run.nodes.find((item) => item.node_id === 'agent')
  check('agent 节点成功', agentNode?.state === 'succeeded', String(agentNode?.state))
  const summary = agentNode?.outputs?.summary?.[0]?.value
  check('Agent 输出包含输入', /hello agent/.test(String(summary)), String(summary).slice(0, 120))
  check(
    'Agent 输出包含模型配置',
    /kemo-agent-model/.test(String(summary)),
    String(summary).slice(0, 120),
  )
  const logs = run.events.filter((event) => event.type === 'node.log' && event.node_id === 'agent')
  check(
    '运行器日志通过事件上报',
    logs.length >= 3,
    `${logs.length} 条 agent 日志 / ${run.events.length} 个事件`,
  )
  const apiEvents = run.events.filter((event) => event.node_id === 'api')
  check('配置模块不产生节点事件', apiEvents.length === 0, `${apiEvents.length} 条`)
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'AGENT DEMO FAILED' : 'AGENT DEMO OK')
process.exit(failed ? 1 : 0)
