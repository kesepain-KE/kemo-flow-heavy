// UI Registry & Bridge 端到端冒烟：
// 创建夹具工作流 → 选中扩展模块 → 验证 sandbox iframe 握手 → 在扩展面板里改配置 →
// 保存后回读文档 → 运行成功 → 删除夹具；随后验证 page/dialog 挂载点与
// 自定义面板提交 interaction_decision。
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import puppeteer from 'puppeteer-core'
import { executablePath } from './support/browser.mjs'

import { base as BASE } from './support/base.mjs'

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
const toasts = (page) => page.$$eval('.toast', (elements) => elements.map((element) => (element.textContent ?? '').trim()))
const waitToast = async (page, includes, timeout = 15000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const texts = await toasts(page)
    if (texts.some((text) => text.includes(includes))) return true
    await wait(300)
  }
  return false
}
const waitRunState = async (page, wanted, timeout = 40000) => {
  const deadline = Date.now() + timeout
  let state = ''
  while (Date.now() < deadline) {
    state = await page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() ?? '')
    if (wanted.includes(state)) return state
    await wait(400)
  }
  return state
}
const clickButtonByText = async (page, text) => {
  const handle = (
    await page.evaluateHandle(
      (needle) =>
        [...document.querySelectorAll('button')].find((button) => (button.textContent ?? '').trim() === needle) ?? null,
      text,
    )
  ).asElement()
  if (!handle) return false
  await handle.click()
  return true
}

const openModuleTool = async (page, label) => {
  await page.click('.workbench-settings')
  await page.waitForSelector('.key-dialog[open] .module-tools summary', { visible: true })
  await page.click('.module-tools summary')
  return clickButtonByText(page, label)
}

