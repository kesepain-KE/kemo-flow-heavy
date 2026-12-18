import assert from 'node:assert/strict'
import { base } from './support/base.mjs'
import { client, edge, node } from './support/workflow.mjs'

const { api, save, events, state } = client(base)
const results = []
async function check(name, test) {
  try { await test(); console.log('PASS', name) }
  catch (error) { console.error(name, error); results.push(name) }
}
const retry = await save('重试身份', [node('seed', 'text-tools/constant', { value: 'sample' }),
  node('flaky', 'text-tools/flaky', { behavior: { fail_times: 2 } })],
  [edge('seed', 'text', 'flaky', 'text_in')])
async function keyed(route, key) {
  const response = await fetch(base + '/api/' + route + '/runs', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key }, body: '{}' })
  return { status: response.status, ...await response.json() }
}
const pair = await Promise.all([1, 2].map(() => keyed(retry.route, 'same-request')))
const id = pair[0].run_id
await state(id, 'succeeded')
await check('重试身份与最终投影', async () => {
  const starts = (await events(id)).filter(e => e.type === 'node.started' && e.node_id === 'flaky')
  const last = (await api('runs/' + id + '/nodes')).nodes.find(n => n.node_id === 'flaky')
  assert.equal(last.attempt, 3)
  assert.equal(last.execution_id, starts.at(-1).execution_id)
  assert.ok(starts[0].payload.operation_id)
  assert.equal(new Set(starts.map(e => e.payload.operation_id)).size, 1)
  const second = (await api(retry.route + '/runs', {})).run_id
  await state(second, 'succeeded')
  assert.notEqual((await events(second)).find(e => e.type === 'node.started' && e.node_id === 'flaky').payload.operation_id, starts[0].payload.operation_id)
})
const gate = await save('执行授权', [node('seed', 'text-tools/constant', { value: 'sample' }),
  node('gate', 'text-tools/approve', { mode: 'authorize' }), node('report', 'text-tools/report')],
  [edge('seed', 'text', 'gate', 'text_in'), edge('gate', 'text_out', 'report', 'text_in')])
const wait = async rid => {
  await state(rid, 'waiting_interaction')
  return (await events(rid)).find(e => e.type === 'node.interaction_requested').payload.interaction_id
}
const run = async () => (await api(gate.route + '/runs', {})).run_id
await check('同键复用、跨请求冲突', async () => {
  assert.equal(pair[1].run_id, id)
  const other = await keyed(gate.route, 'same-request')
  assert.equal(other.status, 409)
})
await check('取消后并发恢复唯一', async () => {
  const parent = await run()
  await wait(parent)
  await api('runs/' + parent + '/cancel', {})
  await state(parent, 'cancelled')
  const responses = await Promise.all([1, 2].map(() => fetch(base + '/api/runs/' + parent + '/resume',
    { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })))
  for (const res of responses.filter(r => r.ok)) {
    const child = (await res.json()).run_id
    await wait(child)
    const op = async x => (await events(x)).find(e => e.type === 'node.started' && e.node_id === 'gate').payload.operation_id
    assert.equal(await op(child), await op(parent))
    await api('runs/' + child + '/cancel', {})
  }
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
})
await check('错误运行不消费审批', async () => {
  const rid = await run()
  const ticket = await wait(rid)
  const yes = { decision: { approved: true } }
  await api('runs/' + id + '/interactions/' + ticket, yes, 404)
  await api('runs/' + rid + '/interactions/' + ticket, yes)
  await state(rid, 'succeeded')
  assert.equal((await events(rid)).filter(e => e.type === 'node.artifact').length, 1)
})
await check('拒绝授权不派发报告', async () => {
  const rid = await run()
  await api('runs/' + rid + '/interactions/' + await wait(rid), { decision: { approved: false } })
  await state(rid, 'failed')
  assert.ok(!(await events(rid)).some(e => e.node_id === 'report' && e.type === 'node.started'))
})
await check('审批绑定完整正文、轮次、依赖目标及票据，独立分支不在授权范围内', async () => {
  const prefix='批准前请读到最后。'.repeat(20)
  const samples=[]
  for(const [tail,file] of [['甲','一'],['乙','一'],['乙','二']]){
    const flow=await save('审核'+tail+file,[
      node('seed','text-tools/constant',{value:prefix+tail}),
      node('other','text-tools/constant',{value:'与审批无关'}),
      node('gate','text-tools/approve'), node('report','text-tools/report',{file_name:file}),
    ],[edge('seed','text','gate','text_in'),edge('gate','text_out','report','text_in')])
    const rid=(await api(flow.route+'/runs',{})).run_id
    const ticket=await wait(rid)
    const ev=await events(rid)
    const {schema,scope}=ev.find(e=>e.type==='node.interaction_requested').payload
    assert.deepEqual(scope.targets.map(t=>t.node),['report'])
    assert.equal(scope.targets[0].file_name,file)
    assert.equal(scope.round,1)
    assert.equal(scope.operation_id,ev.find(e=>e.node_id==='gate'&&e.type==='node.started').payload.operation_id)
    assert.ok(schema.fields[0].label.endsWith(prefix+tail))
    assert.ok(!ev.some(e=>e.type==='node.log'&&JSON.stringify(e).includes(prefix.slice(0,30))))
    samples.push(scope)
    const uri='runs/'+rid+'/interactions/'+ticket
    await api(uri,{decision:{approved:true,values:{approve:false}}})
    await state(rid,'failed')
    const result=await events(rid)
    const decision=result.find(e=>e.type==='node.interaction_resolved')
    assert.equal(decision.payload.binding,scope.binding)
    assert.equal(decision.payload.decision.approved,false)
    assert.ok(!result.some(e=>e.node_id==='report'&&e.type==='node.started'))
    await api(uri,{decision:{approved:true}},404)
  }
  assert.notEqual(samples[0].text_sha256,samples[1].text_sha256)
  assert.equal(samples[1].text_sha256,samples[2].text_sha256)
  assert.notEqual(samples[1].targets[0].config_digest,samples[2].targets[0].config_digest)
  assert.equal(new Set(samples.map(s=>s.binding)).size,3)
})
await check('运行状态与就绪', async () => {
  assert.equal((await api('system/status')).ready, true)
})
await check('维护期间禁止提交、就绪降级、恢复接单', async () => {
  await api('system/maintenance', { enabled: true })
  try {
    await api('ready', undefined, 503)
    await api(gate.route + '/runs', {}, 503)
    assert.equal((await keyed(retry.route, 'same-request')).run_id, id)
  } finally {
    await api('system/maintenance', { enabled: false })
  }
  assert.equal((await api('ready')).ready, true)
})
await check('队列封顶和排队取消', async () => {
  const { max_active, max_queued } = await api('system/status')
  const pending = []
  try {
    for (let n = 0; n < max_active + max_queued; n++) pending.push(await run())
    await api(gate.route + '/runs', {}, 429)
    const last = pending.pop()
    await api('runs/' + last + '/cancel', {})
    await state(last, 'cancelled')
    assert.ok(!(await events(last)).some(e => e.type === 'node.started'))
  } finally {
    await Promise.all(pending.map(r => api('runs/' + r + '/cancel', {})))
    await Promise.all(pending.map(r => state(r, 'cancelled')))
  }
  assert.equal((await api('system/status')).waiting, 0)
})
assert.deepEqual(results, [])
