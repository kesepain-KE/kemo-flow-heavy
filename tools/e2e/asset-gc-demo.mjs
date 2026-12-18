// Phase 2 资产治理端到端验证（API 层）：
// 内容寻址资产 → Range 流式读取 → 运行产物引用 → GC 引用追踪（dry-run/实际删除）→ 手动删除保护。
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

async function waitFor(predicate, description, attempts = 240) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await predicate()
    if (result) return result
    await wait(250)
  }
  throw new Error(`等待超时：${description}`)
}

// 1) 上传一段唯一字节（1 KiB 随机内容，避免与历史资产内容哈希相同）。
const payload = crypto.randomBytes(1024)
const expectedSha = crypto.createHash('sha256').update(payload).digest('hex')
const upload = await fetch(
  `${BASE}/assets?file_name=${encodeURIComponent('范围测试.bin')}&source=e2e-gc`,
  { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: payload },
)
const uploaded = await upload.json()
check('上传资产返回 201', upload.status === 201)
const assetId = uploaded.asset.asset_id
check('asset_id 为内容哈希', assetId === `sha256:${expectedSha}`, assetId)
const contentUrl = `${BASE}/assets/${encodeURIComponent(assetId)}/content`

// 2) Range 流式读取。
const full = await fetch(contentUrl)
const fullBytes = Buffer.from(await full.arrayBuffer())
check('完整体下载字节一致', full.status === 200 && fullBytes.equals(payload), `${fullBytes.length} bytes`)
check('响应声明支持 Range', (full.headers.get('accept-ranges') ?? '') === 'bytes', full.headers.get('accept-ranges') ?? '')

const ranged = await fetch(contentUrl, { headers: { range: 'bytes=0-15' } })
const rangedBytes = Buffer.from(await ranged.arrayBuffer())
check(
  '首段 Range 返回 206',
  ranged.status === 206 &&
    ranged.headers.get('content-range') === `bytes 0-15/${payload.length}` &&
    rangedBytes.equals(payload.subarray(0, 16)),
  `${ranged.status} · ${ranged.headers.get('content-range')}`,
)

const suffix = await fetch(contentUrl, { headers: { range: 'bytes=-8' } })
const suffixBytes = Buffer.from(await suffix.arrayBuffer())
check(
  '尾部 Range 返回最后 8 字节',
  suffix.status === 206 && suffixBytes.equals(payload.subarray(payload.length - 8)),
  `${suffix.status}`,
)

const badRange = await fetch(contentUrl, { headers: { range: 'bytes=99999-100000' } })
check('不可满足 Range 返回 416', badRange.status === 416, `${badRange.status}`)

// 3) 运行一个产出文件产物的工作流，让资产库出现“被引用”的资产。
const created = await api('/workflows', { method: 'POST', body: { name: `资产治理演示 ${Date.now()}`, description: 'GC reference tracking' } })
const workflow = created.payload.workflow
const document = {
  ...workflow,
  description: '资产治理：运行产物引用资产 → GC 保留被引用资产。',
  nodes: [
    { id: 'seed', type: 'module', label: '文本常量', position: { x: 100, y: 160 }, config: { value: '资产治理引用测试' }, module: 'kemo.builtin.text-tools/constant' },
    { id: 'report', type: 'module', label: '报告输出', position: { x: 420, y: 160 }, config: {}, module: 'kemo.builtin.text-tools/report' },
  ],
  edges: [
    { id: 'edge_seed_report', source_node: 'seed', source_port: 'text', target_node: 'report', target_port: 'text_in', kind: 'data' },
  ],
}
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'PUT', body: document })
const run = (await api(`/workflows/${encodeURIComponent(workflow.id)}/runs`, { method: 'POST', body: {} })).payload
console.log('run:', run.run_id)
const events = []
let seq = 0
const finished = await waitFor(async () => {
  const page = (await api(`/runs/${encodeURIComponent(run.run_id)}/events?since_seq=${seq}&limit=1000`)).payload
  events.push(...page.events)
  seq = page.last_seq
  const terminal = page.events.find((event) => event.type === 'run.finished')
  if (terminal) return terminal
  const current = (await api(`/runs/${encodeURIComponent(run.run_id)}`)).payload.state
  return ['succeeded', 'failed', 'cancelled'].includes(current) ? { payload: { state: current } } : null
}, '运行结束')
check('引用工作流运行成功', finished.payload.state === 'succeeded', finished.payload.state)
const artifact = events.find((event) => event.type === 'node.artifact')
check('运行产生 node.artifact', Boolean(artifact), artifact?.payload?.asset_id ?? '')
const referencedAsset = artifact.payload.asset_id
const referencedContent = await fetch(`${BASE}/assets/${encodeURIComponent(referencedAsset)}/content`)
check('被引用产物内容可读取', referencedContent.status === 200, `${referencedContent.status}`)

