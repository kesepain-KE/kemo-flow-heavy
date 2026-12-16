import assert from 'node:assert/strict'
import path from 'node:path'
import { readFile, readdir } from 'node:fs/promises'
import JSZip from 'jszip'
import puppeteer from 'puppeteer-core'
import { base, sandbox } from './support/base.mjs'
import { executablePath } from './support/browser.mjs'
import { client, node, until } from './support/workflow.mjs'

const c = client(base)
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1480, height: 900 } })
const page = await browser.newPage()
page.setDefaultTimeout(10000)
const errors = []
page.on('pageerror', error => errors.push(error.message))
const shot = name => page.screenshot({ path: path.join(process.env.UI_TEMP, name + '.png') })
const hotkey = async (key, action) => {
  await page.keyboard.down(key)
  try { await action() } finally { await page.keyboard.up(key) }
}
const menu = async label => {
  const button = await page.waitForFunction(text => [...document.querySelectorAll('[role=menuitem]')].find(el => el.textContent.includes(text)), {}, label)
  await button.asElement().click()
}
const file = name => '.assets .doc-detail[aria-label="预览 ' + name + '"]'
const ns = 'http://schemas.openxmlformats.org/'
async function office(slide) {
  const zip = new JSZip()
  const main = slide ? 'ppt/presentation.xml' : 'word/document.xml'
  const prefix = slide ? 'presentationml' : 'wordprocessingml'
  const links = (kind, target) => '<Relationships xmlns="' + ns + 'package/2006/relationships"><Relationship Id="rId1" Type="' +
    ns + 'officeDocument/2006/relationships/' + kind + '" Target="' + target + '"/></Relationships>'
  zip.file('_rels/.rels', links('officeDocument', main))
  zip.file('[Content_Types].xml', '<Types xmlns="' + ns + 'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Override PartName="/' + main + '" ContentType="application/vnd.openxmlformats-officedocument.' + prefix + (slide ? '.presentation' : '.document') +
    '.main+xml"/>' + (slide ? '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' : '') + '</Types>')
  if (slide) {
    zip.file(main, '<p:presentation xmlns:p="' + ns + 'presentationml/2006/main" xmlns:r="' + ns + 'officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>')
    zip.file('ppt/_rels/presentation.xml.rels', links('slide', 'slides/slide1.xml'))
    zip.file('ppt/slides/slide1.xml', '<p:sld xmlns:p="' + ns + 'presentationml/2006/main" xmlns:a="' + ns + 'drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="标题"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="6000000" cy="1600000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="3600"/><a:t>Kemo Preview</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
  } else zip.file(main, '<w:document xmlns:w="' + ns + 'wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Kemo Preview</w:t></w:r></w:p></w:body></w:document>')
  return zip.generateAsync({ type: 'nodebuffer' })
}

try {
  await page.setContent('<h1>Portable document</h1>')
  const pdf = await page.pdf()
  const wav = Buffer.alloc(8044)
  wav.write('RIFF'); wav.writeUInt32LE(8036, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28)
  wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(8000, 40)
  const files = [
    ['演示.webm', 'video/webm', await readFile(new URL('./fixtures/preview.webm', import.meta.url))],
    ['研究笔记.md', 'text/markdown', '# 工作流调研摘要\n\n把各次运行的结果放在一起比较，**保留原始资料**。\n\n## 处理进度\n\n| 阶段 | 状态 |\n|---|---|\n| 文档读取 | 已完成 |\n| 资料核对 | 已完成 |\n\n> 下一步：整理结论，输出最终报告。\n\n<script>alert(1)</script>'],
    ['参考资料.txt', 'text/plain', '<b>保留原文</b>'],
    ['项目说明.docx', 'application/octet-stream', await office(false)],
    ['项目演示.pptx', 'application/octet-stream', await office(true)],
    ['封面.png', 'image/png', await page.screenshot()],
    ['录音.wav', 'audio/wav', wav],
    ['报告.pdf', 'application/pdf', pdf],
    ['不支持.bin', 'application/octet-stream', Buffer.from([1, 2, 3])],
  ]
  const nodes = []
  for (const [file_name, mime_type, body] of files) {
    const response = await fetch(base + '/api/assets?file_name=' + encodeURIComponent(file_name), {
      method: 'POST', headers: { 'content-type': mime_type }, body,
    })
    assert.ok(response.ok)
    const { asset } = await response.json()
    nodes.push({ ...node('asset' + nodes.length, 'media-tools/asset_input', {
      asset_id: asset.asset_id, size_bytes: asset.size_bytes, file_name, mime_type,
    }), position: { x: nodes.length * 270, y: 0 } })
  }
  await c.save('流程草稿', [node('seed', 'text-tools/constant', { value: 'sample' })], [])
  const { route } = await c.save('文档研读与核查', nodes, [])
  const { run_id } = await c.api(route + '/runs', {})
  await c.state(run_id, 'succeeded')
  await page.goto(base, { waitUntil: 'networkidle2' })
  await page.waitForSelector('.file-tab.active')
  const count = () => page.$$eval('.react-flow__node', nodes => nodes.length)
  assert.equal(await count(), files.length)
  await page.click('.activity [aria-label="模块库"]')
  await page.click('.palette .panel-title', { button: 'right' })
  await page.waitForSelector('[aria-label="模块操作"]')
  await menu('折叠全部')
  assert.equal((await page.$$('.module-item')).length, 0)
  await page.focus('.palette .pkg-title')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  assert.ok(await page.$('.module-item:focus'))
  await page.keyboard.press('ArrowLeft')
  assert.ok(await page.$('.palette .pkg-title:focus'))
  await page.keyboard.press('Escape')
  const modules = await page.$$('.module-item')
  await hotkey('Control', async () => { await modules[0].click(); await modules[1].click() })
  assert.equal(await count(), files.length)
  await modules[0].click({ button: 'right' })
  await menu('添加 2 个模块')
  await page.waitForFunction(n => document.querySelectorAll('.react-flow__node').length === n + 2, {}, files.length)
  await hotkey('Control', () => page.keyboard.press('z'))
  assert.equal(await count(), files.length)
  await modules[0].click()
  await page.waitForSelector('.dirty-dot')
  const viewport = () => page.$eval('.react-flow__viewport', el => el.style.transform)
  const before = await viewport()
  console.log('PASS 模块 Ctrl 多选无副作用、右键批量添加和一次撤销')
  await page.click('.activity [aria-label="资产文档"]')
  await page.waitForSelector(file('研究笔记.md'))
  await page.click('.asset-tree .pkg-title', { button: 'right' })
  await page.waitForSelector('[aria-label="资产操作"]')
  await page.keyboard.press('Escape')
  const rows = await page.$$('.asset-tree .doc-detail')
  await hotkey('Control', () => rows[0].click())
  await hotkey('Shift', () => rows[2].click())
  assert.equal((await page.$$('.asset-tree .doc-detail[aria-pressed=true]')).length, 3)
  await hotkey('Control', () => page.keyboard.press('a'))
  assert.equal((await page.$$('.asset-tree .doc-detail[aria-pressed=true]')).length, files.length)
  await page.keyboard.press('Escape')
  await hotkey('Control', async () => {
    await page.click(file('研究笔记.md'))
    await page.click(file('参考资料.txt'))
  })
  assert.equal(await page.$('.file-preview'), null)
  await page.click('.activity [aria-label="资源管理器"]')
  await page.click('.activity [aria-label="资产文档"]')
  assert.equal((await page.$$('.asset-tree .doc-detail[aria-pressed=true]')).length, 2)
  const session = await page.createCDPSession()
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: sandbox })
  await page.click(file('研究笔记.md'), { button: 'right' })
  await menu('打包下载')
  await until(async () => (await readdir(sandbox)).includes('工作流资产.zip'), 'ZIP 下载')
  const zip = await JSZip.loadAsync(await readFile(path.join(sandbox, '工作流资产.zip')))
  assert.equal(Object.keys(zip.files).length, 2)
  assert.equal(await zip.file(/\.txt$/)[0].async('string'), '<b>保留原文</b>')
  await page.click(file('研究笔记.md'), { button: 'right' })
  await menu('打开 2 个文件')
  await page.waitForFunction(() => document.querySelectorAll('.file-tab [data-preview-id]').length === 2)
  await page.click(file('研究笔记.md'))
  await page.waitForSelector('.markdown-preview table')
  assert.equal(await page.$eval('.markdown-preview h1', el => el.textContent), '工作流调研摘要')
  assert.equal(await page.$('.markdown-preview script'), null)
  assert.equal((await page.$$('[data-preview-id]')).length, 2)
  assert.equal(await page.$eval('.canvas', el => getComputedStyle(el).opacity), '0')
  await shot('preview-markdown')
  await page.click('[aria-label="查看源码"]')
  assert.ok((await page.$eval('.text-preview', el => el.textContent)).startsWith('# 工作流'))
  await page.click(file('参考资料.txt'))
  await page.waitForSelector('.text-preview')
  assert.equal(await page.$eval('.text-preview', el => el.textContent), '<b>保留原文</b>')
  let confirmation = ''
  page.once('dialog', async dialog => { confirmation = dialog.message(); await dialog.dismiss() })
  await page.keyboard.press('Delete')
  assert.match(confirmation, /1 个文件移入资产回收站/)
  assert.equal((await page.$$('.asset-tree .doc-row')).length, files.length)
  await hotkey('Control', () => page.keyboard.press('z'))
  await page.click('.editor-tabs [data-workflow-id]')
  assert.equal(await count(), files.length + 1)
  assert.equal(await viewport(), before)
  assert.ok(await page.$('.file-tab.active .dirty-dot'))
  console.log('PASS 资产 Ctrl、Shift、全选、批量 ZIP 下载、多标签去重、Markdown / 源码 / TXT、草稿与视角隔离')
  for (const name of ['项目说明.docx', '项目演示.pptx']) {
    await page.click(file(name))
    await page.waitForFunction(() => {
      const view = document.querySelector('.office-preview > div')
      const containsText = root => [...root.querySelectorAll('*')].some(el =>
        (el.shadowRoot && containsText(el.shadowRoot)) ||
        (el.matches('p, span, text, div, tspan') && el.textContent.trim() === 'Kemo Preview' && el.getBoundingClientRect().width > 0))
      return view && containsText(view)
    })
    await shot(name.endsWith('pptx') ? 'preview-slides' : 'preview-word')
    console.log('PASS 本地 Office 正文渲染', name)
  }
  await page.click(file('演示.webm'))
  await page.waitForFunction(() => document.querySelector('.preview-media video')?.videoWidth > 0)
  await page.$eval('.preview-media video', async video => { video.muted = true; await video.play() })
  await page.waitForFunction(() => document.querySelector('.preview-media video').currentTime > 0)
  await page.click(file('封面.png'))
  await page.waitForFunction(() => document.querySelector('.preview-media img')?.naturalWidth > 0)
  await page.click(file('录音.wav'))
  await page.waitForFunction(() => document.querySelector('.preview-media audio')?.duration === 1)
  await page.click(file('报告.pdf'))
  await page.waitForSelector('.preview-pdf object[data^="blob:"]')
  await page.waitForFunction(() => document.querySelector('.preview-pdf object').getBoundingClientRect().height > 400)
  await page.click(file('不支持.bin'))
  await page.waitForSelector('.preview-unknown .preview-message')
  assert.ok(await page.$('.preview-download[download]'))
  await page.click(file('研究笔记.md'))
  await page.waitForSelector('.text-preview')
  await page.click('.file-tab.active .tab-close')
  assert.equal(await page.$('.file-tab [title^="研究笔记.md"]'), null)
  assert.deepEqual(errors, [])
  console.log('PASS 图片、音频、视频播放、PDF 嵌入、不支持格式回退、源码模式保留与关闭')

  const second = await c.api(route + '/runs', {})
  await c.state(second.run_id, 'succeeded')
  await page.click('[aria-label="刷新资产"]')
  const folder = id => '.run-folder[aria-label="运行 ' + id + '"]'
  await page.waitForSelector(folder(second.run_id))
  assert.equal(await page.$eval(folder(run_id), el => el.getAttribute('aria-expanded')), 'false')
  const latest = await c.api(route + '/artifacts')
  const notes = latest.events.filter(e => e.payload.file_name === '研究笔记.md')
  assert.equal(notes.length, 2)
  assert.equal(notes[0].payload.asset_id, notes[1].payload.asset_id)
  await page.click(file('研究笔记.md'))
  await page.keyboard.press('ArrowLeft')
  assert.ok(await page.$(folder(second.run_id) + ':focus'))
  await page.keyboard.press('ArrowRight')
  assert.ok(await page.$('.run-documents .doc-detail:focus'))
  await page.keyboard.press('Escape')
  await hotkey('Control', async () => {
    await page.click(file('研究笔记.md'))
    await page.click(file('参考资料.txt'))
  })
  const move = async selector => {
    page.once('dialog', dialog => dialog.accept())
    await page.click(selector, { button: 'right' })
    await menu('移入回收站')
  }
  await move(file('研究笔记.md'))
  await page.waitForSelector(file('研究笔记.md'), { hidden: true })
  const normal = await c.api(route + '/artifacts')
  assert.deepEqual(normal.events.filter(e => e.payload.file_name === '研究笔记.md').map(e => e.run_id), [run_id])
  assert.equal((await c.api(route + '/artifacts?trashed=true')).events.length, 2)
  await page.click('[aria-label="资产回收站"]')
  await page.waitForSelector(file('研究笔记.md'))
  assert.equal((await page.$$('.asset-tree .doc-row')).length, 2)
  await hotkey('Control', async () => {
    await page.click(file('研究笔记.md'))
    await page.click(file('参考资料.txt'))
  })
  await page.click(file('参考资料.txt'), { button: 'right' })
  await menu('恢复到原位置')
  await page.waitForSelector('.asset-tree .doc-row', { hidden: true })
  await page.click('[aria-label="返回资产文档"]')
  await page.waitForSelector(file('研究笔记.md'))
  await move(folder(second.run_id))
  await page.waitForSelector(folder(second.run_id), { hidden: true })
  assert.equal((await c.api(route + '/artifacts')).events.length, files.length)
  await page.click('[aria-label="资产回收站"]')
  await page.waitForSelector(folder(second.run_id))
  assert.equal((await page.$$('.asset-tree .doc-row')).length, files.length)
  await page.click(folder(second.run_id), { button: 'right' })
  await menu('恢复到原位置')
  await page.waitForSelector(folder(second.run_id), { hidden: true })
  assert.equal((await c.api(route + '/artifacts')).events.length, 2 * files.length)
  assert.deepEqual(errors, [])
  console.log('PASS 运行文件夹、键盘导航、同内容跨运行隔离、文件多选与整次运行回收和恢复')
} catch (error) {
  await shot('preview-failure')
  console.error(errors)
  throw error
} finally { await browser.close() }
