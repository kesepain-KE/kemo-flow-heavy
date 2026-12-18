// 独占临时库，同端口重启。校验真实页面、SQLite 检查点和宿主的父子运行关系。
import assert from 'node:assert/strict'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import puppeteer from 'puppeteer-core'
import { sandbox } from './support/base.mjs'
import { executablePath } from './support/browser.mjs'
import { startHost } from './support/host.mjs'
import { client, node, edge, until } from './support/workflow.mjs'

const data = path.join(sandbox, 'restart')
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1480, height: 900 } })
let host
try {
  host = await startHost(data)
  const { base } = host
  const restartPort = Number(new URL(base).port)
  const c = client(base)
  const { route } = await c.save('重启接续', [
    node('seed', 'text-tools/constant', { value: '只交付一次：42' }),
    node('gate', 'text-tools/approve'), node('report', 'text-tools/report'),
  ].map((n, i) => ({ ...n, position: { x: i * 300, y: 100 } })), [
    edge('seed', 'text', 'gate', 'text_in'), edge('gate', 'text_out', 'report', 'text_in'),
  ])
  const { run_id: first } = await c.api(route + '/runs', {})
  await c.state(first, 'waiting_interaction')
  const approval = async id => (await c.events(id)).find(e => e.type === 'node.interaction_requested').payload.interaction_id
  const original = await approval(first)
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.setDefaultTimeout(15000)
  const observe = (id, state) => page.waitForFunction((id, state) =>
    document.querySelector('.header .tab-badge')?.title === id &&
    document.querySelector('.header .status-pill')?.textContent === state, {}, id, state)
  await page.goto(base)
  await observe(first, 'waiting_interaction')
  await page.waitForSelector('.interaction-actions .accent')
  const approvalView = await page.$eval('.interaction-approve .interaction-field-label', el =>
    ({ style: getComputedStyle(el).whiteSpace, body: el.textContent }))
  assert.equal(approvalView.style, 'pre-wrap')
  assert.match(approvalView.body, /SHA-256：([a-f0-9]{64})\n只交付一次：42/)
  console.log('PASS 宿主实际提供的 Studio 展示审批摘要、完整正文并启用换行')
  await assert.rejects(startHost(data, { config: path.join(data, 'test.toml') }), /数据目录已被占用/)
  assert.equal((await c.api('runs/' + first)).state, 'waiting_interaction')
  await host.stop()
  await page.waitForFunction(() => document.querySelector('.connection')?.textContent === '重新连接中')
  host = await startHost(data, { restartPort })
  const old = await c.api('runs/' + first)
  assert.equal(old.state, 'interrupted')
  assert.equal(old.error.code, 'host_interrupted')
  const id = old.recovery.child_id
  assert.ok(id && id !== first)
  await c.state(id, 'waiting_interaction')
  await observe(id, 'waiting_interaction')
  await page.waitForSelector('[data-id="seed"] [data-node-state="succeeded"]')
  assert.notEqual(await approval(id), original)
  await c.api('runs/' + id + '/interactions/' + original, { decision: { approved: true } }, 404)
  await c.api('runs/' + first + '/resume', {}, 409)
  assert.equal((await c.api('runs')).runs.length, 2)
  const firstEvents = await c.events(first)
  assert.equal(firstEvents.at(-1).type, 'run.finished')
  assert.equal(firstEvents.at(-1).payload.state, 'interrupted')
  assert.ok(Number.isSafeInteger(firstEvents.at(-1).payload.duration_ms) && firstEvents.at(-1).payload.duration_ms >= 0)
  assert.equal(firstEvents.filter(e => e.type === 'run.finished').length, 1)
  const oldNodes = (await c.api('runs/' + first + '/nodes')).nodes
  assert.equal(oldNodes.find(n => n.node_id === 'gate').state, 'interrupted')
  assert.equal(oldNodes.find(n => n.node_id === 'seed').state, 'succeeded')
  await page.reload()
  await observe(id, 'waiting_interaction')
  await page.waitForSelector('.interaction-actions .accent')
  await page.click('.interaction-actions .accent')
  await c.state(id, 'succeeded')
  const events = await c.events(id)
  assert.equal(events[0].payload.automatic, true)
  assert.deepEqual(events.filter(e => e.type === 'node.started').map(e => e.node_id), ['gate', 'report'])
  assert.equal(events.filter(e => e.type === 'node.artifact').length, 1)
  console.log('PASS 拒绝第二宿主、封存旧任务、网页跟随子运行、旧审批失效、上游未重跑')
  await host.stop()
  host = await startHost(data, { restartPort })
  assert.equal((await c.api('runs')).runs.length, 2)
  assert.deepEqual(await c.events(first), firstEvents)

  const { run_id: manual } = await c.api(route + '/runs', {})
  await c.state(manual, 'waiting_interaction')
  await host.stop()
  host = await startHost(data, { restartPort, runtime: 'auto_resume = false\n' })
  assert.equal((await c.api('runs/active')).runs.length, 0)
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.connection')?.textContent === '已连接')
  // 刷新后可能先展示最新子运行；通过待确认列表显式打开中断父运行。
  try {
    await page.waitForSelector(`.recovery-list option[value="${manual}"]`, { timeout: 35000 })
    await page.select('.recovery-list', manual)
    await page.waitForSelector('.recovery-note button', { timeout: 35000 })
  } catch (error) {
    console.error('页面状态：', await page.evaluate(() => document.body.innerText))
    console.error('宿主状态：', JSON.stringify(await c.api('runs/active')))
    throw error
  }
  assert.equal(await page.$eval('.header .tab-badge', el => el.title), manual)
  assert.match(await page.$eval('.recovery-note', el => el.textContent), /已关闭自动恢复/)
  assert.equal(await page.$('.interaction-overlay'), null)
  page.once('dialog', d => d.accept())
  await page.click('.recovery-note button')
  const next = await until(async () => (await c.api('runs/' + manual)).recovery.child_id, '手动恢复')
  await c.state(next, 'waiting_interaction')
  await observe(next, 'waiting_interaction')
  await page.waitForSelector('.interaction-head .btn')
  await page.click('.interaction-head .btn')
  await c.state(next, 'cancelled')
  await host.stop()
  host = await startHost(data, { restartPort })
  assert.deepEqual((await c.api('runs/active')).runs, [])
  assert.deepEqual((await c.api('runs/active')).attention, [])
  assert.equal((await c.api('runs')).runs.length, 4)
  assert.deepEqual(errors, [])
  console.log('PASS 多次重启不重复拉起；关闭自动恢复时网页可确认接续；用户取消不复活')

  const risky = await c.save('未确认的智能体', [
    node('text', 'text-tools/constant', { value: '未确认的外部操作' }),
    node('agent', 'text-tools/agent_echo', { confirm: true }),
  ], [edge('text', 'text', 'agent', 'text_in')])
  const { run_id: uncertain } = await c.api(risky.route + '/runs', {})
  await c.state(uncertain, 'waiting_interaction')
  await host.stop()
  host = await startHost(data, { restartPort })
  const pending = await c.api('runs/active')
  assert.equal(pending.runs.length, 0)
  assert.equal(pending.attention[0].parent_id, uncertain)
  assert.match(pending.attention[0].reason, /agent.*副作用/)
  assert.equal((await c.api('runs')).runs.length, 5)
  const results = await Promise.all([0, 1].map(() => fetch(base + '/api/runs/' + uncertain + '/resume', {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
  })))
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
  const onlyChild = (await c.api('runs/' + uncertain)).recovery.child_id
  await c.state(onlyChild, 'waiting_interaction')
  assert.equal((await c.api('runs')).runs.length, 6)
  await c.api('runs/' + onlyChild + '/cancel', {})
  await c.state(onlyChild, 'cancelled')
  console.log('PASS 智能体执行中崩溃不自动重放；两个客户端并发手动恢复只创建一个子任务')

  let { run_id: repeated } = await c.api(route + '/runs', {})
  for (let depth = 0; depth <= 3; depth++) {
    await c.state(repeated, 'waiting_interaction')
    const prior = await c.events(repeated)
    assert.equal(prior[0].payload.restart.depth, depth)
    assert.equal(prior.find(e => e.type === 'node.started' && e.node_id === 'gate').payload.attempt, depth + 1)
    await host.stop()
    host = await startHost(data, { restartPort })
    const { recovery } = await c.api('runs/' + repeated)
    if (depth === 3) {
      assert.equal(recovery.child_id, null)
      assert.match(recovery.reason, /已连续自动恢复三次/)
    } else {
      assert.ok(recovery.child_id)
      repeated = recovery.child_id
    }
  }
  const { run_id: damaged } = await c.api(route + '/runs', {})
  await c.state(damaged, 'waiting_interaction')
  await host.stop()
  // 只更改已停机的隔离库，模拟一条损坏的事件序号。
  const db = new DatabaseSync(path.join(data, 'kemo.db'))
  try {
    assert.equal(db.prepare("UPDATE events SET event_json=json_set(event_json,'$.seq',99) WHERE run_id=? AND seq=2").run(damaged).changes, 1)
  } finally {
    db.close()
  }
  host = await startHost(data, { restartPort })
  const incomplete = (await c.api('runs/' + damaged)).recovery
  assert.equal(incomplete.child_id, null)
  assert.match(incomplete.reason, /不完整/)
  assert.equal((await c.api('runs/'+damaged+'/resume',{},409)).error.code,'checkpoint_invalid')
  assert.deepEqual((await c.api('runs/active')).runs, [])
  console.log('PASS 连续重启保留尝试序号，自动接续三次后停止；损坏的事件序列转人工核对')
} finally {
  await browser.close()
  await host?.stop()
}
