import assert from 'node:assert/strict'
import path from 'node:path'
import puppeteer from 'puppeteer-core'
import { executablePath } from './support/browser.mjs'
import { base } from './support/base.mjs'

const api = async (route, body) => {
  const r = await fetch(base + '/api/' + route, { method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const value = await r.json()
  assert.ok(r.ok, JSON.stringify(value.error))
  return value
}
const manifest = {
  schema_version: 1, id: 'demo.notes', version: '1.0.0', display: { name: '笔记工具' },
  contributions: ['草稿', '提纲'].map((name, index) => ({
    kind: 'module', id: index ? 'outline' : 'draft', display: { name }, module_type: 'prompt',
    contract: { ports: { inputs: [], outputs: [] } },
  })),
}
const packages = [{ files: [{ path: 'kemo.manifest.json', base64: Buffer.from(JSON.stringify(manifest)).toString('base64') }] }]
const { install } = await api('packages/plan', { packages })
await api('packages/install', { packages, confirmation: install })
await api('workflows', { name: '笔记整理' })
const browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1366, height: 768 } })
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const palette = async () => {
    await page.click('.activity [aria-label="模块库"]')
    await page.waitForSelector('.module-item', { visible: true })
  }
  const right = async selector => {
    await page.click(selector, { button: 'right' })
    await page.waitForSelector('[aria-label="模块操作"]')
  }
  const item = async (name, nested = false) => {
    const element = await page.evaluateHandle((name, nested) =>
      [...document.querySelectorAll((nested ? '.sub-menu' : '.tree-menu') + ' > button')]
        .find(el => el.textContent.trim().startsWith(name)), name, nested)
    assert.ok(element.asElement(), name)
    await element.asElement().click()
  }
  const category = name => '.pkg-group:has(.pkg-title[title="' + name + '"])'
  const row = id => '.module-item[title*="/' + id + ' ·"]'
  const confirm = accept => new Promise(resolve => page.once('dialog', async dialog => {
    const message = dialog.message()
    if (accept) await dialog.accept()
    else await dialog.dismiss()
    resolve(message)
  }))
  const newCategory = async name => {
    await page.waitForSelector('.category-edit input')
    await page.type('.category-edit input', name)
    await page.keyboard.press('Enter')
    await page.waitForSelector(category(name))
  }
  await page.goto(base, { waitUntil: 'networkidle2' })
  await palette()
  await right(row('timer'))
  assert.doesNotMatch(await page.$eval('.tree-menu', el => el.textContent), /卸载|从模块库移除/)
  await item('复制到')
  await item('新建分类', true)
  await newCategory('常用')
  await page.click('[aria-label="新建分类"]')
  await newCategory('定时任务')
  assert.equal((await page.$$(row('timer'))).length, 2)
  await page.keyboard.down('Control')
  for (const el of await page.$$(row('timer'))) await el.click()
  await page.keyboard.up('Control')
  assert.equal((await page.$$('.module-item[aria-pressed=true]')).length, 2)
  await right(row('timer'))
  await item('添加到画布')
  await page.waitForSelector('.react-flow__node')
  assert.equal((await page.$$('.react-flow__node')).length, 1)
  await right(category('常用') + ' .pkg-title')
  await item('重命名分类')
  await page.click('.category-edit input', { clickCount: 3 })
  await page.keyboard.press('Backspace')
  await newCategory('常用工具')
  const source = '.pkg-group[data-custom=false] '
  await right(source + row('timer'))
  await item('移动到')
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.animationName === 'menu-in').map(a => a.finished)))
  if (process.env.UI_TEMP) await page.screenshot({ path: path.join(process.env.UI_TEMP, 'library-move.png') })
  await item('定时任务', true)
  assert.equal(await page.$(source + row('timer')), null)
  assert.equal((await page.$$(row('timer'))).length, 2)
  await page.click('.header [title^="保存"]')
  await page.waitForSelector('.dirty-dot', { hidden: true })
  await page.click('.follow-output')
  await page.reload({ waitUntil: 'networkidle2' })
  await palette()
  await page.waitForSelector('.follow-output[aria-checked=false]')
  await page.waitForSelector(category('定时任务') + ' ' + row('timer'))
  await right(category('定时任务') + ' ' + row('timer'))
  await item('从此分类移除')
  assert.equal((await page.$$(row('timer'))).length, 1)
  await right(category('常用工具') + ' .pkg-title')
  const del = confirm(true)
  await item('删除分类')
  assert.match(await del, /不会删除模块/)
  await page.waitForSelector(source + row('timer'))
  console.log('PASS 官方保护、跨分类复制与移动、引用去重、分类重命名、持久化、移除后归位')

  await right(row('draft'))
  const remove = confirm(true)
  await item('从模块库移除')
  assert.match(await remove, /草稿/)
  await page.waitForSelector(row('draft'), { hidden: true })
  assert.ok(await page.$(row('outline')))
  await right('.palette .panel-title')
  await item('恢复已移除模块')
  await item('草稿', true)
  await page.waitForSelector(row('draft'))
  for (const accept of [false, true]) {
    await right(row('draft'))
    const msg = confirm(accept)
    await item('卸载整个组件包')
    const text = await msg
    assert.ok(text.includes('草稿') && text.includes('提纲'))
    if (!accept) assert.ok(await page.$(row('outline')))
  }
  await page.waitForSelector(row('outline'), { hidden: true })
  assert.equal(await page.$(row('draft')), null)
  assert.equal((await api('extensions')).extensions.packages.some(pkg => pkg.id === manifest.id), false)
  for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
    await page.setViewport({ width, height })
    assert.deepEqual(await page.evaluate(() => ['.app', '.header', '.console-head', '.palette .panel-head', '.palette-scroll']
      .filter(s => { const el = document.querySelector(s); return el.scrollWidth > el.clientWidth + 1 })), [])
  }
  assert.deepEqual(errors, [])
  console.log('PASS 单模块移除与恢复、同包影响清单、取消及真实整包卸载、三种桌面宽度')
} finally { await browser.close() }
