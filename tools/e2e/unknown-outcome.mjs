import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { sandbox } from './support/base.mjs'
import { startHost, root, exe, testEnv } from './support/host.mjs'
import { client, node, edge } from './support/workflow.mjs'
import { mock, gatewayBase, GATEWAY_KEY, GATEWAY_MODEL, requests } from './support/gateway.mjs'

const data = path.join(sandbox, 'lost-response')
let host
let received = 0
// 目录请求正常，模型请求收完正文后立即断开，不返回回执。
const [handler] = mock.listeners('request')
mock.removeListener('request', handler)
mock.on('request', (req, res) => {
  if (req.url !== '/model/responses') return handler(req, res)
  req.on('end', () => { received++; res.destroy() })
  req.resume()
})
try {
  const digest = execFileSync(exe, ['gateway', 'digest'], { cwd: root, env: testEnv(), encoding: 'utf8' }).trim()
  const gateway = { origin: gatewayBase, key: GATEWAY_KEY, digest }
  host = await startHost(data, { gateway })
  let c = client(host.base)
  const { route } = await c.save('丢失模型回执', [
    node('seed', 'text-tools/constant', { value: 'offline' }),
    node('model', 'text-tools/api_config', { model: GATEWAY_MODEL }),
    node('chat', 'kemo-gateway/gateway_chat'),
  ], [edge('seed', 'text', 'chat', 'text_in'), { ...edge('model', 'config', 'chat', 'model'), kind: 'config' }])
  const submit = () => fetch(host.base + '/api/' + route + '/runs', {
    method: 'POST', headers: { 'Idempotency-Key': 'one-offline-operation' },
  }).then(r => r.json())
  const { run_id: id } = await submit()
  await c.state(id, 'failed')
  assert.equal(received, 1)
  const entries = (await c.api('runs/' + id + '/operations')).operations
  assert.equal(entries.length, 1)
  assert.equal(entries[0].state, 'outcome_unknown')
  assert.equal(entries[0].receipt, null)
  assert.ok(!JSON.stringify(entries).includes(GATEWAY_KEY))
  await host.stop()
  host = await startHost(data, { gateway })
  c = client(host.base)
  assert.equal((await submit()).run_id, id)
  const summary = await c.api('system/status')
  assert.equal(summary.outcome_unknown, 1)
  assert.equal(summary.review[0].operation_id, entries[0].operation_id)
  const blocked = await c.api('runs/' + id + '/resume', {}, 409)
  assert.equal(blocked.error.code, 'outcome_unknown')
  assert.equal((await c.api('runs')).runs.length, 1)
  assert.equal(received, 1)
  console.log('PASS 网关收到一次、回执丢失、重启后同键复用、无重放或额外子运行')
  await host.stop()
  mock.removeAllListeners('request')
  mock.on('request', handler)
  const db = new DatabaseSync(path.join(data,'kemo.db'))
  try {
    db.exec(`CREATE TRIGGER reject_commit BEFORE INSERT ON events WHEN
      (json_extract(NEW.event_json,'$.type')='node.interaction_resolved'
       OR (json_extract(NEW.event_json,'$.type')='node.succeeded' AND json_extract(NEW.event_json,'$.node_id')='chat'))
      BEGIN SELECT RAISE(ABORT,'lost commit'); END`)
  } finally { db.close() }
  host = await startHost(data, { gateway })
  c = client(host.base)
  const calls = () => requests.filter(r => r.url === '/model/responses').length
  const { run_id: done } = await c.api(route+'/runs', {})
  await c.state(done,'failed')
  assert.equal(calls(),1)
  assert.equal((await c.api('runs/'+done+'/operations')).operations[0].state,'completed')
  assert.equal((await c.api('runs/'+done+'/resume',{},409)).error.code,'delivery_incomplete')
  assert.equal(calls(),1)
  console.log('PASS 模拟网关正常返回但本地提交失败：先核对，不创建子运行、不重复调用')

  const native = await c.save('仅限隔离故障测试的原生工具票据', [
    node('seed','text-tools/constant',{value:'offline'}),
    node('pi','kemo-gateway/gateway_agent',{agent:'Pi',model:GATEWAY_MODEL,delivery:'text'}),
  ], [edge('seed','text','pi','text_in')])
  const {run_id: paused} = await c.api(native.route+'/runs',{})
  await c.state(paused,'waiting_interaction')
  const ticket=(await c.events(paused)).find(e=>e.type==='node.interaction_requested').payload
  assert.equal(ticket.schema.fields[0].id,'native')
  assert.ok(ticket.scope.binding)
  await c.api('runs/'+paused+'/interactions/'+ticket.interaction_id,{decision:{approved:true}})
  await c.state(paused,'failed')
  assert.equal(calls(),1)
  assert.ok(!(await c.events(paused)).some(e=>e.type==='node.interaction_resolved'))
  assert.equal((await c.api('runs/'+paused+'/resume',{},409)).error.code,'outcome_unknown')
  assert.equal((await c.api('runs')).runs.length,3)
  console.log('PASS 模拟网关下原生工具应答无法持久化，未发起模型请求，拒绝重放')
} finally {
  await host?.stop()
  mock.close()
}
