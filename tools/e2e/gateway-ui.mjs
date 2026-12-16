import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'
import { executablePath } from './support/browser.mjs'

import { base } from './support/base.mjs'
const out = process.env.UI_TEMP || path.join(import.meta.dirname, 'out')
fs.mkdirSync(out, { recursive: true })
const secret = 'test-session-' + Date.now()
const model = 'kemo-demo-chat'
const calls = []
const server = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== 'Bearer ' + secret) {
    res.writeHead(401).end('{"error":"unauthorized"}')
    return
  }
  if (req.url === '/model/models') {
    res.end(JSON.stringify({ protocol_version: '2.0', data: [{ id: model, task: 'llm' }, { id: 'vector-only', task: 'embedding' }] }))
    return
  }
  if (req.url !== '/model/responses') return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const request = JSON.parse(body)
  calls.push(request)
  res.end(JSON.stringify({ object: 'kemo.response', status: 'completed', request_id: request.request_id, model,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: '已生成摘要' }] }] }))
})
const api = (url, method = 'GET', data) => fetch(base + '/api/' + url, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
})
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1440, height: 900 } })
let route
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const { workflow } = await (await api('workflows', 'POST', { name: '文稿摘要 · 网关对话' })).json()
  route = 'workflows/' + workflow.id
  const node = (id, module, label, x, y, config = {}) => ({ id, type: 'module', module, label, config, position: { x, y } })
  const nodes = [
    node('api', 'kemo.builtin.text-tools/api_config', 'Kemo Gateway 配置', 0, 0),
    node('seed', 'kemo.builtin.text-tools/constant', '提示文本', 0, 158, { value: '概括这段文字。' }),
    node('chat', 'kemo.builtin.kemo-gateway/gateway_chat', 'Kemo Gateway 对话', 346, 50),
  ]
  const edges = [
    { id: 'e1', source_node: 'api', source_port: 'config', target_node: 'chat', target_port: 'model', kind: 'config' },
    { id: 'e2', source_node: 'seed', source_port: 'text', target_node: 'chat', target_port: 'text_in', kind: 'data' },
  ]
  assert.ok((await api(route, 'PUT', { ...workflow, nodes, edges })).ok)
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(base, { waitUntil: 'networkidle2' })
  await page.click('[data-id="api"] .node-title')
  await page.waitForSelector('#cfg-base_url')
  assert.equal(await page.$eval('#gateway-key', el => el.type), 'password')
  assert.equal(await page.$eval('.inspector', el => [...el.querySelectorAll('.json-editor')].some(x => x.checkVisibility())), false)
  await page.type('#cfg-base_url', origin)
  await page.click('.gateway-probe button')
  await page.waitForSelector('.gateway-probe .invalid')
  await page.type('#gateway-key', secret)
  await page.click('.gateway-probe button')
  await page.waitForSelector('#gateway-models option[value="' + model + '"]')
  await page.type('#cfg-model', model)
  await page.click('.effort button:nth-child(4)')
  await page.click('[data-id="chat"] .node-title')
  await page.click('.provider-link')
  await page.waitForSelector('#gateway-key')
  assert.ok(await page.$eval('#gateway-key', el => !!el.value))
  await page.click('.header .accent')
  await page.waitForSelector('.header .succeeded')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, model)
  assert.deepEqual(calls[0].reasoning, { enabled: true, effort: 'medium', return: 'auto' })
  const saved = await (await api(route)).json()
  assert.ok(!JSON.stringify(saved).includes(secret))
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(secret))
  const runId = await page.$eval('.header .tab-badge', el => el.title)
  for (const suffix of ['', '/events', '/nodes']) {
    const response = await api('runs/' + runId + suffix)
    assert.ok(response.ok && !(await response.text()).includes(secret))
  }
  const revision = saved.workflow.revision
  for (const [id, url, rev, expected] of [['api', origin, revision - 1, 409], ['api', origin + '0', revision, 400], ['seed', origin, revision, 400]]) {
    const response = await api(route + '/runs', 'POST', { revision: rev, gateway_keys: { [id]: { api_key: secret, base_url: url } } })
    assert.equal(response.status, expected)
    assert.ok(!(await response.text()).includes(secret))
  }
  await page.waitForSelector('.toast', { hidden: true })
  await page.screenshot({ path: path.join(out, 'gateway-studio.png') })
  await page.type('#cfg-base_url', '/')
  assert.equal(await page.$eval('#gateway-key', el => el.value.length), 0)
  page.once('dialog', dialog => dialog.accept())
  await page.reload({ waitUntil: 'networkidle2' })
  await page.click('[data-id="api"] .node-title')
  assert.equal(await page.$eval('#gateway-key', el => el.value.length), 0)
  await page.click('[data-id="chat"] .node-title')
  await page.click('.provider-link')
  await page.waitForSelector('#gateway-key')
  assert.equal(await page.$eval('#gateway-key', el => el.value.length), 0)
  await page.click('.workbench-settings')
  await page.click('.settings-tabs button:nth-child(2)')
  await page.click('#workbench-origin', { clickCount: 3 })
  await page.keyboard.press('Backspace')
  await page.type('#workbench-origin', origin)
  await page.type('#workbench-key', secret)
  await page.click('.gateway-settings .gateway-probe button')
  await page.waitForFunction(() => document.querySelector('.gateway-settings [role=status]')?.textContent.includes('2 个模型'))
  await page.keyboard.press('Escape')
  await page.click('.migrate-gateway')
  await page.waitForSelector('#workbench-key')
  await page.keyboard.press('Escape')
  await page.waitForSelector('[data-id="api"]', { hidden: true })
  await page.click('[aria-label="撤销"]')
  await page.waitForSelector('[data-id="api"]')
  await page.click('[aria-label="重做"]')
  await page.waitForSelector('[data-id="api"]', { hidden: true })
  await page.click('[data-id="chat"] .node-title')
  await page.waitForSelector('select#cfg-model')
  assert.equal(await page.$eval('#cfg-model', el => el.value), model)
  assert.equal(await page.$('#cfg-model option[value="vector-only"]'), null)
  assert.equal(await page.$('.inspector #gateway-key'), null)
  await page.click('.effort button:last-child')
  await page.click('.header .accent')
  await page.waitForSelector('.header .succeeded')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].reasoning.effort, 'high')
  const migrated = (await (await api(route)).json()).workflow
  assert.equal(migrated.nodes.length, 2)
  assert.equal(migrated.edges.length, 1)
  assert.ok(!JSON.stringify(migrated).includes(origin))
  assert.ok(!JSON.stringify(migrated).includes(secret))
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes(secret))
  await page.click('.inspector .provider-link')
  await page.waitForSelector('#workbench-key')
  await page.type('#workbench-origin', '/')
  assert.equal(await page.$eval('#workbench-key', el => el.value), '')
  console.log('PASS 工作台网关、旧图升级和撤销、任务目录筛选、无模型配置边独立运行、地址切换清除密钥')
  assert.deepEqual(errors, [])
  console.log('PASS 检测失败与模型发现、真实运行、思考程度、密钥隔离与清除、版本和地址校验')
} finally {
  await browser.close()
  server.close()
  if (route) await api(route, 'DELETE')
}
