// 所有凭据均为本次隔离测试随机生成，不读取工作台配置，也不截图输入值。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'
import { sandbox } from './support/base.mjs'
import { executablePath } from './support/browser.mjs'
import { startHost } from './support/host.mjs'
import { client, node, edge } from './support/workflow.mjs'

const auth = { token: randomUUID(), password: randomUUID() }
const account = { username: 'operator', password: auth.password }
const data = path.join(sandbox, 'auth')
const start = (token, user, restartPort = 0, secure = false) => startHost(data, { auth, restartPort,
  runtime: '\n[auth]\ntoken_enabled=' + token + '\nuser_enabled=' + user + '\nusername="operator"\ncookie_secure=' + secure + '\n' })
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1440, height: 900 } })
let host
const errors = []
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(30000)
  page.on('pageerror', e => errors.push(e.message))
  const stage = async name => {
    await page.waitForFunction(name => document.getElementById('access-title')?.textContent === name, {}, name)
    await page.waitForFunction(() => document.activeElement?.tagName === 'INPUT')
  }
  const shot = async name => {
    await delay(300)
    assert.ok(await page.$$eval('.access-form input', fields => fields.every(f => !f.value)))
    await page.screenshot({ path: path.join(process.env.UI_TEMP, 'auth-' + name + '.png') })
  }
  const submit = async (secret, user) => {
    if (user) await page.type('input[name=username]', user)
    await page.type('input[name=secret]', secret)
    await page.keyboard.press('Enter')
  }
  const req = (route, body, cookie, extra = {}) => fetch(host.base + '/api/' + route, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra },
  })
  const session = r => r.headers.get('set-cookie').split(';')[0]
  const ready = () => page.waitForSelector('.header .connection.online')
  host = await start(false, false)
  const { route } = await client(host.base).save('认证回归', [
    node('seed', 'text-tools/constant', { value: '无需重复执行' }), node('gate', 'text-tools/approve'),
  ], [edge('seed', 'text', 'gate', 'text_in')])
  await page.goto(host.base)
  await ready()
  assert.equal(await page.$('.access-form'), null)
  await host.stop()
  host = await start(true, true)
  const port = Number(new URL(host.base).port)
  for (const endpoint of ['workflows', 'resources', 'models', 'runs/active', 'runs/old/events', 'assets/ref/content',
    'packages/kemo.builtin.media-tools/ui/asset-panel.html']) {
    assert.equal((await req(endpoint)).status, 401, endpoint)
  }
  if (process.platform === 'win32') assert.equal((await req('artifacts/save', {})).status, 401)
  assert.equal((await req('auth/login', account)).status, 409)
  assert.equal((await req('auth/token', { token: auth.token }, null, { origin: 'https://other.invalid' })).status, 403)
  const first = await req('auth/token', { token: auth.token })
  assert.equal((await first.json()).stage, 'user')
  assert.match(first.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
  const ticket = session(first)
  assert.equal((await req('workflows', null, ticket)).status, 401)
  assert.equal((await req('auth/login', { ...account, password: 'wrong' }, ticket)).status, 401)
  const login = await req('auth/login', account, ticket)
  const cookie = session(login)
  assert.notEqual(ticket, cookie)
  assert.equal((await req('auth/login', account, ticket)).status, 409)
  assert.equal((await req('resources', null, cookie)).status, 200)
  const upload = await fetch(host.base + '/api/assets?file_name=private.txt', {
    method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: 'auth-only document',
  })
  assert.equal(upload.status, 201)
  const asset = 'assets/' + encodeURIComponent((await upload.json()).asset.asset_id) + '/content'
  const content = await req(asset, null, cookie)
  assert.equal(content.headers.get('cache-control'), 'no-store')
  assert.equal(await content.text(), 'auth-only document')
  assert.equal((await req('workflows', { name: '拒绝跨站写入' }, cookie, { origin: 'https://other.invalid' })).status, 403)
  assert.equal((await req('auth/logout', {}, cookie)).status, 200)
  assert.equal((await req('resources', null, cookie)).status, 401)
  assert.equal((await req(asset, null, cookie)).status, 401)
  console.log('PASS 无认证回环、API 门禁、禁止跳步、临时票据轮换、跨站拒绝、注销失效')

  await page.goto(host.base)
  await stage('验证访问令牌')
  await shot('token')
  assert.equal(await page.$('.app'), null)
  assert.equal(await page.$('input[name=username]'), null)
  await submit('incorrect')
  await page.waitForFunction(() => document.querySelector('.access-error')?.textContent.includes('不正确'))
  await page.reload()
  await stage('验证访问令牌')
  await submit(auth.token)
  await stage('登录工作台')
  await shot('user')
  await page.reload()
  await stage('登录工作台')
  await page.click('.access-back')
  await stage('验证访问令牌')
  await submit(auth.token)
  await stage('登录工作台')
  await submit(auth.password, account.username)
  await ready()
  await page.reload()
  await ready()
  const browserState = await page.evaluate(() => JSON.stringify([location.href, document.cookie, localStorage, sessionStorage]))
  assert.ok(!browserState.includes(auth.token) && !browserState.includes(auth.password) && !browserState.includes('kemo_flow_'))
  const run = await page.evaluate(async route => (await (await fetch('/api/' + route + '/runs', {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
  })).json()).run_id, route)
  assert.ok(run)
  await page.reload()
  await page.waitForSelector('.interaction-actions .accent')
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }).then(r => r.ok))
  await stage('验证访问令牌')
  await submit(auth.token)
  await stage('登录工作台')
  await submit(auth.password, account.username)
  await page.waitForSelector('.interaction-actions .accent', { visible: true })
  assert.equal(await page.$eval('.header .tab-badge', el => el.title), run)
  await page.click('.interaction-actions .accent')
  await page.waitForFunction(() => document.querySelector('.header .status-pill')?.textContent === 'succeeded')
  await page.click('.workbench-settings')
  await page.waitForSelector('.access-account button')
  await page.click('.access-account button')
  await stage('验证访问令牌')
  assert.equal(await page.$('.app'), null)
  console.log('PASS 双认证真实页面、刷新、返回、会话失效重新验证后继续原审批、主动退出')

  const ticketBeforeRestart = session(await req('auth/token', { token: auth.token }))
  const beforeRestart = session(await req('auth/login', account, ticketBeforeRestart))
  assert.equal((await req('resources', null, beforeRestart)).status, 200)
  await host.stop()
  host = await start(true, false, port)
  assert.equal((await req('resources', null, beforeRestart)).status, 401)
  await page.goto(host.base)
  await stage('验证访问令牌')
  assert.equal(await page.$('.access-steps'), null)
  await submit(auth.token)
  await ready()
  await host.stop()
  host = await start(false, true, port)
  await page.goto(host.base)
  await stage('登录工作台')
  assert.equal(await page.$('.access-steps'), null)
  assert.equal((await req('auth/token', { token: auth.token })).status, 409)
  await submit(auth.password, account.username)
  await ready()
  for (let i = 0; i < 5; i++) assert.equal((await req('auth/login', { username: 'bad', password: 'bad' })).status, 401)
  assert.equal((await req('auth/login', account)).status, 429)
  await host.stop()
  host = await start(false, true, port, true)
  assert.match((await req('auth/login', account)).headers.get('set-cookie'), /; Secure/)
  assert.deepEqual(errors, [])
  console.log('PASS 仅 Token、仅账号、重启后失效、失败限流、Secure Cookie')
} finally {
  await browser.close()
  await host?.stop()
}
