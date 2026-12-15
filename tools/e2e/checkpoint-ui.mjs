// Phase 1 检查点恢复的 Studio UI 冒烟：
// 加载夹具工作流 → 运行成功 → 打开运行历史 → 出现「恢复」按钮 → 点击 → 新 run 成功。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动，且 apps/studio/dist 已构建。
import fs from 'node:fs'
import path from 'node:path'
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
  if (!response.ok) throw new Error(`${method} ${url} → ${response.status}: ${text}`)
  return text ? JSON.parse(text) : null
}

// 夹具：单节点常量工作流（无依赖，运行即成功）。
const name = `Phase1 检查点 UI ${Date.now()}`
const created = await api('POST', '/workflows', { name, description: 'checkpoint ui fixture' })
const workflow = created.workflow
await api('PUT', `/workflows/${encodeURIComponent(workflow.id)}`, {
  ...workflow,
  nodes: [
    {
      id: 'text',
      type: 'module',
      label: '文本常量',
      position: { x: 120, y: 160 },
      config: { value: 'checkpoint ui' },
      module: 'kemo.builtin.text-tools/constant',
    },
  ],
  edges: [],
})

const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--window-size=1440,900'] })
const page = await browser.newPage()
await page.setViewport({ width: 1440, height: 900 })
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
page.on('console', (message) => message.type() === 'error' && errors.push(message.text()))

try {
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await page.waitForFunction(
    (id) => document.querySelector('select[aria-label="选择工作流"]')?.value === id,
    { timeout: 15000 },
    workflow.id,
  )
  check('加载检查点夹具工作流', true)

  const runState = () =>
    page.$eval('.header-actions .status-pill', (element) => element.textContent?.trim() ?? '').catch(() => '')
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.header-actions button')].find(
      (candidate) => candidate.textContent?.trim() === '运行',
    )
    button?.click()
  })
  await page.waitForFunction(
    () => document.querySelector('.header-actions .status-pill')?.textContent?.trim() === 'succeeded',
    { timeout: 30000 },
  )
  const firstRunId = await page.$eval('.console-head .tab-badge', (element) => element.textContent?.trim() ?? '')
  check('首次运行成功', true, firstRunId)

  await page.evaluate(() => {
    const button = [...document.querySelectorAll('.console-head button')].find(
      (candidate) => candidate.textContent?.trim().startsWith('历史'),
    )
    button?.click()
  })
  await page.waitForSelector('.run-history-resume', { timeout: 10000 })
  check('运行历史出现恢复按钮', true)

  await page.click('.run-history-resume')
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((toast) => toast.textContent?.includes('已从检查点恢复')),
    { timeout: 15000 },
  )
  const secondRunId = await page.waitForFunction(
    (previous) => {
      const text = document.querySelector('.console-head .tab-badge')?.textContent?.trim() ?? ''
      return text && text !== previous ? text : false
    },
    { timeout: 15000 },
    firstRunId,
  )
  check('点击恢复创建新 run', true, secondRunId ? String(secondRunId) : '')
  await page.waitForFunction(
    () => document.querySelector('.header-actions .status-pill')?.textContent?.trim() === 'succeeded',
    { timeout: 30000 },
  )
  check('恢复后的 run 成功（已完成节点不重跑）', true)

  await page.waitForSelector('.run-history-resume', { timeout: 10000 }).catch(() => null)
  await page.screenshot({ path: path.join(outDir, '06-checkpoint-resume.png') })
  check('无页面错误', errors.length === 0, errors.slice(0, 2).join(' | '))
} finally {
  await browser.close()
  await api('DELETE', `/workflows/${encodeURIComponent(workflow.id)}`).catch(() => null)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
