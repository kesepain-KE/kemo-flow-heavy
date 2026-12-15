// KEMO-FLOW-HEAVY Phase 1 配置作用域 UI 验证：
// 在 Studio 检查器中编辑工作流共享配置（覆盖注册默认），再验证节点局部配置优先。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import puppeteer from 'puppeteer-core'

const BASE = process.env.KEMO_E2E_BASE ?? 'http://127.0.0.1:8790'
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
]
const executablePath = EDGE_CANDIDATES.find((candidate) => fs.existsSync(candidate))
if (!executablePath) {
  console.error('找不到 Edge/Chrome 可执行文件')
  process.exit(2)
}
const outDir = path.join(import.meta.dirname, 'out')
fs.mkdirSync(outDir, { recursive: true })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}
const api = async (method, url, body) => {
  const response = await fetch(`${BASE}/api${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { ok: response.ok, status: response.status, json: text ? JSON.parse(text) : null }
}
const node = (id, moduleId, label, x, y, config = {}) => ({
  id,
  type: 'module',
  label,
  position: { x, y },
  config,
  module: `kemo.builtin.text-tools/${moduleId}`,
})
const setInput = (selector, value) =>
  page.$eval(
    selector,
    (element, next) => {
      const prototype =
        element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set
      setter.call(element, next)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    },
    value,
  )
const clickHeaderButton = async (text) => {
  const handle = (
    await page.evaluateHandle(
      (label) =>
        [...document.querySelectorAll('.header-actions button')].find(
          (button) => (button.textContent ?? '').includes(label),
        ) ?? null,
      text,
    )
  ).asElement()
  if (!handle) throw new Error(`找不到头部按钮：${text}`)
  await handle.click()
}
const runToEnd = async () => {
  await page.click('.header-actions .btn.accent')
  let state = ''
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    await wait(300)
    state = await page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() ?? '')
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(state)) break
  }
  return state
}
const composedOf = async (workflowId, excludeRunId = null) => {
  const runs = await api('GET', '/runs')
  const record = (runs.json.runs ?? []).find(
    (item) => item.workflow_id === workflowId && item.run_id !== excludeRunId,
  )
  if (!record) return null
  const nodes = await api('GET', `/runs/${encodeURIComponent(record.run_id)}/nodes`)
  const value = nodes.json.nodes.find((item) => item.node_id === 'compose')?.outputs?.text?.[0]?.value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

const name = `E2E 配置作用域 ${Date.now()}`
const created = await api('POST', '/workflows', { name, description: 'config scope UI fixture' })
const workflowId = created.json.workflow.id
const document = {
  schema_version: 1,
  id: workflowId,
  name,
  description: 'config scope UI fixture',
  revision: created.json.workflow.revision,
  metadata: {},
  shared_config: {},
  nodes: [
    node('seed', 'constant', '种子文本', 40, 380, { value: 'hello scope' }),
    node('prompt', 'prompt_template', '提示词配置', 40, 60),
    node('api', 'api_config', 'API 配置', 40, 220),
    node('compose', 'compose', '配置组装', 460, 220),
  ],
  edges: [
    { id: 'e-data', kind: 'data', source: 'seed', source_port: 'text', target: 'compose', target_port: 'text_in' },
    { id: 'c-prompt', kind: 'config', source: 'prompt', source_port: 'config', target: 'compose', target_port: 'prompt' },
    { id: 'c-api', kind: 'config', source: 'api', source_port: 'config', target: 'compose', target_port: 'api' },
  ],
}
const put = await api('PUT', `/workflows/${encodeURIComponent(workflowId)}`, document)
if (!put.ok) throw new Error(`写入夹具失败：${put.status} ${JSON.stringify(put.json)}`)

const browser = await puppeteer.launch({
  executablePath,
  headless: 'new',
  args: ['--window-size=1680,1000'],
  defaultViewport: { width: 1680, height: 1000 },
})
const page = await browser.newPage()
const consoleErrors = []
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text())
})
page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))

try {
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await wait(700)
  check('画布加载夹具工作流', (await page.$$('.react-flow__node')).length === 4)

  // 未选中节点时也应展示共享配置区域。
  const providerCount = await page.$$eval('.shared-config-item', (items) => items.length)
  check('共享配置列出 2 个配置模块', providerCount === 2, `${providerCount} 个`)
  const heads = await page.$$eval('.shared-config-head', (items) => items.map((item) => (item.textContent ?? '').trim()))
  check('共享配置条目标注模块引用', heads.some((text) => text.includes('kemo.builtin.text-tools/prompt_template')), heads.join(' | '))

  const editors = await page.$$('.shared-config-editor')
  check('共享配置编辑器可编辑', editors.length === 2, `${editors.length} 个编辑器`)
  await editors[0].evaluate((element) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(element, JSON.stringify({ user: '共享 UI：{{text}}' }, null, 2))
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await wait(400)
  check(
    '共享配置 JSON 无报错',
    (await page.$$eval('.shared-config-item .hint[style*="var(--err)"]', (items) => items.length)) === 0,
  )
  await page.screenshot({ path: path.join(outDir, '07-shared-config.png') })

  await clickHeaderButton('保存')
  await page.waitForSelector('.toast', { timeout: 8000 })
  const saved = await api('GET', `/workflows/${encodeURIComponent(workflowId)}`)
  check(
    '共享配置随保存持久化',
    saved.json.workflow.shared_config?.['kemo.builtin.text-tools/prompt_template']?.user === '共享 UI：{{text}}',
    JSON.stringify(saved.json.workflow.shared_config ?? null),
  )

  const sharedState = await runToEnd()
  check('共享配置运行成功', sharedState === 'succeeded', sharedState)
  const firstRuns = (await api('GET', '/runs')).json.runs.filter((item) => item.workflow_id === workflowId)
  check('首次运行已入库', firstRuns.length === 1, `${firstRuns.length} 条`)
  const firstRun = firstRuns[0]
  const shared = await composedOf(workflowId)
  check('运行使用共享配置覆盖默认模板', shared?.user === '共享 UI：hello scope', JSON.stringify(shared?.user))
  check('未被覆盖的默认 system 保留', shared?.system === '你是 KEMO 助手。', JSON.stringify(shared?.system))
  check('未被覆盖的默认 model 为空', shared?.model === '', JSON.stringify(shared?.model))

  // 节点局部配置优先于共享配置：选中提示词节点，编辑声明式字段。
  await page.click('.react-flow__node[data-id="prompt"]')
  await page.waitForSelector('#cfg-user', { timeout: 8000 })
  await setInput('#cfg-user', '节点 UI：{{text}}')
  await wait(400)
  await clickHeaderButton('保存')
  await wait(1200)
  const overrideSaved = await api('GET', `/workflows/${encodeURIComponent(workflowId)}`)
  check(
    '节点局部配置随保存持久化',
    overrideSaved.json.workflow.nodes.find((item) => item.id === 'prompt')?.config?.user === '节点 UI：{{text}}',
    JSON.stringify(overrideSaved.json.workflow.nodes.find((item) => item.id === 'prompt')?.config ?? null),
  )
  const overrideState = await runToEnd()
  check('节点覆写运行成功', overrideState === 'succeeded', overrideState)
  // /runs 按 created_at DESC 返回；排除首次运行记录后取到节点覆写运行。
  const override = await composedOf(workflowId, firstRun?.run_id ?? null)
  check('节点局部配置优先于共享配置', override?.user === '节点 UI：hello scope', JSON.stringify(override?.user))
  check('共享配置对未覆写字段继续生效', override?.model === '', JSON.stringify(override?.model))
  check('无 page 错误', consoleErrors.filter((text) => !text.includes('404')).length === 0, consoleErrors.slice(0, 2).join(' | '))
} catch (error) {
  failed += 1
  console.error(`E2E 异常：${error instanceof Error ? error.message : String(error)}`)
  await page.screenshot({ path: path.join(outDir, '99-shared-config-failure.png') }).catch(() => {})
} finally {
  await api('DELETE', `/workflows/${encodeURIComponent(workflowId)}`).catch(() => {})
  console.log('fixture workflow deleted')
  await browser.close()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
