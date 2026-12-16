// 浏览器只观察宿主。刷新、离线、关页均不创建、恢复或取消运行。
import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'
import { base } from './support/base.mjs'
import { executablePath } from './support/browser.mjs'
import { client, node, edge, until } from './support/workflow.mjs'

const c = client(base)
const { route } = await c.save('后台任务', [
  node('seed', 'text-tools/constant', { value: '刷新后只交付一次' }),
  node('slow', 'text-tools/slow', { ms: 3500 }),
  node('confirm', 'text-tools/approve'),
  node('report', 'text-tools/report'),
].map((item, i) => ({ ...item, position: { x: i * 300, y: 100 } })), [
  edge('seed', 'text', 'slow', 'text_in'), edge('slow', 'text', 'confirm', 'text_in'),
  edge('confirm', 'text_out', 'report', 'text_in'),
])
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1480, height: 900 } })
const errors = []
const writes = []
async function open() {
  const page = await browser.newPage()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname)
  })
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  return page
}
const active = async () => (await c.api('runs/active')).runs.map(r => r.run_id).sort()
const observe = (page, id, state) => page.waitForFunction((id, state) =>
  document.querySelector('.header .tab-badge')?.title === id &&
  document.querySelector('.header .status-pill')?.textContent === state, {}, id, state)
try {
  const page = await open()
  await page.waitForSelector('[data-id="seed"]')
  const posted = page.waitForResponse(r => r.url().endsWith(route + '/runs') && r.request().method() === 'POST')
  await page.click('.header .accent')
  const { run_id: first } = await (await posted).json()
  await observe(page, first, 'running')
  await page.waitForSelector('[data-id="slow"] [data-node-state="running"]')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await observe(page, first, 'running')
  await page.waitForSelector('.header .btn.danger')
  await page.close()
  assert.equal((await c.api('runs/' + first)).state, 'running')
  await c.api('workflows', { name: '更新但没在跑的工作流' })
  await c.state(first, 'waiting_interaction')
  assert.deepEqual(await active(), [first])
  const reopened = await open()
  await observe(reopened, first, 'waiting_interaction')
  await reopened.waitForSelector('.interaction-actions .accent')
  await reopened.waitForSelector('[data-id="seed"] [data-node-state="succeeded"]')
  assert.match(await reopened.$eval('.console-body', el => el.textContent), /node.interaction_requested/)
  console.log('PASS 运行中刷新、无页面时继续推进，空白新页接回原任务、节点和审批')

  const { run_id: second } = await c.api(route + '/runs', {})
  await c.state(second, 'waiting_interaction')
  assert.deepEqual(await active(), [first, second].sort())
  await reopened.reload({ waitUntil: 'domcontentloaded' })
  await observe(reopened, first, 'waiting_interaction')
  await reopened.waitForSelector('.interaction-actions .accent')
  assert.deepEqual(writes, ['/api/' + route + '/runs'])
  await reopened.setOfflineMode(true)
  await reopened.waitForFunction(() => document.querySelector('.connection')?.textContent === '重新连接中')
  await observe(reopened, first, 'waiting_interaction')
  await reopened.setOfflineMode(false)
  await reopened.waitForSelector('.connection.online')
  await reopened.click('.interaction-actions .accent')
  await c.state(first, 'succeeded')
  await observe(reopened, first, 'succeeded')
  const events = await c.events(first)
  assert.deepEqual(events.filter(e => e.type === 'node.started').map(e => e.node_id), ['seed', 'slow', 'confirm', 'report'])
  assert.equal(events.filter(e => e.type === 'node.interaction_resolved').length, 1)
  assert.equal(events.filter(e => e.type === 'node.artifact').length, 1)
  assert.deepEqual(await reopened.$$eval('.log-seq', els => els.map(el => Number(el.textContent))), events.map(e => e.seq))
  console.log('PASS 同图并发不串运行，断线重连后只审批一次、交付一次、事件不重不漏')

  assert.deepEqual(await active(), [second])
  await reopened.reload({ waitUntil: 'domcontentloaded' })
  await observe(reopened, second, 'waiting_interaction')
  await reopened.waitForSelector('.interaction-head .btn')
  await reopened.click('.interaction-head .btn')
  await c.state(second, 'cancelled')
  await observe(reopened, second, 'cancelled')
  await until(async () => (await active()).length === 0, '宿主释放已结束的任务')
  assert.deepEqual((await c.api('runs')).runs.map(r => r.run_id).sort(), [first, second].sort())
  assert.deepEqual(writes.filter(path => path.endsWith('/cancel')), ['/api/runs/' + second + '/cancel'])
  assert.ok(!writes.some(path => path.endsWith('/resume')))
  assert.deepEqual(errors, [])
  console.log('PASS 仅显式取消对应运行；刷新未调用检查点恢复，未创建额外运行')
} finally {
  await browser.close()
}
