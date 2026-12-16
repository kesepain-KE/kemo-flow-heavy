// 多模态 UI 冒烟：Studio 加载工作流 → 运行 → 产物预览 <img> 指向资产接口且可加载。
import fs from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'
import { executablePath } from './support/browser.mjs'

import { base as BASE } from './support/base.mjs'
const outDir = path.resolve('tools/e2e/out')
fs.mkdirSync(outDir, { recursive: true })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let passed = 0
const check = (name, ok, detail = '') => {
  if (!ok) throw new Error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
  passed += 1
  console.log(`  PASS ${name}${detail ? `（${detail}）` : ''}`)
}

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const uploadResponse = await fetch(
  `${BASE}/api/assets?file_name=${encodeURIComponent('UI 预览像素.png')}&source=e2e-ui`,
  { method: 'POST', headers: { 'content-type': 'image/png' }, body: png },
)
const asset = (await uploadResponse.json()).asset

const create = await fetch(`${BASE}/api/workflows`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: `多模态 UI 预览 ${Date.now()}`, description: 'e2e' }),
})
const workflow = (await create.json()).workflow
const document = {
  ...workflow,
  description: '多模态 UI 演示：资产输入 → 资产信息。',
  nodes: [
    {
      id: 'asset',
      type: 'module',
      label: '资产输入',
      position: { x: 120, y: 190 },
      config: {
        asset_id: asset.asset_id,
        file_name: asset.file_name,
        mime_type: asset.mime_type,
        size_bytes: asset.size_bytes,
      },
      module: 'kemo.builtin.media-tools/asset_input',
    },
    {
      id: 'info',
      type: 'module',
      label: '资产信息',
      position: { x: 440, y: 190 },
      config: {},
      module: 'kemo.builtin.media-tools/file_info',
    },
  ],
  edges: [
    {
      id: 'edge_asset_info',
      source_node: 'asset',
      source_port: 'file',
      target_node: 'info',
      target_port: 'source',
      kind: 'data',
    },
  ],
}
let workflowId = workflow.id
const documentResponse = await fetch(`${BASE}/api/workflows/${encodeURIComponent(workflow.id)}`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(document),
})
check('创建多模态 UI 夹具工作流', documentResponse.ok, `${workflow.id}`)

const browser = await puppeteer.launch({
  executablePath,
  headless: 'new',
  args: ['--window-size=1680,1000'],
})
try {
  const page = await browser.newPage()
  const consoleErrors = []
  page.on('console', (message) => message.type() === 'error' && consoleErrors.push(message.text()))
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.setViewport({ width: 1680, height: 1000 })
  await page.goto(BASE, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.react-flow__node', { timeout: 20000 })
  await wait(1200)

  const titles = await page.$$eval('.node-title', (nodes) => nodes.map((node) => node.textContent?.trim() ?? ''))
  check('加载到多模态工作流夹具', titles.includes('资产输入') && titles.includes('资产信息'), titles.join(','))

  const runButton = await page.evaluateHandle(() =>
    [...document.querySelectorAll('button.btn')].find((button) => (button.textContent ?? '').trim() === '运行') ?? null,
  )
  const runElement = runButton.asElement()
  check('找到运行按钮', Boolean(runElement))
  await runElement.click()

  let state = ''
  for (let attempt = 0; attempt < 120; attempt += 1) {
    state = await page.evaluate(() => document.querySelector('.status-pill')?.textContent?.trim() ?? '')
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(state)) break
    await wait(250)
  }
  check('UI 运行成功', state === 'succeeded', `state=${state}`)

  const preview = await page.evaluate(() => {
    const image = document.querySelector('.artifact-preview img')
    const text = document.querySelector('.artifact-preview')?.textContent ?? ''
    return {
      hasImage: Boolean(image),
      src: image?.getAttribute('src') ?? '',
      text,
      logHasArtifact: [...document.querySelectorAll('.log-line')].some((line) => (line.textContent ?? '').includes('产物 ')),
    }
  })
  check('出现产物预览图片', preview.hasImage, preview.src)
  check('预览指向资产内容接口', preview.src.includes('/api/assets/sha256%3A') && preview.src.includes('/content'), preview.src)
  check('产物预览展示文件名', preview.text.includes('UI 预览像素.png'), preview.text)
  check('控制台出现产物日志', preview.logHasArtifact)

  const imageBytes = await page.evaluate(async (src) => {
    const response = await fetch(src)
    return { status: response.status, type: response.headers.get('content-type'), length: (await response.arrayBuffer()).byteLength }
  }, preview.src)
  check('预览图片实际加载成功', imageBytes.status === 200 && imageBytes.type === 'image/png' && imageBytes.length === png.length, JSON.stringify(imageBytes))
  const download = await page.$eval('.artifact-download', async link => {
    const response = await fetch(link.href)
    return { status: response.status, disposition: response.headers.get('content-disposition'), size: (await response.arrayBuffer()).byteLength }
  })
  check('产物下载返回附件与完整内容', download.status === 200 && download.disposition?.startsWith('attachment;') && download.size === png.length, JSON.stringify(download))
  check('页面无脚本错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '))

  await page.screenshot({ path: path.join(outDir, '08-multimodal-preview.png') })
  console.log(`\nUI 多模态预览验证通过：${passed} 项`)
} finally {
  await browser.close()
  await fetch(`${BASE}/api/workflows/${encodeURIComponent(workflowId)}`, { method: 'DELETE' }).catch(() => {})
}
