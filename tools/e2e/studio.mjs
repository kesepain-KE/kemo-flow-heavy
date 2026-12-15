// KEMO-FLOW-HEAVY 工作台端到端冒烟：
// 创建独立夹具工作流 → 加载 → 选中编辑 → 新增移动模块 → 连线 → 保存 → 运行成功 → 删除夹具。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动，且 apps/studio/dist 已构建。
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

const byText = async (selector, text) =>
  (
    await page.evaluateHandle(
      (sel, needle) =>
        [...document.querySelectorAll(sel)].find((element) => (element.textContent ?? '').includes(needle)) ?? null,
      selector,
      text,
    )
  ).asElement()

const nodeByTitle = async (title) =>
  (
    await page.evaluateHandle((needle) => {
      const nodes = [...document.querySelectorAll('.react-flow__node')]
      return nodes.find((node) => (node.querySelector('.node-title')?.textContent ?? '').trim() === needle) ?? null
    }, title)
  ).asElement()

const handlePoint = async (nodeElement, target) => {
  const box = await nodeElement.evaluate((node, isSource) => {
    const styles = isSource ? '.react-flow__handle.source' : '.react-flow__handle.target'
    const handle = node.querySelector(styles)
    if (!handle) return null
    const rect = handle.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  }, target)
  return box
}

const dragMouse = async (from, to) => {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await wait(120)
  await page.mouse.move(from.x + 6, from.y + 6, { steps: 4 })
  await page.mouse.move(to.x, to.y, { steps: 20 })
  await wait(200)
  await page.mouse.up()
  await wait(500)
}

let workflowId = ''
let original = null
let createdFixture = false
const nodeTitles = async () =>
  page.evaluate(() => [...document.querySelectorAll('.node-title')].map((element) => (element.textContent ?? '').trim()))

// 自建夹具：不与 data-kemo 中已有工作流耦合；Studio 默认加载列表第一条，新建工作流更新时间最新。
const FIXTURE_NAME = `E2E 冒烟 ${Date.now()}`
const FIXTURE_DESCRIPTION = 'E2E 冒烟夹具：常量文本 → 转大写 → 文本报告。'
const FIXTURE_DOCUMENT = {
  schema_version: 1,
  name: FIXTURE_NAME,
  description: FIXTURE_DESCRIPTION,
  metadata: {},
  nodes: [
    {
      id: 'e2e_text',
      type: 'module',
      label: '文本常量',
      module: 'kemo.builtin.text-tools/constant',
      position: { x: 80, y: 160 },
      config: { value: 'KEMO E2E 输入文本' },
    },
    {
      id: 'e2e_upper',
      type: 'module',
      label: '转大写',
      module: 'kemo.builtin.text-tools/upper',
      position: { x: 380, y: 160 },
      config: {},
    },
    {
      id: 'e2e_report',
      type: 'module',
      label: '文本报告',
      module: 'kemo.builtin.text-tools/report',
      position: { x: 680, y: 160 },
      config: {},
    },
  ],
  edges: [
    {
      id: 'e2e_text_upper',
      kind: 'data',
      source_node: 'e2e_text',
      source_port: 'text',
      target_node: 'e2e_upper',
      target_port: 'text_in',
    },
    {
      id: 'e2e_upper_report',
      kind: 'data',
      source_node: 'e2e_upper',
      source_port: 'text',
      target_node: 'e2e_report',
      target_port: 'text_in',
    },
  ],
}

const createFixture = async () => {
  const created = await api('POST', '/workflows', { name: FIXTURE_NAME, description: FIXTURE_DESCRIPTION })
  check('创建 E2E 夹具工作流', created.ok && Boolean(created.json?.workflow?.id), `${created.status}`)
  if (!created.ok) throw new Error(`创建工作流失败：${created.status} ${JSON.stringify(created.json)}`)
  const id = created.json.workflow.id
  const put = await api('PUT', `/workflows/${encodeURIComponent(id)}`, { ...FIXTURE_DOCUMENT, id })
  check('写入夹具节点与连线', put.ok && put.json?.workflow?.nodes?.length === 3, `${put.status}`)
  if (!put.ok) throw new Error(`写入夹具失败：${put.status} ${JSON.stringify(put.json)}`)
  return { id, document: put.json.workflow }
}

