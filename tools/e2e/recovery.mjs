// 只在已停止的隔离数据库中构造旧版检查点，不向业务代码添加测试入口。
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sandbox } from './support/base.mjs'
import { startHost } from './support/host.mjs'
import { client, node, edge } from './support/workflow.mjs'

const data = path.join(sandbox, 'recovery')
let host = await startHost(data)
try {
  let c = client(host.base)
  const { route } = await c.save('中断与恢复', [
    node('seed', 'text-tools/constant', { value: '重启后交付：42' }),
    node('confirm', 'text-tools/approve'), node('report', 'text-tools/report'),
  ], [edge('seed', 'text', 'confirm', 'text_in'), edge('confirm', 'text_out', 'report', 'text_in')])
  const { run_id: parent } = await c.api(route + '/runs', {})
  await c.state(parent, 'waiting_interaction')
  const old = (await c.events(parent)).find(e => e.type === 'node.interaction_requested').payload.interaction_id
  const crash = process.env.KEMO_TEST_CRASH === '1'
  if (!crash) {
    await c.api('runs/' + parent + '/cancel', {})
    await c.state(parent, 'cancelled')
  }
  await host.stop()
  host = await startHost(data, { runtime: 'auto_resume = false\n' })
  c = client(host.base)
  assert.equal((await c.api(route)).workflow.nodes.length, 3)
  if (crash) {
    const reopened = await c.api('runs/' + parent)
    console.log('强制终止宿主后重新打开：' + reopened.state)
    assert.equal(reopened.state, 'interrupted', '原宿主已退出，旧审批不应永久挂起')
    assert.match(reopened.recovery.reason, /关闭自动恢复/)
    assert.equal((await c.api('runs/active')).runs.length, 0)
    assert.equal((await c.events(parent)).filter(e => e.type === 'run.finished').length, 1)
  }
  const resumed = await c.api('runs/' + parent + '/resume', {})
  assert.equal(resumed.parent_run_id, parent)
  const id = resumed.run_id
  await c.state(id, 'waiting_interaction')
  const pending = (await c.events(id)).find(e => e.type === 'node.interaction_requested').payload.interaction_id
  assert.notEqual(pending, old)
  const respond = token => 'runs/' + id + '/interactions/' + token
  const approve = { decision: { approved: true } }
  await c.api(respond(old), approve, 404)
  assert.equal((await c.api('runs/' + id)).state, 'waiting_interaction')
  await c.api(respond(pending), approve)
  await c.state(id, 'succeeded')
  const events = await c.events(id)
  assert.deepEqual(events.filter(e => e.type === 'node.started').map(e => e.node_id), ['confirm', 'report'])
  const files = events.filter(e => e.type === 'node.artifact')
  assert.equal(files.length, 1)
  const content = await c.download(files[0])
  assert.match(content.toString(), /重启后交付：42/)
  console.log('PASS 跨进程恢复、拒绝旧授权、只重跑未完成节点并交付一次')

  // 复制终态记录并置入新版校验前允许的旧输出，两个缺陷不能合并成同一条断言。
  await host.stop()
  const db = new DatabaseSync(path.join(data, 'kemo.db'))
  try {
    const snapshot = JSON.parse(db.prepare('SELECT snapshot_json FROM runs WHERE run_id=?').get(id).snapshot_json)
    snapshot.nodes = [node('seed', 'text-tools/constant', { value: '任务' }),
      node('writer', 'kemo-gateway/gateway_agent', { model: 'offline', delivery: 'auto' }),
      node('reader', 'kemo-gateway/gateway_agent', { model: 'offline', delivery: 'text' })]
    snapshot.edges = [edge('seed', 'text', 'writer', 'text_in'), edge('writer', 'text', 'reader', 'text_in'),
      edge('writer', 'files', 'reader', 'sources')]
    for (const [variant, outputs] of [['missing', {}], ['empty', { files: [] }]]) {
      const key = 'run_legacy_' + variant
      db.prepare('INSERT INTO runs SELECT ?, workflow_id, workflow_revision, ?, state, error_json, created_at, updated_at FROM runs WHERE run_id=?')
        .run(key, JSON.stringify(snapshot), id)
      const result = db.prepare("INSERT INTO node_runs SELECT ?, 'writer', execution_id, attempt, state, inputs_json, ?, error_json, started_at, finished_at FROM node_runs WHERE run_id=? AND node_id='report'")
        .run(key, JSON.stringify(outputs), id)
      assert.equal(result.changes, 1)
    }
  } finally {
    db.close()
  }
  host = await startHost(data)
  c = client(host.base)
  const runs = async () => (await c.api('runs')).runs.map(r => r.run_id).sort()
  const before = await runs()
  for (const variant of ['missing', 'empty']) {
    const rejected = await c.api('runs/run_legacy_' + variant + '/resume', {}, 409)
    assert.equal(rejected.error.code, 'checkpoint_missing_file')
    assert.deepEqual(await runs(), before)
  }
  assert.deepEqual(await c.download(files[0]), content)
  const retry = await c.api('runs/' + id + '/resume', {})
  await c.state(retry.run_id, 'succeeded')
  assert.ok(!(await c.events(retry.run_id)).some(e => ['node.started', 'node.artifact'].includes(e.type)))
  console.log('PASS 缺文件和空文件组都返回 409，不创建子运行；重开库后资产一致、有效快照仍可恢复')
} finally {
  await host.stop()
}
