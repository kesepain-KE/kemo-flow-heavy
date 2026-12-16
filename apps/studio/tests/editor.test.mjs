import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 复用 Studio 自己的 TypeScript 转换和 @kemo/client 别名，不监听端口或挂载页面。
const vite = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)),
  server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
})
after(() => vite.close())
const { terminalHistory } = await vite.ssrLoadModule('/src/lib/terminalHistory.ts')
const { controlPath } = await vite.ssrLoadModule('/src/lib/controlPath.ts')
const { applyInteractions, renameEditor } = await vite.ssrLoadModule('/src/lib/editors.ts')
const { deliveryMode, deliveryConflicts, docToNodes, docToEdges, nodesToDoc } = await vite.ssrLoadModule('/src/lib/flow.ts')
const { artifactFromEvent, assetContentUrl } = await vite.ssrLoadModule('/src/lib/assets.ts')

const ask = id => ({ type: 'node.interaction_requested', payload: { interaction_id: id, schema: { title: id } } })
const done = id => ({ type: 'node.interaction_resolved', payload: { interaction_id: id } })

test('并行授权去重；旧请求迟到不会关闭新表单或复位其提交状态', () => {
  const queue = applyInteractions([], [ask('A'), ask('B'), ask('A')])
  assert.deepEqual(queue.map(r => r.schema.title), ['A', 'B'])
  const next = applyInteractions(queue, [done('A')])
  const busy = [{ ...next[0], busy: true }]
  assert.deepEqual(applyInteractions(busy, [done('A'), ask('B')]), [{ interactionId: 'B', schema: { title: 'B' }, busy: true }])
  assert.equal(queue.length, 2)
})

test('恢复历史和分批收事件得到同样的待处理项；后请求先完成不影响队首', () => {
  const events = [ask('a'), ask('b'), done('b'), ask('c'), done('a')]
  const split = applyInteractions([], events.slice(0, 3))
  assert.deepEqual(split.map(item => item.interactionId), ['a'])
  assert.deepEqual(applyInteractions(split, events.slice(3)), applyInteractions([], events))
  assert.deepEqual(applyInteractions([], events).map(item => item.interactionId), ['c'])
})

test('重命名后撤销栈和重做栈不带回旧文件名，保留未保存的节点配置', () => {
  const frame = { details: { name: '原名' }, nodes: [{ config: { draft: true } }] }
  const editor = { ...frame, workflow: { id: 'wf', revision: 1 }, past: [frame], future: [frame], dirty: true }
  const renamed = renameEditor(editor, '新名', 2)
  for (const state of [renamed, renamed.past[0], renamed.future[0]]) {
    assert.equal(state.details.name, '新名')
    assert.equal(state.nodes[0].config.draft, true)
  }
  assert.equal(renamed.workflow.revision, 2)
  assert.equal(renamed.dirty, true)
  assert.equal(frame.details.name, '原名')
})

test('切换交付方式只标记冲突，不修改连线；关闭工具和旧契约分别处理', () => {
  const module = { ref: 'kemo.builtin.kemo-gateway/gateway_agent', outputs: [{ id: 'file' }, { id: 'files' }] }
  const data = { module, label: '研读', config: { output_file: '研究.md' } }
  const nodes = [{ id: 'a', data }]
  const edges = ['text', 'file', 'files'].map(id => Object.freeze({ source: 'a', id, sourceHandle: id }))
  const invalid = () => [...deliveryConflicts(nodes, edges).keys()]
  assert.deepEqual(invalid(), ['files'])
  data.config.delivery = 'auto'
  assert.deepEqual(invalid(), ['file'])
  data.config.tools = false
  assert.deepEqual(invalid(), ['file', 'files'])
  assert.equal(deliveryMode({}), 'text')
  module.outputs.pop()
  assert.deepEqual(invalid(), [])
})