const INITIAL_TEXT = 'Bridge 初始文本'
const UPDATED_TEXT = 'Bridge 面板改写文本'
const fixtureName = `UI Bridge 冒烟 ${Date.now()}`
const fixtureDocument = {
  schema_version: 1,
  name: fixtureName,
  description: 'UI Bridge 冒烟夹具：扩展 component 面板读写常量配置。',
  metadata: {},
  nodes: [
    {
      id: 'bridge_text',
      type: 'module',
      label: '文本常量',
      module: 'kemo.builtin.text-tools/constant',
      position: { x: 80, y: 160 },
      config: { value: INITIAL_TEXT },
    },
    {
      id: 'bridge_report',
      type: 'module',
      label: '文本报告',
      module: 'kemo.builtin.text-tools/report',
      position: { x: 420, y: 160 },
      config: {},
    },
  ],
  edges: [
    {
      id: 'bridge_edge',
      kind: 'data',
      source_node: 'bridge_text',
      source_port: 'text',
      target_node: 'bridge_report',
      target_port: 'text_in',
    },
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
let interactionWorkflowId = ''
try {
  const created = await api('POST', '/workflows', { name: fixtureName, description: fixtureDocument.description })
  check('创建 UI Bridge 夹具', created.ok && Boolean(created.json?.workflow?.id), `${created.status}`)
  if (!created.ok) throw new Error(`创建工作流失败：${created.status}`)
  workflowId = created.json.workflow.id
  const put = await api('PUT', `/workflows/${encodeURIComponent(workflowId)}`, {
    ...fixtureDocument,
    id: workflowId,
  })
  check('写入带扩展面板的夹具文档', put.ok && put.json?.workflow?.nodes?.length === 2, `${put.status}`)

  // 自建人工交互演示工作流，避免依赖其它用例预先创建的夹具（accepted-demo 会清理，套件顺序无关）。
  const interactionCreated = await api('POST', '/workflows', {
    name: `Phase1 人工交互演示 ${Date.now()}`,
    description: 'constant → approve → report',
  })
  if (interactionCreated.ok && interactionCreated.json?.workflow?.id) {
    interactionWorkflowId = interactionCreated.json.workflow.id
    await api('PUT', `/workflows/${encodeURIComponent(interactionWorkflowId)}`, {
      ...interactionCreated.json.workflow,
      description: 'Phase1 人工交互演示：常量文本经人工审批后写入报告。',
      nodes: [
        {
          id: 'text',
          type: 'module',
          label: '文本常量',
          position: { x: 80, y: 160 },
          config: { value: '请审批：KEMO-FLOW-HEAVY Phase 1' },
          module: 'kemo.builtin.text-tools/constant',
        },
        {
          id: 'approve',
          type: 'module',
          label: '人工审批',
          position: { x: 360, y: 160 },
          config: {},
          module: 'kemo.builtin.text-tools/approve',
        },
        {
          id: 'report',
          type: 'module',
          label: '文本报告',
          position: { x: 640, y: 160 },
          config: {},
          module: 'kemo.builtin.text-tools/report',
        },
      ],
      edges: [
        {
          id: 'edge_text_approve',
          source_node: 'text',
          source_port: 'text',
          target_node: 'approve',
          target_port: 'text_in',
          kind: 'data',
        },
        {
          id: 'edge_approve_report',
          source_node: 'approve',
          source_port: 'text_out',
          target_node: 'report',
          target_port: 'text_in',
          kind: 'data',
        },
      ],
    })
  }

  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await wait(600)

  // 明确选中 UI Bridge 夹具（默认选中项可能被后创建的人工交互夹具抢占）。
  const openWorkflow = async (id) => {
    if (!(await page.$('.activity [aria-label="资源管理器"][aria-pressed=true]'))) {
      await page.click('.activity [aria-label="资源管理器"]')
    }
    await page.click(`.file-entry[data-workflow-id="${id}"]`)
    await page.waitForSelector(`.editor-tabs [aria-selected=true][data-workflow-id="${id}"]`)
  }
  await openWorkflow(workflowId)
  await wait(600)

  const constantNode = (
    await page.evaluateHandle(() => {
      const nodes = [...document.querySelectorAll('.react-flow__node')]
      return nodes.find((node) => (node.querySelector('.node-title')?.textContent ?? '').trim() === '文本常量') ?? null
    })
  ).asElement()
  check('找到文本常量节点', Boolean(constantNode))
  await constantNode?.click()

  await page.click('.custom-fields > summary')
  const frameElement = await page.waitForSelector('.ui-bridge-frame', { timeout: 8000 })
  check('检查器渲染扩展 bridge iframe', Boolean(frameElement))
  const frame = await frameElement.contentFrame()
  check('iframe 可访问', Boolean(frame))

  const connected = frame
    ? await frame
        .waitForSelector('#status.connected', { timeout: 8000 })
        .then(() => true)
        .catch(() => false)
    : false
  check('扩展面板完成 postMessage 握手', connected)
  await frame?.waitForSelector('#value', { timeout: 4000 })
  const initialValue = frame ? await frame.$eval('#value', (element) => element.value) : null
  check('扩展面板读到节点配置', initialValue === INITIAL_TEXT, JSON.stringify(initialValue))

  // 在扩展面板中改写文本，走 config_patch → 宿主 onChangeConfig。
  if (frame) {
    await frame.click('#value')
    await frame.$eval('#value', (element) => element.select())
    await frame.type('#value', UPDATED_TEXT)
    await wait(700)
  }
  const declarativeValue = await page.$eval('#cfg-value', (element) => element.value).catch(() => null)
  check('扩展面板变更同步到宿主配置', declarativeValue === UPDATED_TEXT, JSON.stringify(declarativeValue))

  const saveButton = (
    await page.evaluateHandle(() =>
      [...document.querySelectorAll('button')].find((button) => (button.textContent ?? '').includes('保存')) ?? null,
    )
  ).asElement()
  check('找到保存按钮', Boolean(saveButton))
  await saveButton?.click()
  await page.waitForSelector('.toast', { timeout: 8000 })
  const saved = await api('GET', `/workflows/${workflowId}`)
  const savedNode = saved.json?.workflow?.nodes?.find((node) => node.id === 'bridge_text')
  check('保存后文档写入扩展面板配置', savedNode?.config?.value === UPDATED_TEXT, JSON.stringify(savedNode?.config))

  // 运行验证：配置被真实执行。
  await clickButtonByText(page, '运行')
  const state = await waitRunState(page, ['succeeded', 'failed', 'cancelled', 'interrupted'])
  check('扩展面板配置参与运行并成功', state === 'succeeded', `state=${state}`)
  await page.screenshot({ path: path.join(outDir, '03-ui-bridge.png') })

  // console_tab / runtime_view：运行区标签页 + 运行事件订阅。
  const tabLabels = await page.$$eval('.console-tab', (elements) =>
    elements.map((element) => (element.textContent ?? '').trim()),
  )
  check('运行区出现扩展标签页', tabLabels.includes('运行视图'), JSON.stringify(tabLabels))
  const viewTab = (
    await page.evaluateHandle(
      () =>
        [...document.querySelectorAll('.console-tab')].find((element) =>
          (element.textContent ?? '').includes('运行视图'),
        ) ?? null,
    )
  ).asElement()
  await viewTab?.click()
  const consoleFrameElement = await page.waitForSelector('.console-tab-panel .ui-bridge-frame', { timeout: 8000 })
  const consoleFrame = await consoleFrameElement.contentFrame()
  check('console_tab 渲染扩展面板', Boolean(consoleFrame))
  const viewConnected = consoleFrame
    ? await consoleFrame
        .waitForSelector('#status.connected', { timeout: 8000 })
        .then(() => true)
        .catch(() => false)
    : false
  check('运行视图面板完成握手', viewConnected)
  const viewState = consoleFrame
    ? await consoleFrame.$eval('#run-state', (element) => (element.textContent ?? '').trim())
    : ''
  const viewCount = consoleFrame
    ? await consoleFrame.$eval('#event-count', (element) => Number(element.textContent ?? '0'))
    : 0
  check('运行视图订阅到运行状态与事件', viewState === 'succeeded' && viewCount > 0, JSON.stringify({ viewState, viewCount }))

  // 受控动作白名单：run_workflow / validate_workflow / 未知动作。
  if (consoleFrame) {
    await consoleFrame.click('#validate')
    const validateOk = await waitToast(page, '校验通过', 15000)
    check('扩展面板动作 validate_workflow 生效', validateOk, (await toasts(page)).join(' | '))
    // 启动成功后不再显示瞬时提示。验证新的运行 ID 和宿主持久化终态，不能沿用上一轮成功状态。
    const firstId = await page.$eval('.header .tab-badge', el => el.title)
    const createdRun = page.waitForResponse(r => r.request().method() === 'POST' &&
      r.url() === BASE + '/api/workflows/' + workflowId + '/runs', { timeout: 20000 })
    await consoleFrame.click('#run')
    const nextId = (await (await createdRun).json()).run_id
    await page.waitForFunction(id => document.querySelector('.header .tab-badge')?.title === id &&
      document.querySelector('.header .status-pill.succeeded'), { timeout: 20000 }, nextId)
    const latest = (await api('GET', '/runs/' + nextId)).json
    check('扩展面板动作 run_workflow 生效', nextId !== firstId && latest.workflow_id === workflowId &&
      latest.state === 'succeeded', nextId)
    await consoleFrame.click('#unknown')
    await wait(900)
    const unknownResult = await consoleFrame.$eval('#result', (element) => (element.textContent ?? '').trim())
    check('未知动作被宿主拒绝', unknownResult.includes('被拒绝'), unknownResult)
    await wait(1500)
  }

  // global_panel：设置入口打开模块面板浮层。
  check('设置中出现模块面板入口', await openModuleTool(page, '模块面板'))
  const drawer = await page.waitForSelector('.bridge-panel .ui-bridge-frame', { timeout: 6000 }).catch(() => null)
  check('global_panel 浮层渲染扩展面板', Boolean(drawer))
  await page.screenshot({ path: path.join(outDir, '03-ui-bridge-actions.png') })
  await page.click('.bridge-panel-head .btn')
  await page.waitForSelector('.bridge-panel-backdrop', { hidden: true })
  await wait(300)

  // page / dialog 挂载点：打开独立页面，验证配置注入与自定义弹窗。
  check('设置中出现模块页面入口', await openModuleTool(page, '模块页面'))
  const pageFrameElement = await page.waitForSelector('.bridge-page .ui-bridge-frame', { timeout: 8000 })
  const pageFrame = await pageFrameElement.contentFrame()
  const pageConnected = pageFrame
    ? await pageFrame
        .waitForSelector('#status.connected', { timeout: 8000 })
        .then(() => true)
        .catch(() => false)
    : false
  check('page 挂载点完成握手', pageConnected)
  const pageText = pageFrame ? await pageFrame.$eval('#text', (element) => (element.textContent ?? '').trim()) : ''
  check('page 面板注入节点配置', pageText === UPDATED_TEXT, JSON.stringify(pageText))
  await page.screenshot({ path: path.join(outDir, '03-ui-bridge-page.png') })

  await pageFrame?.click('#dialog')
  const dialogFrameElement = await page.waitForSelector('.bridge-dialog .ui-bridge-frame', { timeout: 8000 })
  const dialogFrame = await dialogFrameElement.contentFrame()
  const dialogConnected = dialogFrame
    ? await dialogFrame
        .waitForSelector('#status.connected', { timeout: 8000 })
        .then(() => true)
        .catch(() => false)
    : false
  check('dialog 挂载点由 open_dialog 打开并握手', dialogConnected)
  const dialogDisabled = dialogFrame
    ? await dialogFrame.$eval('#approve', (element) => element.disabled)
    : false
  check('dialog 在无交互时禁用决策按钮', dialogDisabled === true, String(dialogDisabled))
  await page.screenshot({ path: path.join(outDir, '03-ui-bridge-dialog.png') })
  await page.click('.bridge-dialog-head .btn').catch(() => {})
  await wait(300)
  await page.click('.bridge-page-head .btn').catch(() => {})
  await wait(400)

  // interaction_decision：切到人工交互演示工作流，运行到等待交互，
  // 由自定义 dialog 面板读取事件中的 interaction_id 并直接提交决策。
  await waitRunState(page, ['succeeded', 'failed', 'cancelled', 'interrupted'], 30000)
  const demo = await page.$(`.file-entry[data-workflow-id="${interactionWorkflowId}"]`)
  check('找到人工交互演示工作流', Boolean(demo && interactionWorkflowId), interactionWorkflowId)
  await openWorkflow(interactionWorkflowId)
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('.react-flow__node .node-title')].some(
          (element) => (element.textContent ?? '').trim() === '人工审批',
        ),
      { timeout: 15000 },
    )
    .catch(() => {})
  await wait(600)
  await page.screenshot({ path: path.join(outDir, '03-ui-bridge-interaction-workflow.png') })

  // 先打开扩展页面 / 弹窗（不经过内置交互面板），再通过宿主顶栏启动运行；
  // 运行进入 waiting_interaction 后由 dialog 面板提交 interaction_decision。
  check('交互运行打开扩展页面入口', await openModuleTool(page, '模块页面'))
  const demoPageFrameElement = await page.waitForSelector('.bridge-page .ui-bridge-frame', { timeout: 8000 })
  const demoPageFrame = await demoPageFrameElement.contentFrame()
  await demoPageFrame?.waitForSelector('#status.connected', { timeout: 8000 }).catch(() => {})
  await demoPageFrame?.click('#dialog')
  await page.waitForSelector('.bridge-dialog .ui-bridge-frame', { timeout: 8000 })
  const demoDialogFrame = await (await page.$('.bridge-dialog .ui-bridge-frame'))?.contentFrame()
  await demoDialogFrame?.waitForSelector('#status.connected', { timeout: 8000 }).catch(() => {})

  // 弹窗是模态浮层，用脚本触发顶栏「运行」，模拟快捷键/程序化启动。
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(
      (element) => (element.textContent ?? '').trim() === '运行',
    )
    button?.click()
  })
  const waiting = await waitRunState(page, ['waiting_interaction', 'failed', 'succeeded'], 30000)
  check('人工交互运行进入等待交互状态', waiting === 'waiting_interaction', `state=${waiting}`)

  let interactionId = ''
  const interactionDeadline = Date.now() + 15000
  while (Date.now() < interactionDeadline) {
    const frameElement = await page.$('.bridge-dialog .ui-bridge-frame')
    const frame = frameElement ? await frameElement.contentFrame() : null
    interactionId = frame ? await frame.$eval('#interaction-id', (element) => (element.textContent ?? '').trim()) : ''
    if (interactionId && interactionId !== '—') break
    await wait(400)
  }
  check('dialog 面板通过事件订阅到 interaction_id', Boolean(interactionId) && interactionId !== '—', interactionId)

  const approveFrameElement = await page.$('.bridge-dialog .ui-bridge-frame')
  const approveFrame = approveFrameElement ? await approveFrameElement.contentFrame() : null
  await approveFrame?.click('#approve')
  const decisionToast = await waitToast(page, '已提交决策', 15000)
  check('dialog 提交 interaction_decision 成功', decisionToast, (await toasts(page)).join(' | '))
  const finalState = await waitRunState(page, ['succeeded', 'failed', 'cancelled', 'interrupted'], 40000)
  check('人工决策后运行成功恢复', finalState === 'succeeded', `state=${finalState}`)
  await page.screenshot({ path: path.join(outDir, '03-ui-bridge-dialog-decision.png') })
  await page.click('.bridge-page-head .btn').catch(() => {})
  await wait(400)

  const resourceErrors = consoleErrors.filter((text) => !text.includes('404'))
  check('浏览器无 page 错误', resourceErrors.length === 0, resourceErrors.slice(0, 3).join(' | '))
} catch (error) {
  failed += 1
  console.error(`E2E 异常：${error instanceof Error ? error.message : String(error)}`)
  await page.screenshot({ path: path.join(outDir, '99-ui-bridge-failure.png') }).catch(() => {})
} finally {
  if (workflowId) {
    const removed = await api('DELETE', `/workflows/${encodeURIComponent(workflowId)}`)
    console.log(`  INFO 已删除 UI Bridge 夹具 (${removed.status})`)
  }
  if (interactionWorkflowId) {
    const removed = await api('DELETE', `/workflows/${encodeURIComponent(interactionWorkflowId)}`)
    console.log(`  INFO 已删除人工交互夹具 (${removed.status})`)
  }
  await browser.close()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
