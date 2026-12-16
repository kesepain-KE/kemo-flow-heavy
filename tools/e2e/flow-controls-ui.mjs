import assert from 'node:assert/strict'
import path from 'node:path'
import puppeteer from 'puppeteer-core'
import { base } from './support/base.mjs'
import { executablePath } from './support/browser.mjs'
import { client, node, edge } from './support/workflow.mjs'

const c = client(base)
const tool = (id, module, label, x, y, config = {}) =>
  ({ ...node(id, 'text-tools/' + module, config), position: { x, y }, label })
await c.save('分析文档', [tool('a', 'constant', '输入', 0, 0, { value: '示例' })], [])
const { route } = await c.save('每周调研 · 整理报告', [
  tool('clock', 'timer', '时间触发', 0, 0, { enabled: false, mode: 'daily', time: '09:00' }),
  tool('seed', 'constant', '整理调研记录', 0, 186, { value: '表格与文本' }),
  tool('count', 'loop_counter', '循环分流', 340, 70, { start: 3, end: 5 }),
  tool('out', 'report', '文本报告', 690, 70, { file_name: '调研结果' }),
], [edge('seed', 'text', 'count', 'text_in'), edge('count', 'text', 'out', 'text_in'),
  { ...edge('clock', 'release', 'seed', 'control'), kind: 'control' }])
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1540, height: 940 } })
const page = await browser.newPage()
page.setDefaultTimeout(9000)
const errors = []
page.on('pageerror', e => errors.push(e.message))
const box = async selector => (await page.waitForSelector(selector, { visible: true })).boundingBox()
const n = id => '.react-flow__node[data-id="' + id + '"]'
const drag = async (x, y, endX, endY) => {
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(endX, endY, { steps: 14 })
  await page.mouse.up()
}
const connect = async (source, target) => {
  const a = await box(source), b = await box(target)
  await drag(a.x + a.width / 2, a.y + a.height / 2, b.x + b.width / 2, b.y + b.height / 2)
}
const save = async () => {
  const result = page.waitForResponse(r => r.url().endsWith(route) && r.request().method() === 'PUT')
  await page.click('.header-actions button[title^="保存"]')
  return (await (await result).json()).workflow
}
const shot = name => page.screenshot({ path: path.join(process.env.UI_TEMP, name + '.png') })
const gap = selector => page.$$eval(selector, els => els[1].getBoundingClientRect().top - els[0].getBoundingClientRect().bottom)
// 在屏幕坐标下采样真实 SVG，涵盖画布缩放、移动分区和重载后的端口测量。
async function checkControlLines() {
  const routes = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.react-flow__node')].map(node => node.getBoundingClientRect())
    return [...document.querySelectorAll('.edge-label-control')].map(label => {
      const edge = document.querySelector('.react-flow__edge[data-id="' + label.dataset.edgeId + '"]')
      const path = edge.querySelector('.react-flow__edge-path')
      const length = path.getTotalLength()
      const point = at => path.getPointAtLength(at).matrixTransform(path.getScreenCTM())
      const start = point(0), next = point(3), end = point(length), prev = point(length - 3)
      const target = label.textContent === 'B' ? 'out' : 'seed'
      const handle = document.querySelector('.react-flow__node[data-id="' + target + '"] [data-handleid="control"]').getBoundingClientRect()
      const samples = Array.from({ length: Math.ceil(length / 2) }, (_, i) => point(i * 2))
      const rail = Math.max(...samples.map(p => p.y))
      return {
        name: label.textContent, rail, labelGap: rail - label.getBoundingClientRect().bottom,
        exitsRight: next.x > start.x && Math.abs(next.y - start.y) < 0.1,
        entersBottom: prev.y > end.y && Math.abs(prev.x - end.x) < 0.1 &&
          Math.abs(end.x - (handle.left + handle.right) / 2) < 1 && end.y > handle.bottom && end.y < handle.bottom + 10,
        crossesCard: samples.some(p => cards.some(c => p.x > c.left + 1 && p.x < c.right - 1 && p.y > c.top + 1 && p.y < c.bottom - 1)),
      }
    })
  })
  assert.equal(routes.length, 3)
  for (const line of routes) {
    assert.ok(line.exitsRight && line.entersBottom && !line.crossesCard, JSON.stringify(line))
  }
  const loop = routes.find(line => line.name.includes('回环'))
  assert.ok(loop.labelGap > 3, JSON.stringify(loop))
  assert.ok(loop.rail > Math.max(...routes.filter(line => line !== loop).map(line => line.rail)) + 20)
}
try {
  await page.goto(base, { waitUntil: 'networkidle2' })
  await page.waitForSelector(n('count'))
  assert.ok(await gap('.file-entry') >= 4)
  await connect('[data-handleid="route:A"]', n('seed') + ' [data-handleid="control"]')
  await page.waitForSelector('.edge-label-loop')
  await connect('[data-handleid="route:B"]', n('out') + ' [data-handleid="control"]')
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__edge').length === 5)
  await checkControlLines()
  const a = await box(n('clock')), b = await box(n('seed'))
  await drag(a.x - 10, a.y - 12, b.x + b.width + 8, b.y + b.height + 12)
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node.selected').length === 2)
  await page.click('.react-flow__nodesselection-rect', { button: 'right' })
  await page.waitForSelector('.node-menu')
  await page.$$eval('.node-menu button', buttons => buttons.find(b => b.textContent.includes('创建分区')).click())
  await page.type('#section-name', '输入准备')
  await page.keyboard.press('Enter')
  const grip = await box('.section-grip')
  await drag(grip.x + 18, grip.y + 10, grip.x + 48, grip.y + 30)
  assert.ok((await box(n('clock'))).x > a.x + 20)
  assert.ok((await box(n('seed'))).x > b.x + 20)
  await checkControlLines()
  const doc = await save()
  assert.equal(doc.metadata.studio_groups[0].name, '输入准备')
  assert.deepEqual(doc.metadata.studio_groups[0].nodes.sort(), ['clock', 'seed'])
  assert.equal(doc.edges.find(e => e.label === 'A').loop.max_iterations, 20)
  assert.equal(doc.edges.find(e => e.label === 'B').source_port, 'route')
  await page.reload({ waitUntil: 'networkidle2' })
  await page.waitForSelector('.section-grip')
  await page.click('.activity [aria-label="模块库"]')
  assert.ok(await gap('.module-branch .module-item') >= 5)
  await page.click('.pkg-title[title="flow-control"]')
  assert.equal(await page.$('.module-item[title*="/timer"]'), null)
  await page.type('#module-search', '时间触发')
  await page.waitForSelector('.module-item[title*="/timer"]')
  await page.focus('#module-search')
  await page.keyboard.press('Escape')
  await page.click('.pkg-title[title="flow-control"]')
  assert.equal(await page.$$eval('.module-item', rows => rows.length), 18)
  await page.click(n('clock') + ' .node-title')
  await page.waitForSelector('#cfg-time')
  await page.select('#cfg-mode', 'interval')
  await page.waitForSelector('#cfg-minutes')
  await page.select('#cfg-mode', 'once')
  await page.waitForSelector('#cfg-at')
  await page.select('#cfg-mode', 'daily')
  await page.select('#cfg-enabled', 'true')
  await save()
  await page.waitForFunction(() => document.querySelector('.timer-status')?.textContent.includes('下次'))
  await page.waitForFunction(() => !document.querySelector('.toast'))
  await checkControlLines()
  const panes = await Promise.all(['clock', 'out'].map(id => box(n(id))))
  const loopBox = await box('.edge-label-loop')
  const x = Math.floor(panes[0].x - 34), y = Math.floor(panes[0].y - 58)
  await page.screenshot({ path: path.join(process.env.UI_TEMP, 'flow-lines.png'), clip: {
    x, y, width: Math.ceil(panes[1].x + panes[1].width + 34 - x), height: Math.ceil(loopBox.y + loopBox.height + 28 - y),
  } })
  await shot('flow-sections')
  await page.select('#cfg-enabled', 'false')
  await save()
  assert.equal((await c.api(route + '/timer')).timer, null)
  await page.click('.section-head button[title^="解散"]')
  await page.waitForSelector('.flow-section', { hidden: true })
  await page.click('[aria-label="撤销"]')
  await page.waitForSelector('.flow-section')
  for (let i = 0; i < 2; i++) {
    const { run_id } = await c.api(route + '/runs', {})
    await c.state(run_id, 'succeeded')
  }
  await page.click('.activity [aria-label="资产文档"]')
  await page.click(n('out') + ' .node-title')
  await page.waitForFunction(() => document.querySelectorAll('.inspector .doc-row').length === 2)
  await page.waitForFunction(() => document.querySelectorAll('.asset-tree .run-folder').length === 2)
  assert.equal((await page.$$('.asset-tree .doc-row')).length, 1)
  await page.click('.asset-tree .run-folder[aria-expanded=false]')
  assert.ok(await gap('.asset-tree .doc-row') >= 5)
  assert.ok(await gap('.inspector .doc-row') >= 5)
  const reports = await page.$$eval('.inspector .artifact-name', files => files.map(f => f.title))
  assert.ok(reports.every(name => name.startsWith('调研结果 (')) && new Set(reports).size === 2)
  await page.waitForFunction(() => !document.querySelector('.toast'))
  await page.evaluate(async () => Promise.all(document.getAnimations().filter(a => Number.isFinite(a.effect?.getTiming().iterations)).map(a => a.finished.catch(() => {}))))
  await shot('flow-outputs')
  assert.deepEqual(errors, [])
  console.log('PASS 真实拖线、分区移动和持久化、解散与撤销、模块折叠搜索、卡片间距、日程开关、报告命名')
} catch (error) {
  await shot('flow-controls-failure')
  throw error
} finally { await browser.close() }
