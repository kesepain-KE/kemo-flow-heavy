// 使用调度器分配的隔离宿主。四个实际 CLI 对接临时 KEMO 服务，不读取用户凭据。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import puppeteer from 'puppeteer-core'
import { executablePath } from './support/browser.mjs'

import { openScreen } from '../../extensions/builtin/kemo-gateway/agent/terminal.js'
import { sendStream } from './support/stream.mjs'
import { base } from './support/base.mjs'
// 用真实终端模拟器验证跨块、跨颜色、换行、光标覆盖与不可见控制包。
{
  const frames = []
  const screen = openScreen((_, __, data) => frames.push(data), ['test-key-123456789'], 'pty')
  screen.write('old\x1b[2K\r\x1b[31m错误\x1b[0m test-key-')
  screen.write('\x1b[32m1234\r\n  56789\x1b]52;c;clipboard-secret\x07')
  await screen.close()
  assert.equal(frames.length, 1)
  const lines = frames[0].lines
  assert.equal(lines[0][0][1], 1)
  assert.equal(lines.flat().map(r => r[0]).join('').replaceAll(' ', ''), '错误' + '*'.repeat(18))
  assert.doesNotMatch(JSON.stringify(frames), /clipboard-secret|old|test-key/)
  console.log('PASS 终端光标覆盖、颜色、跨块跨行脱敏、剪贴板隔离')
}
const secret = randomUUID()
const calls = []
let active
let hold
let disconnected = false
let releaseTurn
const model = 'kemo-agent-test'
const server = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== 'Bearer ' + secret || req.headers['x-kemo-protocol-version'] !== '2.0') {
    return res.writeHead(401).end('{}')
  }
  if (req.url === '/model/models') return res.end(JSON.stringify({ protocol_version: '2.0', data: [{ id: model, task: 'llm' }] }))
  if (req.url !== '/model/responses') return res.writeHead(404).end('{}')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks))
  calls.push(body)
  if (hold) {
    res.on('close', () => { disconnected = true })
    hold()
    return
  }
  const review = ['chain', 'batch'].includes(active) && body.tools.some(tool => tool.name === 'Read')
  const prior = body.input.filter(item => item.type === 'tool_result').length
  if (active === 'pi' && prior === 2) await new Promise(resolve => { releaseTurn = resolve })
  if (active === 'claude-code' && prior === 1) await new Promise(resolve => { releaseTurn = resolve })
  const batch = active === 'batch'
  const choose = active === 'choose'
  const invoke = prior < (active === 'pi' ? 5 : batch || choose ? 2 : 1)
  const name = review ? 'Read' : active === 'codex' ? 'exec_command' : active === 'claude-code' ? 'Write' : 'write'
  const content = prior && batch ? '第二份材料' : '42'
  const file = batch ? (prior ? 'deliverables/b.md' : 'deliverables/a.md') :
    choose ? (prior ? '工具调研.txt' : '工具调研.md') : 'result.md'
  const args = review ? { file_path: prior ? 'reference-2.md' : 'reference.md' } : active === 'codex'
    ? { cmd: process.platform === 'win32' ? "Set-Content -LiteralPath 'result.md' -Value (6*7)" : 'echo $((6*7)) > result.md' }
    : { [name === 'write' && active !== 'dsh' ? 'path' : 'file_path']: file, content }
  const output = invoke
    ? [{ type: 'tool_call', id: 'call_' + prior, call_id: 'callid_' + prior, name, arguments: args }]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: '核验完成 42' }] }]
  const response = { object: 'kemo.response', request_id: body.request_id, model,
    status: invoke ? 'requires_action' : 'completed', output }
  if (active === 'dsh') return res.end(JSON.stringify(response))
  sendStream(res, response, invoke ? [] : ['核验完成 ', '42'])
})
const api = async (route, method = 'GET', body) => {
  const r = await fetch(base + '/api/' + route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const value = await r.text()
  assert.ok(!value.includes(secret))
  assert.ok(r.ok, method + ' ' + route + ' ' + r.status)
  return value && JSON.parse(value)
}
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1480, height: 900 } })
let route
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const { workflow } = await api('workflows', 'POST', { name: '智能体 · 文档分析' })
  route = 'workflows/' + workflow.id
  const nodes = [
    { id: 'seed', type: 'module', module: 'kemo.builtin.text-tools/constant', position: { x: 30, y: 150 },
      label: '文本常量', config: { value: '测试任务：计算六乘七。' } },
    { id: 'agent', type: 'module', module: 'kemo.builtin.kemo-gateway/gateway_agent', position: { x: 380, y: 150 },
      label: '智能体', config: {} },
  ]
  const edges = [{ id: 'e1', source_node: 'seed', source_port: 'text', target_node: 'agent', target_port: 'text_in', kind: 'data' }]
  await api(route, 'PUT', { ...workflow, nodes, edges })
  const page = await browser.newPage()
  page.setDefaultTimeout(18000)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.goto(base, { waitUntil: 'networkidle2' })
  await page.click('[data-id="agent"] .node-title')
  await page.waitForSelector('#cfg-agent')
  assert.equal(await page.$eval('#cfg-agent', el => el.value), 'Pi')
  assert.deepEqual(await page.$$eval('#cfg-agent option', els => els.map(el => el.value).sort()), ['Claude Code', 'Codex', 'DSH', 'Pi'])
  await page.click('.inspector .provider-link')
  await page.click('#workbench-origin', { clickCount: 3 })
  await page.keyboard.press('Backspace')
  await page.type('#workbench-origin', origin)
  await page.type('#workbench-key', secret)
  await page.click('.gateway-settings .gateway-probe button')
  await page.waitForFunction(() => document.querySelector('.gateway-settings [role=status]')?.textContent.includes('1 个模型'))
  await page.keyboard.press('Escape')
  await page.select('#cfg-model', model)
  await page.click('.effort button:last-child')
  await page.type('#cfg-system', '只输出核查结果')
  assert.equal(await page.$('#cfg-tools'), null)
  assert.equal(await page.$eval('#cfg-delivery', el => el.value), 'text')
  await page.select('#cfg-delivery', 'auto')
  assert.equal(await page.$('#cfg-output_file'), null)
  await page.select('#cfg-delivery', 'named')
  await page.type('#cfg-output_file', 'result')
  await page.click('.activity [aria-label="模块库"]')
  assert.equal((await page.$$('.module-item[title*="/gateway_agent"]')).length, 1)
  const systems = new Set()
  const processes = []
  for (const [name, id] of [['Pi', 'pi'], ['Claude Code', 'claude-code'], ['DSH', 'dsh'], ['Codex', 'codex']]) {
    active = id
    calls.length = 0
    await page.select('#cfg-agent', name)
    await page.waitForFunction(n => document.querySelector('.agent-badge')?.textContent === n, {}, name)
    const created = page.waitForResponse(r => r.url().endsWith(route + '/runs') && r.request().method() === 'POST')
    await page.click('.header .accent')
    const run = await (await created).json()
    assert.ok(run.run_id, JSON.stringify(run))
    const uri = 'runs/' + run.run_id
    await page.waitForSelector('.interaction-actions .accent')
    assert.equal(calls.length, 0)
    // Pi 仍持有旧快照；它完成后归还的常驻进程不能被下一代复用。
    if (id === 'pi') assert.equal((await api('extensions/reload', 'POST', {})).reloaded, true)
    await page.click('.interaction-actions .accent')
    if (id === 'claude-code') {
      await page.click('.terminal-toggle')
      try {
        await page.waitForFunction(() => document.querySelector('.terminal-screen')?.textContent.includes('Wrote 1 line'))
        await page.waitForSelector('.header .danger')
        assert.equal(calls.length, 2)
        if (process.env.UI_TEMP) await page.screenshot({ path: path.join(process.env.UI_TEMP, 'agent-terminal-live.png') })
        await page.waitForSelector('.screen-info input')
        // 缩小面板后使用真实滚轮，验证暂停、追加时不抢位置和滚到底自动恢复。
        await page.$eval('.editor', el => el.style.setProperty('--console-size', '180px'))
        await page.waitForFunction(() => document.querySelector('.console-body').scrollTop > 0)
        const box = await (await page.$('.console-body')).boundingBox()
        await page.mouse.move(box.x + 60, box.y + 80)
        await page.mouse.wheel({ deltaY: -1200 })
        await page.waitForSelector('.follow-output[aria-checked=false]')
        const top = await page.$eval('.console-body', el => el.scrollTop)
        assert.equal(top, 0)
        const tick = await page.$eval('.screen-info input', el => el.max)
        await page.waitForFunction(t => document.querySelector('.screen-info input')?.max !== t, {}, tick)
        assert.equal(await page.$eval('.console-body', el => el.scrollTop), top)
        assert.equal(await page.$eval('.console-body', el => getComputedStyle(el).overflowY), 'scroll')
        await page.mouse.wheel({ deltaY: 1200 })
        await page.waitForSelector('.follow-output[aria-checked=true]')
        await page.$eval('.editor', el => el.style.removeProperty('--console-size'))
        console.log('PASS 终端滚轮上翻、滚动条、追加保持位置、到底自动跟随')
        await page.focus('.screen-info input')
        await page.keyboard.press('Home')
        await page.waitForSelector('.follow-output[aria-checked=false]')
        assert.equal(await page.$eval('.screen-info input', el => el.value), '0')
        await page.click('.follow-output')
        await page.waitForFunction(() => {
          const range = document.querySelector('.screen-info input')
          return range && range.value === range.max
        })
      } finally { releaseTurn?.() }
      await page.click('.console-toggle')
      console.log('PASS Claude Code 运行中显示原生工具画面，暂停回看后重新跟随')
    }
    if (id === 'pi') {
      await page.waitForFunction(() => document.querySelector('.console-body')?.textContent.includes('第 3 轮'))
      assert.equal(await page.$eval('.header .danger', el => el.textContent), '停止运行')
      const bottom = () => page.$eval('.console-body', el => el.scrollHeight - el.scrollTop - el.clientHeight < 2)
      assert.ok(await bottom())
      await page.click('.follow-output')
      await page.$eval('.console-body', el => { el.scrollTop = 32 })
      const pos = await page.$eval('.console-body', el => el.scrollTop)
      assert.ok(pos > 0)
      releaseTurn()
      await page.waitForFunction(() => document.querySelector('.console-body')?.textContent.includes('第 6 轮'))
      assert.equal(await page.$eval('.console-body', el => el.scrollTop), pos)
      await page.click('.follow-output')
      assert.ok(await bottom())
      await page.$eval('.console-body', el => { el.scrollTop = 0 })
      await page.waitForSelector('.follow-output[aria-checked=false]')
      await page.click('.follow-output')
      assert.ok(await bottom())
      console.log('PASS 跟随开关、上翻自动暂停、追加事件不抢位置、重新跟随')
    }
    for (let i = 0; i < 150; i++) {
      const state = (await api(uri)).state
      if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(state)) break
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    const events = JSON.stringify(await api(uri + '/events'))
    assert.equal((await api(uri)).state, 'succeeded', events.slice(-1450))
    assert.ok(events.includes('启动智能体 ' + id + ' ·'))
    processes.push(JSON.parse(events).events.find(e => e.node_id === 'agent' && e.payload?.data?.pid)?.payload.data)
    assert.ok(JSON.stringify(await api(uri + '/nodes')).includes('核验完成 42'))
    assert.equal(calls.length, id === 'pi' ? 6 : 2)
    assert.ok(JSON.stringify(calls[0].input).includes('测试任务'))
    assert.ok(calls[0].system_prompt.includes('只输出核查结果'))
    systems.add(calls[0].system_prompt)
    assert.equal(calls[0].reasoning.effort, 'high')
    assert.equal(calls[0].model, model)
    const names = calls[0].tools.map(t => t.name)
    const native = id === 'codex' ? 'exec_command' : id === 'claude-code' ? 'Write' : 'write'
    assert.ok(names.includes(native) && !names.includes('kemo_math'))
    assert.ok(events.includes('agent.tool_call') && events.includes('agent.tool_result'))
    for (let i = 1; i < calls.length; i++) {
      const history = calls[i].input
      const result = history.find(t => t.type === 'tool_result' && t.call_id === 'callid_' + (i - 1))
      assert.equal(result?.is_error, false, JSON.stringify(result))
      assert.ok(history.some(t => t.type === 'tool_call' && t.call_id === result.call_id && t.name === native))
    }
    const file = JSON.parse(events).events.find(e => e.type === 'node.artifact' && e.payload.port_id === 'file')
    assert.equal(file.payload.file_name, 'result.md')
    assert.equal(file.payload.mime_type, 'text/markdown')
    const download = await fetch(base + '/api/assets/' + encodeURIComponent(file.payload.asset_id) + '/content')
    assert.ok(download.ok)
    assert.equal((await download.text()).trim(), '42')
    assert.ok(!JSON.stringify(await api(route)).includes(origin))
    assert.equal((await api(route)).workflow.nodes.find(n => n.id === 'agent').config.agent, name)
    assert.ok(!await page.evaluate(key => JSON.stringify(localStorage).includes(key), secret))
    await page.waitForSelector('.status-pill.succeeded')
    await page.click('.terminal-toggle')
    await page.waitForSelector('.terminal-screen')
    const screen = await page.$eval('.terminal-screen', el => ({ mode: el.dataset.mode, text: el.innerText,
      colors: el.querySelectorAll('span[style]').length }))
    assert.equal(screen.mode, id === 'dsh' ? 'pipe' : 'pty')
    assert.match(screen.text, /核验完成 42/)
    assert.equal(await page.$('.terminal-screen :is(input,textarea,button,[contenteditable=true])'), null)
    if (id !== 'dsh') {
      assert.ok(screen.colors > 0)
      assert.match(screen.text, { pi: /write result.md/, 'claude-code': /Claude Code v/, codex: /OpenAI Codex|Worked for|result.md/ }[id])
      assert.ok(!events.includes('\\u001b'))
    }
    if (name === 'Claude Code' && process.env.UI_TEMP) {
      await page.screenshot({ path: path.join(process.env.UI_TEMP, 'agent-terminal.png') })
    }
    await page.click('.terminal-view')
    await page.waitForSelector('.terminal-reply')
    const transcript = await page.$eval('.agent-terminal', el => el.textContent)
    assert.ok(transcript.includes('启动智能体 ' + id + ' ·') && transcript.includes('核验完成 42'))
    assert.ok(transcript.includes(native) && transcript.includes('已回填'))
    assert.ok(!transcript.includes('seed') && !transcript.includes(secret))
    assert.equal(await page.$('.agent-terminal :is(input,textarea,button,[contenteditable=true])'), null)
    await page.click('[data-id="seed"] .node-title')
    assert.equal(await page.$('.terminal-toggle'), null)
    await page.click('[data-id="agent"] .node-title')
    await page.waitForSelector('#cfg-agent')
    if (name === 'Claude Code' && process.env.UI_TEMP) await page.screenshot({ path: path.join(process.env.UI_TEMP, 'agents.png') })
    console.log('PASS', name, '真实运行器、模型与思考程度、工具回填、文本输出、凭据隔离')
  }
  assert.equal(systems.size, 4)
  await page.click('.clear-events')
  assert.equal(await page.$('.log-line'), null)
  await page.click('.terminal-toggle')
  await page.waitForSelector('.terminal-screen')
  await page.click('.terminal-view')
  await page.waitForSelector('.terminal-reply')
  assert.ok(await page.$('.term-tool'))
  console.log('PASS 清空事件视图不会清空终端或宿主历史')
  // 客户端在初始化时捕获 fetch。只延迟浏览器收到授权结果，不阻塞服务端处理。
  await page.evaluateOnNewDocument(() => {
    const original = window.fetch
    window.fetch = async (...args) => {
      const response = await original(...args)
      if (window.delayApproval && String(args[0]).includes('/interactions/')) {
        window.delayApproval = false
        await new Promise(resolve => { window.releaseApproval = resolve })
      }
      return response
    }
  })
  assert.ok(processes.every(p => p?.pid))
  assert.notEqual(processes[0].pid, processes[1].pid)
  assert.equal(processes[1].pid, processes[2].pid)
  assert.deepEqual(processes.slice(1).map(p => p.executions), [1, 2, 3])
  console.log('PASS 运行中热重载不打断旧任务，新代不复用旧进程，同代仍复用')
  await page.reload({ waitUntil: 'networkidle2' })
  await page.click('[data-id="agent"] .node-title')
  assert.equal(await page.$eval('#cfg-agent', el => el.value), 'Codex')
  const current = (await api(route)).workflow
  const request = { revision: current.revision, gateway: { base_url: origin, api_key: secret } }
  async function decide(approved) {
    const run = await api(route + '/runs', 'POST', request)
    const uri = 'runs/' + run.run_id
    for (let i = 0; i < 100; i++) {
      const event = (await api(uri + '/events')).events.find(e => e.type === 'node.interaction_requested')
      if (event) {
        await api(uri + '/interactions/' + event.payload.interaction_id, 'POST', { decision: { approved } })
        return run
      }
      await new Promise(r => setTimeout(r, 100))
    }
    throw new Error('未收到工具授权请求')
  }
  calls.length = 0
  const denied = await decide(false)
  for (let i = 0; i < 50 && (await api('runs/' + denied.run_id)).state !== 'failed'; i++) {
    await new Promise(r => setTimeout(r, 100))
  }
  assert.equal((await api('runs/' + denied.run_id)).state, 'failed')
  assert.equal(calls.length, 0)
  console.log('PASS 拒绝授权不启动智能体，不发出推理请求')
  const entered = new Promise(resolve => { hold = resolve })
  const hung = await decide(true)
  await Promise.race([entered, new Promise((_, reject) => setTimeout(() => reject(new Error('未进入网关')), 15000).unref())])
  await page.click('.history-toggle')
  await page.waitForSelector('.run-history-open')
  await page.evaluate(id => [...document.querySelectorAll('.run-history-open')]
    .find(el => el.textContent.includes(id.slice(0, 26))).click(), hung.run_id)
  await page.waitForSelector('.header .danger')
  await page.click('.terminal-toggle')
  await page.waitForSelector('.terminal-screen[data-mode=pty]')
  await page.waitForFunction(() => document.querySelector('.terminal-screen')?.textContent.includes('Working'))
  assert.equal(calls.length, 1)
  await page.reload({ waitUntil: 'networkidle2' })
  await page.click('[data-id="agent"] .node-title')
  await page.waitForSelector('.header .danger')
  await page.click('.terminal-toggle')
  await page.waitForSelector('.terminal-screen[data-mode=pty]')
  assert.equal(calls.length, 1)
  console.log('PASS 刷新接回仍在运行的原生终端，未重复调用模型')
  await page.click('.terminal-view')
  await page.waitForSelector('.term-turn')
  assert.equal(await page.$('.terminal-reply'), null)
  assert.equal(await page.$('.agent-terminal button'), null)
  await page.click('.header .danger')
  await page.waitForSelector('.status-pill.cancelled')
  await page.click('.console-toggle')
  for (let i = 0; i < 50 && (!disconnected || (await api('runs/' + hung.run_id)).state !== 'cancelled'); i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal((await api('runs/' + hung.run_id)).state, 'cancelled')
  assert.ok(disconnected)
  console.log('PASS 取消智能体，正在等待的网关请求已断开')
  hold = undefined
  active = 'choose'
  calls.length = 0
  await page.select('#cfg-agent', 'Pi')
  await page.click('#cfg-output_file', { clickCount: 3 })
  await page.keyboard.press('Backspace')
  await page.type('#cfg-output_file', '工具调研')
  await page.click('.inspector .provider-link')
  await page.type('#workbench-key', secret)
  await page.keyboard.press('Escape')
  const next = page.waitForResponse(r => r.url().endsWith(route + '/runs') && r.request().method() === 'POST')
  await page.click('.header .accent')
  const choiceRun = await (await next).json()
  await page.waitForSelector('.interaction-actions .accent')
  await page.evaluate(() => { window.delayApproval = true })
  await page.click('.interaction-actions .accent')
  await page.waitForSelector('.interaction-fields select')
  await page.waitForFunction(() => typeof window.releaseApproval === 'function')
  await page.evaluate(() => window.releaseApproval())
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.toast')).some(el => el.textContent === '已提交决策'))
  assert.ok(await page.$('.interaction-fields select'))
  console.log('PASS 迟到的工具授权响应不会关闭文件选择')
  const names = await page.$$eval('.interaction-fields select option', els => els.map(el => el.value))
  assert.deepEqual(names, ['工具调研.md', '工具调研.txt'])
  await page.select('.interaction-fields select', '工具调研.txt')
  await page.click('.interaction-foot .accent')
  await page.waitForSelector('.status-pill.succeeded')
  const choiceEvents = (await api('runs/' + choiceRun.run_id + '/events')).events
  const chosen = choiceEvents.find(e => e.type === 'node.artifact')
  assert.equal(chosen?.payload.file_name, '工具调研.txt')
  await page.waitForSelector('.artifact-download')
  const chosenUrl = new URL(await page.$eval('.artifact-download', a => a.href))
  assert.equal(chosenUrl.searchParams.get('run_id'), chosen.run_id)
  assert.equal(chosenUrl.searchParams.get('seq'), String(chosen.seq))
  assert.equal(calls.length, 3)
  console.log('PASS 同名不同后缀由用户选择，选定后不重复推理')
  const fresh = (await api(route)).workflow
  const producer = fresh.nodes.find(n => n.id === 'agent')
  // 老工作流没有 delivery；指定后缀时不能把其他格式误当作成功。
  delete producer.config.delivery
  producer.config.output_file = 'result.pdf'
  producer.config.agent = 'Pi'
  active = 'wrong-format'
  calls.length = 0
  await api(route, 'PUT', fresh)
  fresh.revision = (await api(route)).workflow.revision
  request.revision = fresh.revision
  const wrong = await decide(true)
  const wrongUri = 'runs/' + wrong.run_id
  for (let i = 0; i < 150 && (await api(wrongUri)).state !== 'failed'; i++) {
    await new Promise(r => setTimeout(r, 100))
  }
  const events = (await api(wrongUri + '/events')).events
  const error = events.find(e => e.type === 'run.finished')?.payload.error
  assert.equal(error?.code, 'INVALID_OUTPUT')
  assert.match(error.message, /智能体已完成，文件验收失败.*result\.pdf.*result\.md/)
  assert.ok(!events.some(e => e.type === 'node.artifact'))
  assert.equal(calls.length, 2)
  console.log('PASS 旧节点指定错误格式，明确报告文件验收失败，不误收其他格式')
  producer.config.output_file = 'result'
  fresh.nodes.push({ ...producer, id: 'review', position: { x: 700, y: 150 },
    config: { agent: 'Claude Code', model } })
  fresh.edges.push(
    { ...edges[0], id: 'result', source_node: 'agent', target_node: 'review' },
    { ...edges[0], id: 'document', source_node: 'agent', source_port: 'file', target_node: 'review', target_port: 'source' },
  )
  for (const kind of ['chain', 'batch']) {
    active = kind
    calls.length = 0
    const batch = kind === 'batch'
    if (batch) {
      producer.config.delivery = 'auto'
      const edge = fresh.edges.find(e => e.id === 'document')
      await api(route, 'PUT', fresh)
      fresh.revision = (await api(route)).workflow.revision
      const invalid = await api(route + '/validate', 'POST', {})
      assert.equal(invalid.valid, false)
      assert.match(invalid.problems.join(' '), /交付方式不符/)
      const rejected = await fetch(base + '/api/' + route + '/runs', { method: 'POST', body: '{}' })
      assert.equal(rejected.status, 422)
      assert.equal((await rejected.json()).error.code, 'graph_invalid')
      await page.reload({ waitUntil: 'networkidle2' })
      await page.waitForSelector('[data-edge-id="document"][data-invalid="true"]')
      await page.click('[data-id="agent"] .node-title')
      await page.click('.header .accent')
      await page.waitForFunction(() => document.querySelector('.toast.error')?.textContent.includes('指定文件'))
      await page.select('#cfg-delivery', 'named')
      await page.waitForSelector('[data-edge-id="document"]:not([data-invalid])')
      assert.equal(calls.length, 0)
      console.log('PASS 错配连线保留并标红，页面和直接调用均阻止运行，切回后原连线恢复')
      edge.source_port = 'files'
      edge.target_port = 'sources'
    }
    await api(route, 'PUT', fresh)
    fresh.revision = (await api(route)).workflow.revision
    request.revision = fresh.revision
    const pair = await decide(true)
    const uri = 'runs/' + pair.run_id
    let confirmed = false
    for (let i = 0; i < 250; i++) {
      const pending = (await api(uri + '/events')).events.find(e => e.type === 'node.interaction_requested' && e.node_id === 'review')
      if (pending && !confirmed) {
        await api(uri + '/interactions/' + pending.payload.interaction_id, 'POST', { decision: { approved: true } })
        confirmed = true
      }
      if (['failed', 'succeeded'].includes((await api(uri)).state)) break
      await new Promise(r => setTimeout(r, 100))
    }
    assert.equal((await api(uri)).state, 'succeeded', JSON.stringify(await api(uri + '/events')).slice(-1000))
    assert.ok(confirmed)
    assert.equal(calls.length, batch ? 6 : 4)
    assert.ok(JSON.stringify(calls[batch ? 3 : 2].input).includes('核验完成 42'))
    assert.ok(JSON.stringify(calls[batch ? 3 : 2].input).includes('reference.md'))
    const read = calls.at(-1).input.find(item => item.type === 'tool_result' && item.name === 'Read')
    assert.equal(read?.is_error, false, JSON.stringify(read))
    assert.ok(read.content.some(item => item.text?.includes('42')))
    if (batch) {
      const artifacts = (await api(uri + '/events')).events.filter(e => e.type === 'node.artifact')
      assert.deepEqual(artifacts.map(e => e.payload.file_name), ['a.md', 'b.md'])
      assert.ok(artifacts.every(e => e.payload.port_id === 'files'))
      assert.equal(artifacts[0].payload.asset_id, chosen.payload.asset_id)
      const original = await fetch(chosenUrl, { headers: { Range: 'bytes=0-0' } })
      assert.equal(original.status, 206)
      assert.equal(await original.text(), '4')
      assert.equal(original.headers.get('content-type'), 'text/plain')
      assert.ok(decodeURIComponent(original.headers.get('content-disposition')).includes('工具调研.txt'))
      const same = new URL(chosenUrl)
      same.searchParams.set('run_id', pair.run_id)
      same.searchParams.set('seq', artifacts[0].seq)
      const second = await fetch(same)
      assert.equal(second.headers.get('content-type'), 'text/markdown')
      assert.ok(second.headers.get('content-disposition').includes('a.md'))
      same.searchParams.set('seq', artifacts[1].seq)
      assert.equal((await fetch(same)).status, 404)
      same.searchParams.delete('seq')
      assert.equal((await fetch(same)).status, 400)
      console.log('PASS 同内容按事件区分文件名和 MIME，保留分段下载，拒绝错配与残缺定位')
      assert.ok(calls.at(-1).input.some(t => t.type === 'tool_result' && JSON.stringify(t).includes('第二份材料')))
    }
    if (batch) {
      // 上一项验证在页面修改了交付模式，服务器上已另存合法的批量连线；舍弃隔离页草稿后重新读取。
      const discard = async dialog => {
        assert.equal(dialog.type(), 'beforeunload')
        await dialog.accept()
      }
      page.once('dialog', discard)
      await page.reload({ waitUntil: 'networkidle2' })
      page.off('dialog', discard)
      await page.click('.history-toggle')
      await page.waitForSelector('.run-history-open')
      await page.evaluate(id => [...document.querySelectorAll('.run-history-open')]
        .find(el => el.textContent.includes(id.slice(0, 26))).click(), pair.run_id)
      await page.waitForFunction(id => document.querySelector('.current-run .tab-badge')?.title === id, {}, pair.run_id)
      await page.click('[data-id="agent"] .node-title')
      await page.click('.terminal-toggle')
      await page.waitForSelector('.terminal-screen')
      await page.click('.terminal-view')
      for (const [id, tool, other] of [['agent', 'write', 'Read'], ['review', 'Read', 'write']]) {
        if (id === 'review') await page.click('[data-id="review"] .node-title')
        await page.waitForSelector('.terminal-reply')
        const tools = await page.$$eval('.agent-terminal .term-tool span', els => els.map(el => el.textContent))
        assert.ok(tools.includes(tool) && !tools.includes(other), JSON.stringify(tools))
      }
      await page.click('.console-toggle')
      console.log('PASS 历史终端同一运行两个智能体互不串行')
    }
    console.log('PASS Pi 交付文件与文本 → Claude Code 原生读取参考文件', kind)
  }
  active = 'empty'
  calls.length = 0
  const empty = await decide(true)
  const emptyUri = 'runs/' + empty.run_id
  for (let i = 0; i < 150 && (await api(emptyUri)).state !== 'failed'; i++) {
    await new Promise(r => setTimeout(r, 100))
  }
  const emptyEvents = (await api(emptyUri + '/events')).events
  const emptyError = emptyEvents.find(e => e.type === 'run.finished')?.payload.error
  assert.equal(emptyError?.code, 'INVALID_OUTPUT')
  assert.match(emptyError.message, /交付文件组已连线/)
  assert.ok(!emptyEvents.some(e => e.node_id === 'review' && e.type === 'node.started'))
  assert.ok(JSON.stringify(calls[0].input).includes('至少一份'))
  console.log('PASS 交付文件组已连线但为空时上游失败，下游不启动')

  // 从历史视图接回同一运行中已同时挂起的两个请求。逐个拒绝，不调用模型。
  calls.length = 0
  fresh.edges = [edges[0], { ...edges[0], id: 'parallel', target_node: 'review' }]
  fresh.metadata = { limits: { max_parallel: 2 } }
  await api(route, 'PUT', fresh)
  request.revision = (await api(route)).workflow.revision
  const parallel = await api(route + '/runs', 'POST', request)
  const parallelUri = 'runs/' + parallel.run_id
  const requests = async () => (await api(parallelUri + '/events')).events.filter(e => e.type === 'node.interaction_requested')
  for (let i = 0; i < 100 && (await requests()).length !== 2; i++) await new Promise(r => setTimeout(r, 100))
  const queue = await requests()
  assert.equal(queue.length, 2)
  await page.click('.history-toggle')
  await page.waitForSelector('.run-history-open')
  const row = await page.evaluateHandle(id => [...document.querySelectorAll('.run-history-open')]
    .find(el => el.textContent.includes(id.slice(0, 26))), parallel.run_id)
  await row.asElement().click()
  for (const event of queue) {
    await page.waitForFunction(title => document.querySelector('.interaction-title')?.textContent === title, {}, event.payload.schema.title)
    await page.click('.interaction-actions .danger')
  }
  await page.waitForFunction(id => document.querySelector('.header .tab-badge')?.title === id &&
    document.querySelector('.header .status-pill.failed'), {}, parallel.run_id)
  const resolved = (await api(parallelUri + '/events')).events.filter(e => e.type === 'node.interaction_resolved')
  assert.deepEqual(resolved.map(e => e.payload.interaction_id), queue.map(e => e.payload.interaction_id))
  assert.equal(calls.length, 0)
  console.log('PASS 两个并行授权按事件顺序逐个显示、提交，不互相覆盖')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  server.close()
  if (route) {
    const { runs } = await api('runs?workflow_id=' + route.split('/')[1])
    for (const run of runs.filter(r => !['succeeded', 'failed', 'cancelled', 'interrupted'].includes(r.state))) {
      await api('runs/' + run.run_id + '/cancel', 'POST', {})
      for (let i = 0; i < 50; i++) {
        const { state } = await api('runs/' + run.run_id)
        if (['cancelled', 'succeeded', 'failed', 'interrupted'].includes(state)) break
        await new Promise(r => setTimeout(r, 100))
      }
    }
    await api(route, 'DELETE')
  }
}
