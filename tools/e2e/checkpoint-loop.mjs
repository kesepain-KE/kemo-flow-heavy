// 用已停止的独立测试库保留第一次回环提交后下一轮启动前后相邻的两个合法事件前缀。
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sandbox } from './support/base.mjs'
import { startHost } from './support/host.mjs'
import { client, node, edge, until } from './support/workflow.mjs'

const n = (id, type, config) => node(id, 'text-tools/' + type, config)
async function probe(mode, started) {
  const inside = mode === 'inside'
  const approval = mode !== 'plain'
  const folder = path.join(sandbox, mode + '-' + started)
  const start = () => startHost(folder, { runtime: 'auto_resume = false\n' })
  let host = await start()
  try {
    let c = client(host.base)
    const { route } = await c.save('审批与回环', [
      n('seed', 'constant', { value: 'alpha' }),
      ...(approval ? [n('approval', 'approve', { mode: mode === 'opinion' ? mode : 'authorize' })] : []),
      n('upper', 'upper'), n('gate', 'loop_gate', { route: 'retry' }),
    ], [
      ...(approval ? [edge('seed', 'text', 'approval', 'text_in'), edge('approval', 'text_out', 'upper', 'text_in')]
        : [edge('seed', 'text', 'upper', 'text_in')]),
      edge('upper', 'text', 'gate', 'text_in'),
      { ...edge('gate', 'route', inside ? 'approval' : 'upper', 'control'),
        kind: 'control', label: 'retry', loop: { max_iterations: 2 } },
    ])
    const { run_id: id } = await c.api(route + '/runs', {})
    const tickets = async run => (await c.events(run)).filter(e => e.type === 'node.interaction_requested')
    let old
    if (approval) {
      await c.state(id, 'waiting_interaction')
      const request = (await tickets(id))[0].payload
      assert.deepEqual(request.scope.targets.map(t => t.node).sort(), ['gate', 'upper'])
      old = request.interaction_id
      await c.api('runs/' + id + '/interactions/' + old, { decision: { approved: true } })
    }
    if (inside) await until(async () => (await tickets(id)).length === 2, '第二次审批')
    else assert.equal((await c.state(id, 'failed')).error.code, 'LOOP_BUDGET_EXCEEDED')
    const events = await c.events(id)
    const loop = events.find(e => e.type === 'loop.iteration')
    const committed = events.find(e => e.type === 'node.succeeded' && e.execution_id === loop.execution_id)
    const next = events.find(e => e.type === 'node.started' && e.payload.attempt === 2)
    assert.ok(committed.seq < next.seq)
    assert.equal(next.node_id, inside ? 'approval' : 'upper')
    await host.stop()
    const db = new DatabaseSync(path.join(folder, 'kemo.db'))
    try {
      assert.deepEqual(db.prepare('SELECT run_id FROM runs').all().map(r => r.run_id), [id])
      db.exec('BEGIN IMMEDIATE')
      db.prepare('DELETE FROM events WHERE run_id=? AND seq>?').run(id, started ? next.seq : committed.seq)
      db.prepare('DELETE FROM node_runs WHERE run_id=? AND attempt>1 AND execution_id<>?').run(id, started ? next.execution_id : '')
      if (started) {
        const mark = db.prepare("UPDATE node_runs SET state='running',outputs_json=NULL,error_json=NULL,finished_at=NULL WHERE execution_id=?")
        assert.equal(mark.run(next.execution_id).changes, 1)
      }
      db.prepare("UPDATE runs SET state='running',error_json=NULL WHERE run_id=?").run(id)
      db.exec('COMMIT')
    } finally { db.close() }
    host = await start()
    c = client(host.base)
    assert.equal((await c.api('runs/' + id)).state, 'interrupted')
    const resume = 'runs/' + id + '/resume'
    if (mode === 'outside') {
      assert.equal((await c.api(resume, {}, 409)).error.code, 'checkpoint_invalid')
      assert.equal((await c.api('runs')).runs.length, 1)
    } else {
      const { run_id: child } = await c.api(resume, {})
      if (inside) {
        await c.state(child, 'waiting_interaction')
        assert.notEqual((await tickets(child))[0].payload.interaction_id, old)
        assert.deepEqual((await c.events(child)).filter(e => e.type === 'node.started').map(e => e.node_id), ['approval'])
        await c.api('runs/' + child + '/cancel', {})
        await c.state(child, 'cancelled')
      } else {
        assert.equal((await c.state(child, 'failed')).error.code, 'LOOP_BUDGET_EXCEEDED')
        assert.equal((await c.events(child)).filter(e => e.type === 'loop.iteration').length, 1)
        assert.equal((await tickets(child)).length, 0)
      }
    }
    console.log('PASS', mode, started ? 'after start' : 'before start')
  } finally { await host.stop() }
}

for (const mode of ['outside', 'inside', 'opinion', 'plain']) {
  for (const started of [false, true]) await probe(mode, started)
}