// 4) dry-run GC：未引用资产进入候选，被引用产物保留。
const dry = (await api(`/assets/gc?grace_seconds=0&dry_run=true`, { method: 'POST', body: {} })).payload
check(
  'dry-run 标记未引用资产',
  dry.dry_run === true && dry.deleted_assets.includes(assetId),
  `scanned=${dry.scanned} deleted=${dry.deleted}`,
)
check('dry-run 保留被引用产物', !dry.deleted_assets.includes(referencedAsset))
const afterDry = await fetch(contentUrl)
check('dry-run 不实际删除内容', afterDry.status === 200, `${afterDry.status}`)

// 5) 实际 GC：未引用资产被删除，引用产物仍在。
const preview = (await api('/assets/gc?grace_seconds=0', { method: 'POST', body: {} })).payload
check('默认预览且只统计预计空间', preview.dry_run && preview.freed_bytes === 0 && preview.estimated_bytes >= payload.length && (await fetch(contentUrl)).ok)
const gc = (await api(`/assets/gc?grace_seconds=0&dry_run=false`, { method: 'POST', body: {} })).payload
check('实际 GC 删除未引用资产', !gc.dry_run && gc.deleted_assets.includes(assetId), `freed=${gc.freed_bytes} bytes`)
check('GC 不删除被引用产物', !gc.deleted_assets.includes(referencedAsset))
const gone = await fetch(contentUrl)
check('被回收资产内容返回 404', gone.status === 404, `${gone.status}`)
const stillThere = await fetch(`${BASE}/assets/${encodeURIComponent(referencedAsset)}/content`)
check('被引用产物内容仍可读取', stillThere.status === 200, `${stillThere.status}`)

// 6) 手动删除：被引用资产返回 409，未引用资产可删除且幂等 404。
const protectedDelete = await api(`/assets/${encodeURIComponent(referencedAsset)}`, { method: 'DELETE', expectError: true })
check('删除被引用资产返回 409', protectedDelete.status === 409, `${protectedDelete.payload?.error?.code ?? ''}`)

const orphan = crypto.randomBytes(64)
const orphanUpload = await fetch(`${BASE}/assets?file_name=orphan.bin&source=e2e-gc`, {
  method: 'POST',
  headers: { 'content-type': 'application/octet-stream' },
  body: orphan,
})
const orphanAsset = (await orphanUpload.json()).asset
const removed = await api(`/assets/${encodeURIComponent(orphanAsset.asset_id)}`, { method: 'DELETE' })
check('未引用资产可手动删除', removed.status === 200 && removed.payload.bytes_freed === orphan.length, JSON.stringify(removed.payload))
const orphanContent = await fetch(`${BASE}/assets/${encodeURIComponent(orphanAsset.asset_id)}/content`)
check('手动删除后内容为 404', orphanContent.status === 404, `${orphanContent.status}`)
const again = await api(`/assets/${encodeURIComponent(orphanAsset.asset_id)}`, { method: 'DELETE', expectError: true })
check('重复删除返回 404', again.status === 404, `${again.status}`)

// 7) 清理演示工作流（产物资产会因运行记录引用而保留，属于预期）。
await api(`/workflows/${encodeURIComponent(workflow.id)}`, { method: 'DELETE' })
console.log('fixture workflow deleted')

console.log(`\nASSET GC DEMO OK (${passed} checks)`)

