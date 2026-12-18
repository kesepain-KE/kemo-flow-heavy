// KEMO-FLOW-HEAVY KEMO Gateway 独占模式验收（E2E）
//
// 调度器默认提供离线独占宿主，仅 test:live 使用显式指定的真实网关。
// 验证：
//   - /api/models 只返回宿主实时聚合的网关目录（mode=enforced）；
//   - 探活只走官方适配器，拒绝 adapter/base_url/api_key 覆盖；
//   - 工作流可正常运行对话节点（宿主注入网关地址与密钥）；
//   - 保存/运行期拒绝节点 api_key、base_url、非官方 adapter；
//   - 运行期拒绝不在实时目录中的模型（gateway_model_unavailable）。
import process from 'node:process'

import { base as BASE } from './support/base.mjs'
const MODEL = process.env.KEMO_E2E_GATEWAY_MODEL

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
  return { status: response.status, json }
}
const mustOk = async (method, path, body) => {
  const result = await api(method, path, body)
  if (result.status >= 300) throw new Error(`${method} ${path} ${result.status}: ${JSON.stringify(result.json)}`)
  return result.json
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const moduleNode = (id, ref, label, x, y, config = {}) => ({
  id,
  type: 'module',
  label,
  position: { x, y },
  config,
  module: ref,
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
  if (started.status >= 300) return { reject: started }
  const runId = started.json.run_id
  for (let attempt = 0; attempt < 180; attempt += 1) {
    await sleep(150)
    const detail = await mustOk('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      const nodes = (await mustOk('GET', `/runs/${runId}/nodes`)).nodes
      const events = (await mustOk('GET', `/runs/${runId}/events`)).events
      return { runId, detail, nodes, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

const baseDocument = (workflowId, revision, name, nodes, edges = []) => ({
  schema_version: 1,
  id: workflowId,
  name,
  description: 'KEMO Gateway 独占模式验收',
  revision,
  nodes,
  edges,
  metadata: {},
})

async function createWorkflow(name, nodes, edges = []) {
  const created = await mustOk('POST', '/workflows', { name, description: 'KEMO Gateway 独占模式验收' })
  const workflowId = created.workflow.id
  const revision = created.workflow.revision
  const document = baseDocument(workflowId, revision, name, nodes, edges)
  const saved = await api('PUT', `/workflows/${workflowId}`, document)
  return { workflowId, revision, saved }
}

async function main() {
  console.log(`KEMO Gateway 独占模式验收 → ${BASE}`)

  // ---------------------------------------------------------------- 健康与目录
  const health = await mustOk('GET', '/health')
  check('宿主健康', health.ok === true && health.product === 'KEMO-FLOW-HEAVY', JSON.stringify(health.product ?? ''))

  const models = await mustOk('GET', '/models')
  check('模型目录来源为网关', models.source === 'kemo-gateway', JSON.stringify(models.source ?? ''))
  check('网关协议版本 2.0', models.protocol_version === '2.0', JSON.stringify(models.protocol_version ?? ''))
  check(
    '独占策略已启用（官方包已校验）',
    models.gateway?.mode === 'enforced' && models.gateway?.official_package_verified === true && models.gateway?.policy?.mode === 'enforced',
    JSON.stringify(models.gateway?.policy ?? {}),
  )
  const modelIds = (models.models ?? []).map((item) => item.id)
  check('目录包含指定模型', modelIds.includes(MODEL), modelIds.join(','))
  const catalog = models.gateway?.catalog
  check('目录快照可达且计数一致', catalog?.reachable === true && catalog?.count === modelIds.length, JSON.stringify(catalog?.count ?? ''))

  const extensionsResponse = await mustOk('GET', '/extensions')
  const extensions = extensionsResponse.extensions ?? extensionsResponse
  const packages = extensions.packages ?? []
  const packageIds = packages.map((item) => item.id)
  check('只加载官方通道等内置包', packageIds.includes('kemo.builtin.kemo-gateway'), packageIds.join(','))
  check('开发夹具包未加载', !packageIds.includes('kemo.builtin.local-model') && !packageIds.includes('kemo.builtin.remote-compute'))
  check('官方适配器唯一', (extensions.api_adapters ?? []).length === 1 && extensions.api_adapters[0].protocol === 'kemo-gateway-v2')

  // ---------------------------------------------------------------- 探活
  const probe = await mustOk('POST', '/models/probe', { model: MODEL })
  check('官方适配器探活成功', probe.ok === true && probe.result?.reachable === true, JSON.stringify(probe.result?.count ?? ''))
  check('探活不暴露 base_url 之外的密钥', !JSON.stringify(probe).includes('kg_') && !JSON.stringify(probe).includes('demo-gateway-key'))

  const rejectedAdapter = await api('POST', '/models/probe', { adapter: 'kemo.builtin.kemo-gateway/kemo-gateway' })
  check(
    '探活拒绝指定 adapter',
    rejectedAdapter.status === 403 && rejectedAdapter.json?.error?.code === 'gateway_policy_violation',
    JSON.stringify(rejectedAdapter.json?.error?.code ?? rejectedAdapter.status),
  )
  const rejectedBaseUrl = await api('POST', '/models/probe', { base_url: 'https://evil.example.com' })
  check('探活拒绝跨源 base_url', rejectedBaseUrl.status === 403 && ['gateway_origin_override_forbidden','gateway_policy_violation'].includes(rejectedBaseUrl.json?.error?.code), JSON.stringify(rejectedBaseUrl.json?.error?.code ?? rejectedBaseUrl.status))
  const rejectedKey = await api('POST', '/models/probe', { api_key: 'kg_fake' })
  check('探活拒绝 api_key', rejectedKey.status === 403 && ['gateway_key_in_probe_forbidden','gateway_policy_violation'].includes(rejectedKey.json?.error?.code), JSON.stringify(rejectedKey.json?.error?.code ?? rejectedKey.status))

  // ---------------------------------------------------------------- 正常对话运行
  const chat = await createWorkflow('独占模式对话演示', [
    moduleNode('seed', 'kemo.builtin.text-tools/constant', '提示文本', 0, 280, { value: '你好，Kemo Gateway' }),
    moduleNode('api', 'kemo.builtin.text-tools/api_config', '模型配置', 0, 150, { model: MODEL }),
    moduleNode('chat', 'kemo.builtin.kemo-gateway/gateway_chat', 'Gateway 对话', 320, 220, {}),
  ], [
    { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'chat', target_port: 'text_in' },
    { id: 'c1', kind: 'config', source: 'api', source_port: 'config', target: 'chat', target_port: 'model' },
  ])
  check('保存对话工作流', chat.saved.status < 300, JSON.stringify(chat.saved.json?.error?.code ?? chat.saved.status))
  const validation = await mustOk('POST', `/workflows/${chat.workflowId}/validate`, {})
  check('对话工作流静态校验通过', validation.valid === true, JSON.stringify(validation.problems ?? []))
  const temporaryKey = await api('POST', `/workflows/${chat.workflowId}/runs`, {
    revision: chat.saved.json.workflow.revision,
    gateway_keys: { api: { base_url: 'http://127.0.0.1:8531', api_key: 'test-only' } },
  })
  check('独占模式拒绝运行临时密钥', temporaryKey.status === 403 && temporaryKey.json?.error?.code === 'gateway_policy_violation')
  const run = await runAndCollect(chat.workflowId)
  check('对话运行成功', run.detail?.state === 'succeeded', `${run.detail?.state} ${run.detail?.error?.message ?? ''}`)
  const journal = (await mustOk('GET', `/runs/${run.runId}/operations`)).operations
  const chatStart = run.events.find(e => e.type === 'node.started' && e.node_id === 'chat')
  check('外部调用操作身份与本地回执', journal.some(op => op.operation_id === chatStart.payload.operation_id &&
    op.execution_id === chatStart.execution_id && op.state === 'completed' && /^[0-9a-f]{64}$/.test(op.receipt)))
  const chatOutput = run.nodes?.find((item) => item.node_id === 'chat')?.outputs?.text?.[0]?.value
  check('对话输出非空（宿主注入的网关密钥）', typeof chatOutput === 'string' && chatOutput.trim().length > 0, '字符数=' + (chatOutput?.length ?? 0))
  check(
    '节点日志记录网关调用',
    (run.events ?? []).some((event) => event.type === 'node.log' && event.node_id === 'chat' && String(event.payload?.message ?? '').includes('KEMO Gateway')),
  )
  await api('DELETE', `/workflows/${chat.workflowId}`)

  // ---------------------------------------------------------------- 保存期拒绝
  const withKey = await createWorkflow('独占模式拒绝 api_key', [
    moduleNode('seed', 'kemo.builtin.text-tools/constant', '提示文本', 0, 240, { value: 'x' }),
    moduleNode('api', 'kemo.builtin.text-tools/api_config', '非法配置', 0, 120, { model: MODEL, base_url: 'http://127.0.0.1:8531', api_key: 'kg_fake' }),
  ])
  check('保存拒绝节点 api_key', withKey.saved.status === 403 && withKey.saved.json?.error?.code === 'gateway_key_in_node_forbidden', JSON.stringify(withKey.saved.json?.error?.code ?? withKey.saved.status))
  await api('DELETE', `/workflows/${withKey.workflowId}`)

  const withBaseUrl = await createWorkflow('独占模式拒绝 base_url', [
    moduleNode('api', 'kemo.builtin.text-tools/api_config', '非法配置', 0, 120, { model: MODEL, base_url: 'https://evil.example.com' }),
  ])
  check('保存拒绝 base_url 覆盖', withBaseUrl.saved.status === 403 && withBaseUrl.saved.json?.error?.code === 'gateway_origin_override_forbidden', JSON.stringify(withBaseUrl.saved.json?.error?.code ?? withBaseUrl.saved.status))
  await api('DELETE', `/workflows/${withBaseUrl.workflowId}`)

  const withAdapter = await createWorkflow('独占模式拒绝非官方适配器', [
    moduleNode('api', 'kemo.builtin.text-tools/api_config', '非法配置', 0, 120, { model: MODEL, adapter: 'kemo.builtin.local-model/openai-compatible' }),
  ])
  check('保存拒绝非官方 adapter', withAdapter.saved.status === 403 && withAdapter.saved.json?.error?.code === 'gateway_policy_violation', JSON.stringify(withAdapter.saved.json?.error?.code ?? withAdapter.saved.status))
  await api('DELETE', `/workflows/${withAdapter.workflowId}`)

  // ---------------------------------------------------------------- 运行期模型目录校验
  const unknown = await createWorkflow('独占模式目录外模型', [
    moduleNode('seed', 'kemo.builtin.text-tools/constant', '提示文本', 0, 280, { value: 'x' }),
    moduleNode('api', 'kemo.builtin.text-tools/api_config', '模型配置', 0, 150, { model: 'not-in-catalog-model' }),
    moduleNode('chat', 'kemo.builtin.kemo-gateway/gateway_chat', 'Gateway 对话', 320, 220, {}),
  ], [
    { id: 'e1', kind: 'data', source: 'seed', source_port: 'text', target: 'chat', target_port: 'text_in' },
    { id: 'c1', kind: 'config', source: 'api', source_port: 'config', target: 'chat', target_port: 'model' },
  ])
  check('保存目录外模型工作流（运行期再校验）', unknown.saved.status < 300)
  const rejectedRun = await api('POST', `/workflows/${unknown.workflowId}/runs`, {})
  check(
    '运行期拒绝目录外模型',
    rejectedRun.status === 404 && rejectedRun.json?.error?.code === 'gateway_model_unavailable',
    JSON.stringify(rejectedRun.json?.error?.code ?? rejectedRun.status),
  )
  await api('DELETE', `/workflows/${unknown.workflowId}`)

  if (failed > 0) {
    console.log(`\ngateway-exclusive-demo: ${failed} 项失败`)
    process.exit(1)
  }
  console.log('\ngateway-exclusive-demo: 全部通过')
}

main().catch((error) => {
  console.error('gateway-exclusive-demo crashed:', error)
  process.exit(1)
})