test('画布往返保留控制边、回环上限和端口；不把运行高亮与选区写回工作流', () => {
  const module = { ref: 'demo/echo', display: { name: '回声' } }
  const doc = { id: 'wf', revision: 2, nodes: ['a', 'b'].map(id => ({
    id, label: id, module: module.ref, type: 'module', position: { x: 1, y: 2 }, config: { value: id },
  })), edges: [{ id: 'loop', kind: 'control', source_node: 'b', target_node: 'a', source_port: 'out',
    target_port: 'in', label: '继续', loop: { max_iterations: 4 } }] }
  const nodes = docToNodes(doc, new Map([[module.ref, module]]))
  nodes[0].data.state = 'failed'
  nodes[1].selected = true
  assert.deepEqual(nodesToDoc(doc, nodes, docToEdges(doc)), doc)
  assert.throws(() => docToNodes(doc, new Map()), /未注册模块/)
})

test('同一内容按运行和事件定位，不把下载文件名当作可信选择器', () => {
  const ref = { type: 'node.artifact', payload: { asset_id: 'sha256:abc', file_name: '结果.md' } }
  for (const [run_id, seq] of [['run_a', 1], ['run_b', 42]]) {
    const artifact = artifactFromEvent({ ...ref, run_id, seq })
    const url = new URL(assetContentUrl(artifact, true), 'http://localhost')
    assert.equal(url.searchParams.get('run_id'), run_id)
    assert.equal(url.searchParams.get('seq'), String(seq))
    assert.equal(url.searchParams.get('download'), 'true')
    assert.equal(url.searchParams.has('file_name'), false)
  }
  assert.equal(artifactFromEvent({ ...ref, type: 'node.log' }), null)
})

test('回环避开较高的源节点，多条回环分层，普通控制线留在内侧', () => {
  const bounds = { source: { x: 560, y: 105 }, target: { x: 20, y: 180 },
    targetLeft: 0, targetRight: 216, sourceBottom: 300, lane: 0 }
  const normal = controlPath({ ...bounds, loop: false })
  const first = controlPath({ ...bounds, loop: true })
  const second = controlPath({ ...bounds, loop: true, lane: 1 })
  assert.ok(normal.labelY > bounds.sourceBottom)
  assert.ok(first.labelY > normal.labelY + 24)
  assert.ok(second.labelY > first.labelY + 24)
  for (const route of [normal, first, second]) {
    assert.ok(route.labelX > bounds.target.x && route.labelX < bounds.source.x)
    assert.ok(route.path.endsWith(' L 20 180'))
  }
})

test('控制口水平距离很小时圆角自动收小，正向分支有余量时不绕远', () => {
  const bounds = { source: { x: 220, y: 150 }, target: { x: 241, y: 210 },
    targetLeft: 221, targetRight: 437, sourceBottom: 200, lane: 0, loop: false }
  const narrow = controlPath(bounds)
  assert.ok(narrow.labelY > bounds.target.y)
  assert.doesNotMatch(narrow.path, /NaN|Infinity/)
  const direct = controlPath({ ...bounds, target: { x: 350, y: 120 }, targetLeft: 330, targetRight: 546 })
  assert.equal(direct.labelY, bounds.source.y)
  assert.ok(direct.labelX > bounds.source.x && direct.labelX < 350)
})

const screen = (...lines) => ({ mode: 'pty', lines: lines.map(t => t ? [[t, 2, -1, 1]] : []) })
test('终端把滚出顶部的行拼回历史：不复制加载动画、原地改写和固定状态栏', () => {
  const frames = [
    screen('开始', '', '读取', '转动 1', '──', '路径'),
    screen('开始', '', '读取', '转动 2', '──', '路径'),
    screen('', '读取', '核对', '转动 3', '──', '路径'),
    screen('核对', '生成', '完成', '', '──', '路径'),
  ]
  const { rows, offsets } = terminalHistory(frames)
  assert.deepEqual(offsets, [0, 0, 1, 3])
  assert.deepEqual(rows, frames[0].lines.slice(0, 3))
  assert.equal(rows[0][0][1], 2)
})
test('终端回看保留整屏翻页、重复正文和逐字输出，历史游标不包含未来行', () => {
  const frames = [
    screen('第一行', '重复', '重复', '── 工作中', '路径'),
    screen('全新', '另一屏', '──', '路径'),
    screen('全新的一段', '另一屏', '──', '路径'),
    screen('另一屏', '结束'),
  ]
  const { rows, offsets } = terminalHistory(frames)
  assert.deepEqual(offsets, [0, 3, 3, 4])
  assert.deepEqual(rows.map(line => line[0][0]), ['第一行', '重复', '重复', '全新的一段'])
})
