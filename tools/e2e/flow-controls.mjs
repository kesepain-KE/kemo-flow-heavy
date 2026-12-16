import assert from 'node:assert/strict'
import { base } from './support/base.mjs'
import { client, node, edge, until } from './support/workflow.mjs'

const c = client(base)
const text = (id, value) => node(id, 'text-tools/constant', { value })
const gate = (label, target, loop) => ({
  ...edge('counter', 'route', target, 'control'), id: 'gate_' + label, kind: 'control', label,
  ...(loop ? { loop: { max_iterations: 20 } } : {}),
})
const execute = async (route) => {
  const { run_id } = await c.api(route + '/runs', {})
  await c.state(run_id, 'succeeded')
  return c.events(run_id)
}
const { route: loop } = await c.save('循环轮次', [
  text('seed', '本轮数据'), node('counter', 'text-tools/loop_counter'), text('done', '结束'),
  node('parallel', 'text-tools/report'),
], [edge('seed', 'text', 'counter', 'text_in'), edge('seed', 'text', 'parallel', 'text_in'),
  gate('A', 'seed', true), gate('B', 'seed', true), gate('C', 'done')])
const events = await execute(loop)
const signals = list => list.filter(e => e.type === 'control.signal').map(e => e.payload.route)
assert.deepEqual(signals(events), ['A', 'A', 'B', 'B', 'B', 'C'])
assert.equal(events.filter(e => e.type === 'node.started' && e.node_id === 'done').length, 1)
assert.equal(events.filter(e => e.type === 'node.artifact').length, 1)
const { workflow } = await c.api(loop)
workflow.edges = [workflow.edges[0], gate('A', 'seed', true), gate('B', 'done')]
workflow.nodes.pop()
await c.api(loop, workflow, 200, 'PUT')
assert.deepEqual(signals(await execute(loop)), ['A', 'A', 'B'])
workflow.nodes[1].config = { start: 7, end: 5 }
await c.api(loop, workflow, 200, 'PUT')
assert.equal((await c.api(loop + '/validate', {})).valid, false)
console.log('PASS 循环分流 A/A/B/B/B/C、第三轮退出、并行支路不重放、反向阈值拒绝')

const { route: join } = await c.save('条件汇合', [
  text('a', '甲'), text('b', '乙'), text('c', '丙'), node('wait', 'text-tools/slow', { ms: 300 }),
  node('join', 'text-tools/all_of', { b: '乙' }), node('output', 'text-tools/report', { file_name: '合并结果.md' }),
  text('rejected', '未通过'),
], [edge('a', 'text', 'join', 'a'), edge('b', 'text', 'join', 'b'), edge('c', 'text', 'wait', 'text_in'),
  edge('wait', 'text', 'join', 'c'), edge('join', 'd', 'output', 'text_in'),
  { ...edge('join', 'skip', 'rejected', 'control'), kind: 'control' }])
const passed = await execute(join)
const file = passed.find(e => e.type === 'node.artifact')
assert.match(file.payload.file_name, /^合并结果 \(.*\)\.md$/)
assert.ok((await c.download(file)).toString().includes('甲\n乙\n丙'))
assert.ok(passed.find(e => e.type === 'node.started' && e.node_id === 'join').seq >
  passed.find(e => e.type === 'node.succeeded' && e.node_id === 'wait').seq)
assert.ok(!passed.some(e => e.type === 'node.started' && e.node_id === 'rejected'))
const { workflow: changed } = await c.api(join)
changed.nodes.find(n => n.id === 'join').config.b = '不匹配'
await c.api(join, changed, 200, 'PUT')
const rejected = await execute(join)
assert.ok(!rejected.some(e => e.type === 'node.started' && e.node_id === 'output'))
assert.ok(rejected.some(e => e.type === 'node.started' && e.node_id === 'rejected'))
console.log('PASS 等待慢分支、D 按输入顺序输出、未满足时仅走拒绝路径')

const at = new Date(Date.now() + 2600).toISOString()
const { route: timed } = await c.save('无人值守', [
  node('clock', 'text-tools/timer', { enabled: true, mode: 'once', at }), node('report', 'text-tools/report'),
], [edge('clock', 'time', 'report', 'text_in')])
const status = async () => (await c.api(timed + '/timer')).timer
assert.equal((await status()).next_at, Date.parse(at))
const id = await until(async () => (await status()).last_run, '宿主定时运行')
await c.state(id, 'succeeded')
assert.equal((await c.events(id))[0].payload.trigger, 'timer')
assert.equal((await status()).next_at, null)
const { workflow: doc } = await c.api(timed)
await c.api(timed, doc, 200, 'PUT')
assert.equal((await status()).next_at, null)
doc.nodes[0].config = { enabled: true, mode: 'interval', minutes: 1 }
await c.api(timed, doc, 200, 'PUT')
const first = (await status()).next_at
assert.ok(first > Date.now() + 50000)
await c.api(timed, doc, 200, 'PUT')
assert.equal((await status()).next_at, first)
doc.nodes[0].config.minutes = 0
await c.api(timed, doc, 409, 'PUT')
assert.equal((await status()).next_at, first)
doc.nodes[0].config.enabled = false
await c.api(timed, doc, 200, 'PUT')
assert.equal(await status(), null)
console.log('PASS 无网页按时启动、一次性防重、重存不漂移、非法计划原子回滚、停用')
