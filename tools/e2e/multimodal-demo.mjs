// Phase 2 多模态资产端到端验证（API 层）：
// 上传字节 → 资产库 → 建工作流 资产输入 → 资产信息 → 运行 → 产物事件 → 内容可回读且字节一致。
import crypto from 'node:crypto'

import { base as hostBase } from './support/base.mjs'
const BASE = hostBase + '/api'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: options.method ?? 'GET',
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  const payload = text ? JSON.parse(text) : null
  if (!options.expectError && !response.ok) {
    throw new Error(`${options.method ?? 'GET'} ${path} → ${response.status}: ${text}`)
  }
  return { status: response.status, payload, text }
}

let passed = 0
const check = (name, ok, detail = '') => {
  if (!ok) throw new Error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
  passed += 1
  console.log(`  PASS ${name}${detail ? `（${detail}）` : ''}`)
}

async function waitFor(predicate, description, attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await predicate()
    if (result) return result
    await wait(250)
  }
  throw new Error(`等待超时：${description}`)
}

// 1) 上传一段合法的 1x1 PNG，验证资产库 API。
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const expectedSha = crypto.createHash('sha256').update(png).digest('hex')
const uploadResponse = await fetch(
  `${BASE}/assets?file_name=${encodeURIComponent('演示像素.png')}&source=e2e`,
  { method: 'POST', headers: { 'content-type': 'image/png' }, body: png },
)
const uploaded = await uploadResponse.json()
check('上传资产返回 201', uploadResponse.status === 201)
const asset = uploaded.asset
check('asset_id 为内容哈希', asset.asset_id === `sha256:${expectedSha}`, asset.asset_id)
check('资产 MIME 正确', asset.mime_type === 'image/png', asset.mime_type)
check('资产大小正确', asset.size_bytes === png.length, `${asset.size_bytes} bytes`)

const list = (await api('/assets?limit=500')).payload.assets
check('资产列表包含新资产', list.some((item) => item.asset_id === asset.asset_id), `${list.length} records`)
const meta = (await api(`/assets/${encodeURIComponent(asset.asset_id)}`)).payload.asset
check('资产元数据可查询', meta.file_name === '演示像素.png' && meta.source === 'e2e', `${meta.file_name} · ${meta.source}`)
const contentResponse = await fetch(`${BASE}/assets/${encodeURIComponent(asset.asset_id)}/content`)
const contentBytes = Buffer.from(await contentResponse.arrayBuffer())
check('资产生命周期内容可回读', contentResponse.status === 200 && contentBytes.equals(png), `${contentBytes.length} bytes`)
check(
  '内容响应带缓存与下载头',
  (contentResponse.headers.get('cache-control') ?? '').includes('immutable') &&
    (contentResponse.headers.get('content-disposition') ?? '').includes('inline'),
  contentResponse.headers.get('content-disposition') ?? '',
)

// 2) 建工作流：资产输入 → 资产信息。
const name = `多模态资产演示 ${Date.now()}`
const created = await api('/workflows', { method: 'POST', body: { name, description: 'upload → asset ref → run' } })
const workflow = created.payload.workflow
const document = {
  ...workflow,
  description: '多模态演示：资产库图片输入 → 资产信息摘要，核心框架零改动。',
  nodes: [
    {
      id: 'asset',
      type: 'module',
      label: '资产输入',
      position: { x: 100, y: 170 },
      config: {
        asset_id: asset.asset_id,
        file_name: asset.file_name,
        mime_type: asset.mime_type,
        size_bytes: asset.size_bytes,
      },
      module: 'kemo.builtin.media-tools/asset_input',
    },
    {
      id: 'info',
      type: 'module',
      label: '资产信息',
      position: { x: 420, y: 170 },
      config: {},
      module: 'kemo.builtin.media-tools/file_info',
    },
  ],
  edges: [
    {
      id: 'edge_asset_info',
      source_node: 'asset',
      source_port: 'file',
      target_node: 'info',
      target_port: 'source',
      kind: 'data',
    },
  ],
}
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'PUT', body: document })
const validation = (await api(`/workflows/${encodeURIComponent(workflow.id)}/validate`, { method: 'POST', body: {} })).payload
check('多模态工作流校验通过', validation.valid, `${validation.node_count} nodes`)

// 3) 运行并等待完成，收集事件。
const run = (await api(`/workflows/${encodeURIComponent(workflow.id)}/runs`, { method: 'POST', body: {} })).payload
console.log('run:', run.run_id)
const events = []
let seq = 0
const finished = await waitFor(async () => {
  const page = (await api(`/runs/${encodeURIComponent(run.run_id)}/events?since_seq=${seq}&limit=1000`)).payload
  seq = page.last_seq
  events.push(...page.events)
  if (page.events.some((event) => event.type === 'run.finished')) return true
  const state = (await api(`/runs/${encodeURIComponent(run.run_id)}`)).payload.state
  if (['succeeded', 'failed', 'cancelled'].includes(state)) return true
  return false
}, '运行结束')
check('运行成功结束', finished, 'run.finished')

const artifactEvent = events.find((event) => event.type === 'node.artifact' && event.node_id === 'asset')
check('资产输入节点产生 node.artifact', Boolean(artifactEvent), artifactEvent ? artifactEvent.payload.asset_id : 'missing')
if (artifactEvent) {
  const payload = artifactEvent.payload
  check(
    '产物事件载荷符合契约',
    payload.asset_id === asset.asset_id &&
      payload.port_id === 'file' &&
      payload.mime_type === 'image/png' &&
      payload.size_bytes === png.length,
    JSON.stringify(payload),
  )
  check('产物事件不包含非法 path/sha256 字段', payload.path === undefined && payload.sha256 === undefined)
}

const nodes = (await api(`/runs/${encodeURIComponent(run.run_id)}/nodes`)).payload.nodes
const infoNode = nodes.find((node) => node.node_id === 'info')
check('资产信息节点成功', infoNode.state === 'succeeded', infoNode.state)
const summary = String(infoNode.outputs?.summary?.[0]?.value ?? '')
check(
  '资产信息摘要包含文件名/MIME',
  summary.includes('演示像素.png') && summary.includes('image/png'),
  summary,
)

// 4) 清理夹具工作流（资产保留，可复用）。
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'DELETE' })
console.log(`\n多模态资产验证通过：${passed} 项`)
