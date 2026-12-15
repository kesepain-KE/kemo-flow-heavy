// 最终验收演示：全新注册包 kemo.demo.json-tools（JSON 抽取 → 模板渲染 → 人工审批 → 文件输出）
// 验证：注册包安装（热重载）→ 数据契约校验 → 包提供的配置面板（声明式 + Bridge 组件）→
// 运行 → 人工审批挂起/恢复 → 节点输出与产物事件。全程不修改核心框架。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动，apps/studio/dist 已构建。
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

const PACKAGE_ID = 'kemo.demo.json-tools'
const SAMPLE_JSON = JSON.stringify({ order: { id: 'A-1024', amount: 1280, tags: ['vip', 'rush'] }, customer: { name: 'Ada', level: 3 } }, null, 2)
const SAMPLE_PATHS = ['order.id', 'order.amount', 'order.tags.0', 'customer.name', 'customer.level']
const fixtureName = `最终验收演示 ${Date.now()}`
const fixtureDocument = {
  schema_version: 1,
  name: fixtureName,
  description: '验收演示：JSON 文档 → 字段抽取 → 模板渲染（人工审批）→ 结果文件。',
  metadata: {},
  nodes: [
    {
      id: 'source',
      type: 'module',
      label: 'JSON 文档输入',
      module: 'kemo.demo.json-tools/source',
      position: { x: 60, y: 180 },
      config: { value: SAMPLE_JSON },
    },
    {
      id: 'extract',
      type: 'module',
      label: '字段抽取',
      module: 'kemo.demo.json-tools/extract',
      position: { x: 340, y: 180 },
      config: { paths: 'order.id\norder.amount\ncustomer.name' },
    },
    {
      id: 'template',
      type: 'module',
      label: '模板渲染与审批',
      module: 'kemo.demo.json-tools/template',
      position: { x: 620, y: 180 },
      config: { prefix: '【已审批】\n', suffix: '', require_approval: true },
    },
    {
      id: 'save',
      type: 'module',
      label: '结果文件输出',
      module: 'kemo.demo.json-tools/save',
      position: { x: 900, y: 180 },
      config: { file_name: 'acceptance.md' },
    },
  ],
  edges: [
    { id: 'e1', kind: 'data', source_node: 'source', source_port: 'source', target_node: 'extract', target_port: 'source' },
    { id: 'e2', kind: 'data', source_node: 'extract', source_port: 'fields', target_node: 'template', target_port: 'fields' },
    { id: 'e3', kind: 'data', source_node: 'template', source_port: 'text', target_node: 'save', target_port: 'text_in' },
  ],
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

let workflowId = ''
try {
  // 1. 热重载后发现注册包
  const reload = await api('POST', '/extensions/reload', {})
  const snapshot = reload.json?.extensions ?? {}
  const loaded = (snapshot.modules ?? []).filter((module) => module.package === PACKAGE_ID)
  check('热重载发现验收演示包', reload.ok && loaded.length === 4, `${reload.status} modules=${loaded.length}`)
  check(
    '包提供独立执行器',
    (snapshot.executors ?? []).some((executor) => executor.package === PACKAGE_ID),
    String(snapshot.errors?.length ?? 0),
  )

  // 2. 创建工作流并校验数据契约
  const created = await api('POST', '/workflows', { name: fixtureName, description: fixtureDocument.description })
  check('创建工作流', created.ok && Boolean(created.json?.workflow?.id), `${created.status}`)
  if (!created.ok) throw new Error(`创建工作流失败：${created.status}`)
  workflowId = created.json.workflow.id
  const put = await api('PUT', `/workflows/${encodeURIComponent(workflowId)}`, { ...fixtureDocument, id: workflowId })
  check('写入四节点演示文档', put.ok && put.json?.workflow?.nodes?.length === 4, `${put.status}`)
  const validation = await api('POST', `/workflows/${encodeURIComponent(workflowId)}/validate`, {})
  check(
    '数据契约校验通过（object/string/file 端口）',
    validation.ok && validation.json?.valid === true,
    JSON.stringify(validation.json?.problems ?? '').slice(0, 160),
  )

  // 3. 浏览器：包提供的配置面板
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await wait(700)
  const extractNode = (
    await page.evaluateHandle(() => {
      const nodes = [...document.querySelectorAll('.react-flow__node')]
      return nodes.find((node) => (node.querySelector('.node-title')?.textContent ?? '').trim() === '字段抽取') ?? null
    })
  ).asElement()
  check('找到字段抽取节点', Boolean(extractNode))
  await extractNode?.click()
  const frameElement = await page.waitForSelector('.ui-bridge-frame', { timeout: 8000 }).catch(() => null)
  check('检查器渲染注册包 Bridge 面板', Boolean(frameElement))
  const frame = frameElement ? await frameElement.contentFrame() : null
  const connected = frame
    ? await frame.waitForSelector('#status.connected', { timeout: 8000 }).then(() => true).catch(() => false)
    : false
  check('Bridge 面板完成握手', connected)
  const panelPaths = frame ? await frame.$eval('#paths', (element) => element.value).catch(() => null) : null
  check('Bridge 面板读到节点配置', panelPaths === 'order.id\norder.amount\ncustomer.name', JSON.stringify(panelPaths))
  if (frame) {
    await frame.click('#sample')
    await wait(800)
  }
  const declaredPaths = await page.$eval('#cfg-paths', (element) => element.value).catch(() => null)
  check(
    'Bridge 面板变更同步到宿主声明式配置',
    declaredPaths === SAMPLE_PATHS.join('\n'),
    JSON.stringify(declaredPaths),
  )

  const saveButton = (
    await page.evaluateHandle(() =>
      [...document.querySelectorAll('button')].find((button) => (button.textContent ?? '').includes('保存')) ?? null,
    )
  ).asElement()
  await saveButton?.click()
  await page.waitForSelector('.toast', { timeout: 8000 })
  const saved = await api('GET', `/workflows/${encodeURIComponent(workflowId)}`)
  const savedExtract = saved.json?.workflow?.nodes?.find((node) => node.id === 'extract')
  check(
    '保存后文档写入面板配置',
    savedExtract?.config?.paths === SAMPLE_PATHS.join('\n'),
    JSON.stringify(savedExtract?.config?.paths ?? ''),
  )

  // 4. 运行 → 人工审批挂起 → 批准 → 成功
  const runButton = (
    await page.evaluateHandle(() =>
      [...document.querySelectorAll('button')].find((button) => (button.textContent ?? '').includes('运行')) ?? null,
    )
  ).asElement()
  await runButton?.click()
  const overlay = await page.waitForSelector('.interaction-overlay', { timeout: 30000 }).catch(() => null)
  check('运行在审批节点挂起并弹出交互面板', Boolean(overlay))
  const overlayTitle = overlay ? await page.$eval('.interaction-title', (element) => element.textContent?.trim() ?? '') : ''
  check('交互面板来自注册包声明的审批 schema', overlayTitle.includes('是否批准'), overlayTitle)
  const approveButton = await page.waitForSelector('.interaction-approve .btn.accent', { timeout: 5000 }).catch(() => null)
  check('审批面板渲染批准按钮', Boolean(approveButton))
  await approveButton?.click()

  let runState = ''
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    runState = await page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() ?? '')
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(runState)) break
    await wait(500)
  }
  check('人工批准后运行成功', runState === 'succeeded', `state=${runState}`)
  await page.screenshot({ path: path.join(outDir, '04-acceptance-json-tools.png') })

  // 5. 节点输出与产物事件
  const runs = await api('GET', '/runs?limit=5')
  const run = runs.json?.runs?.find((item) => item.workflow_id === workflowId)
  if (!run) throw new Error('未找到本次运行记录')
  const nodes = await api('GET', `/runs/${encodeURIComponent(run.run_id)}/nodes`)
  const templateNode = nodes.json?.nodes?.find((node) => node.node_id === 'template')
  const saveNode = nodes.json?.nodes?.find((node) => node.node_id === 'save')
  const rendered = templateNode?.outputs?.text?.[0]?.value ?? ''
  check('模板节点输出包含审批前缀', rendered.startsWith('【已审批】\n'), JSON.stringify(rendered.slice(0, 40)))
  check('模板节点输出包含抽取字段', rendered.includes('A-1024') && rendered.includes('Ada'), '')
  const artifactId = saveNode?.outputs?.report?.[0]?.value?.asset_id
  check('文件输出节点产生产物', typeof artifactId === 'string' && artifactId.length > 0, String(artifactId ?? ''))
  let events = []
  let seq = 0
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const eventPage = await api('GET', `/runs/${encodeURIComponent(run.run_id)}/events?since_seq=${seq}&limit=500`)
    events.push(...(eventPage.json?.events ?? []))
    seq = eventPage.json?.last_seq ?? seq
    if (events.some((event) => event.type === 'run.finished')) break
    await wait(250)
  }
  const types = new Set(events.map((event) => event.type))
  check('运行事件包含 artifact 与审批交互', types.has('node.artifact') && types.has('node.interaction_requested'), '')
  check('浏览器无 page 错误', consoleErrors.filter((text) => !text.includes('404')).length === 0, consoleErrors.slice(0, 2).join(' | '))
} catch (error) {
  failed += 1
  console.error(`E2E 异常：${error instanceof Error ? error.message : String(error)}`)
  await page.screenshot({ path: path.join(outDir, '99-acceptance-failure.png') }).catch(() => {})
} finally {
  if (workflowId) {
    const removed = await api('DELETE', `/workflows/${encodeURIComponent(workflowId)}`)
    console.log(`  INFO 已删除验收演示夹具 (${removed.status})`)
  }
  await browser.close()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