try {
  const fixture = await createFixture()
  workflowId = fixture.id
  original = fixture.document
  createdFixture = true

  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await page.waitForSelector('.module-item', { timeout: 20000 })
  await wait(600)

  const initial = await page.evaluate(() => ({
    nodes: document.querySelectorAll('.react-flow__node').length,
    edges: document.querySelectorAll('.react-flow__edge').length,
    modules: document.querySelectorAll('.module-item').length,
    title: document.querySelector('.workflow-name')?.textContent ?? '',
  }))
  check('初始画布有 3 节点 2 连线', initial.nodes === 3 && initial.edges === 2, JSON.stringify(initial))
  check('调色板包含注册包模块', initial.modules >= 4, `${initial.modules} 个模块`)
  await page.screenshot({ path: path.join(outDir, '01-studio.png') })

  // 1. 选中常量节点并编辑声明式配置
  const constantNode = await nodeByTitle('文本常量')
  check('找到文本常量节点', Boolean(constantNode))
  await constantNode.click()
  await page.waitForSelector('#cfg-value', { timeout: 5000 })
  await page.click('#cfg-value', { clickCount: 3 })
  await page.keyboard.type('KEMO E2E 输入文本')
  await wait(400)
  check('编辑后出现未保存标记', Boolean(await page.$('.dirty-dot')))

  // 2. 从调色板新增“文本小写”模块，并移动到画布下方空白处
  const beforeIds = await page.evaluate(() =>
    [...document.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('data-id')),
  )
  const lowerItem = await byText('.module-item', '文本小写')
  check('找到文本小写模块项', Boolean(lowerItem))
  await lowerItem.click()
  await wait(700)
  const afterIds = await page.evaluate(() =>
    [...document.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('data-id')),
  )
  const addedId = afterIds.find((id) => !beforeIds.includes(id))
  check('点击调色板新增节点', afterIds.length === 4 && Boolean(addedId), `added=${addedId}`)

  const addedNode = addedId ? await page.$(`.react-flow__node[data-id="${addedId}"]`) : null
  check('定位新增节点', Boolean(addedNode))
  if (addedNode) {
    const grab = await addedNode.evaluate((node) => {
      const top = node.querySelector('.node-top')
      const rect = (top ?? node).getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    })
    await dragMouse(grab, { x: Math.max(320, grab.x - 300), y: grab.y + 260 })
    await wait(400)
  }
  check('移动后仍为 4 节点', (await nodeTitles()).length === 4)

  // 3. 转大写输出 → 文本小写输入 连线
  const upperNode = await nodeByTitle('转大写')
  const lowerNode = await nodeByTitle('文本小写')
  check('找到转大写/文本小写节点', Boolean(upperNode) && Boolean(lowerNode))
  const from = await handlePoint(upperNode, true)
  const to = await handlePoint(lowerNode, false)
  check('端口 Handle 可定位', Boolean(from) && Boolean(to), JSON.stringify({ from, to }))
  if (from && to) {
    await dragMouse(from, to)
  }
  await wait(500)
  const edgesAfter = await page.evaluate(() => document.querySelectorAll('.react-flow__edge').length)
  check('连线后边数变为 3', edgesAfter === 3, `edges=${edgesAfter}`)

  // 4. 保存
  const saveButton = await byText('button.btn', '保存')
  check('找到保存按钮', Boolean(saveButton))
  await saveButton.click()
  await page.waitForSelector('.toast', { timeout: 8000 })
  const toastText = await page.$eval('.toast', (element) => (element.textContent ?? '').trim())
  check('保存提示出现', /已保存/.test(toastText), toastText)
  const saved = await api('GET', `/workflows/${workflowId}`)
  check(
    '保存后文档包含 4 节点 3 连线',
    saved.json?.workflow?.nodes?.length === 4 && saved.json?.workflow?.edges?.length === 3,
    JSON.stringify({
      nodes: saved.json?.workflow?.nodes?.length,
      edges: saved.json?.workflow?.edges?.length,
      revision: saved.json?.revision,
    }),
  )

  // 5. 运行并等待成功
  const runButton = await byText('button.btn', '运行')
  check('找到运行按钮', Boolean(runButton))
  await runButton.click()
  let runState = ''
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    runState = await page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() ?? '')
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(runState)) break
    await wait(500)
  }
  const runEvidence = await page.evaluate(() => ({
    lines: document.querySelectorAll('.log-line').length,
    hasArtifact: [...document.querySelectorAll('.log-type')].some((element) => (element.textContent ?? '').includes('artifact')),
    status: document.querySelector('.status-pill')?.textContent?.trim() ?? '',
  }))
  check('运行成功结束', runState === 'succeeded', `state=${runState} ${JSON.stringify(runEvidence)}`)
  check('控制台收到运行事件', runEvidence.lines > 0, `${runEvidence.lines} 行`)
  check('出现产物事件', runEvidence.hasArtifact, `artifact=${runEvidence.hasArtifact}`)
  await page.screenshot({ path: path.join(outDir, '02-run.png') })

  const resourceErrors = consoleErrors.filter((text) => !text.includes('404'))
  check('浏览器无 page/运行错误', resourceErrors.length === 0, resourceErrors.slice(0, 3).join(' | '))
} catch (error) {
  failed += 1
  console.error(`E2E 异常：${error instanceof Error ? error.message : String(error)}`)
  await page.screenshot({ path: path.join(outDir, '99-failure.png') }).catch(() => {})
} finally {
  if (createdFixture && workflowId) {
    const removed = await api('DELETE', `/workflows/${encodeURIComponent(workflowId)}`)
    console.log(`  INFO 已删除 E2E 夹具工作流 (${removed.status})`)
  }
  await browser.close()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
