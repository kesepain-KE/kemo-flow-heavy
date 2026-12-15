// KEMO-FLOW-HEAVY Phase 1 配置边 UI 验证：
// 在 Studio 中把“提示词配置/API 配置”节点的 config 输出拖到“配置组装”节点的
// cfg 输入，保存后回读文档确认 kind=config 绑定，再运行校验装配结果。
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

const name = `E2E 配置边 ${Date.now()}`
const created = await api('POST', '/workflows', { name, description: 'config edges UI fixture' })
const workflowId = created.json.workflow.id
const document = {
  schema_version: 1,
  id: workflowId,
  name,
  description: 'config edges UI fixture',
  revision: created.json.workflow.revision,
  metadata: {},
  nodes: [
    {
      id: 'seed',
      type: 'module',
      label: '种子文本',
      position: { x: 40, y: 380 },
      config: { value: 'hello ui config' },
      module: 'kemo.builtin.text-tools/constant',
    },
    {
      id: 'prompt',
      type: 'module',
      label: '提示词配置',
      position: { x: 40, y: 60 },
      config: { system: '你是 KEMO 摘要助手。', user: '请总结：{{text}}' },
      module: 'kemo.builtin.text-tools/prompt_template',
    },
    {
      id: 'api',
      type: 'module',
      label: 'API 配置',
      position: { x: 40, y: 220 },
      config: { model: 'kemo-ui-model', base_url: 'http://127.0.0.1:11434/v1', temperature: 0.2 },
      module: 'kemo.builtin.text-tools/api_config',
    },
    {
      id: 'compose',
      type: 'module',
      label: '配置组装',
      position: { x: 460, y: 220 },
      config: {},
      module: 'kemo.builtin.text-tools/compose',
    },
  ],
  edges: [
    {
      id: 'e-data',
      kind: 'data',
      source_node: 'seed',
      source_port: 'text',
      target_node: 'compose',
      target_port: 'text_in',
    },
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

const handlePoint = (nodeId, handleId) =>
  page.evaluate(
    (id, handle) => {
      const node = document.querySelector(`.react-flow__node[data-id="${id}"]`)
      const element = node?.querySelector(`.react-flow__handle[data-handleid="${handle}"]`)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    },
    nodeId,
    handleId,
  )
const dragMouse = async (from, to) => {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await wait(120)
  await page.mouse.move(from.x + 6, from.y + 6, { steps: 4 })
  await page.mouse.move(to.x, to.y, { steps: 24 })
  await wait(200)
  await page.mouse.up()
  await wait(600)
}
const edgeCount = () => page.evaluate(() => document.querySelectorAll('.react-flow__edge').length)

try {
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await page.waitForSelector('.module-item', { timeout: 20000 })
  await wait(700)
  check('画布加载 4 节点 1 数据边', (await edgeCount()) === 1, JSON.stringify({ edges: await edgeCount() }))

  const promptHandle = await handlePoint('prompt', 'config')
  const composePrompt = await handlePoint('compose', 'prompt')
  check('提示词配置输出与消费方 cfg 输入可定位', Boolean(promptHandle) && Boolean(composePrompt), JSON.stringify({ promptHandle, composePrompt }))
  if (promptHandle && composePrompt) await dragMouse(promptHandle, composePrompt)
  check('拖拽后出现配置边', (await edgeCount()) === 2, `edges=${await edgeCount()}`)

  const apiHandle = await handlePoint('api', 'config')
  const composeApi = await handlePoint('compose', 'api')
  check('API 配置输出与消费方 cfg 输入可定位', Boolean(apiHandle) && Boolean(composeApi), JSON.stringify({ apiHandle, composeApi }))
  if (apiHandle && composeApi) await dragMouse(apiHandle, composeApi)
  check('两条配置边均出现', (await edgeCount()) === 3, `edges=${await edgeCount()}`)
  check('配置边标签渲染', (await page.$$('.edge-label-config')).length === 2, `${(await page.$$('.edge-label-config')).length} 个标签`)
  await page.screenshot({ path: path.join(outDir, '05-config-edges.png') })

  const saveButton = (
    await page.evaluateHandle(() => [...document.querySelectorAll('button.btn')].find((button) => (button.textContent ?? '').includes('保存')) ?? null)
  ).asElement()
  check('找到保存按钮', Boolean(saveButton))
  await saveButton.click()
  await page.waitForSelector('.toast', { timeout: 8000 })
  const toastText = await page.$eval('.toast', (element) => (element.textContent ?? '').trim())
  check('保存提示出现', /已保存/.test(toastText), toastText)
  const saved = await api('GET', `/workflows/${encodeURIComponent(workflowId)}`)
  const edges = saved.json.workflow.edges
  const configEdges = edges.filter((edge) => edge.kind === 'config')
  check('回读文档包含 2 条配置边', configEdges.length === 2, JSON.stringify(edges.map((edge) => `${edge.kind}:${edge.target_port}`)))
  check(
    '配置边绑定到正确的 config input',
    configEdges.some((edge) => edge.target_node === 'compose' && edge.target_port === 'prompt') &&
      configEdges.some((edge) => edge.target_node === 'compose' && edge.target_port === 'api'),
    JSON.stringify(configEdges.map((edge) => `${edge.source_node}->${edge.target_port}`)),
  )

  const runButton = (
    await page.evaluateHandle(() => [...document.querySelectorAll('button.btn')].find((button) => (button.textContent ?? '').includes('运行')) ?? null)
  ).asElement()
  check('找到运行按钮', Boolean(runButton))
  await runButton.click()
  let runState = ''
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    runState = await page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() ?? '')
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(runState)) break
    await wait(500)
  }
  check('运行成功结束', runState === 'succeeded', `state=${runState}`)
  const runs = await api('GET', '/runs')
  const runRecord = (runs.json.runs ?? []).find((item) => item.workflow_id === workflowId)
  check('找到本次运行记录', Boolean(runRecord), `${(runs.json.runs ?? []).length} 条运行`)
  const runId = runRecord?.run_id
  const nodes = runId ? await api('GET', `/runs/${encodeURIComponent(runId)}/nodes`) : { json: { nodes: [] } }
  const composed = nodes.json.nodes.find((node) => node.node_id === 'compose')?.outputs?.text?.[0]?.value
  let parsed = null
  try {
    parsed = JSON.parse(composed)
  } catch {
    parsed = null
  }
  check('运行使用 UI 绑定的配置', parsed?.model === 'kemo-ui-model' && parsed?.user === '请总结：hello ui config', String(composed).slice(0, 160))
  check('无 page 错误', consoleErrors.filter((text) => !text.includes('404')).length === 0, consoleErrors.slice(0, 2).join(' | '))
} catch (error) {
  failed += 1
  console.error(`E2E 异常：${error instanceof Error ? error.message : String(error)}`)
  await page.screenshot({ path: path.join(outDir, '99-config-failure.png') }).catch(() => {})
} finally {
  await api('DELETE', `/workflows/${encodeURIComponent(workflowId)}`).catch(() => {})
  console.log('fixture workflow deleted')
  await browser.close()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
