// 本地组件包 UI 冒烟：Studio 从模块库打开本地注册包面板 → 安装 hello-kemo → 扩展快照出现 user 包 → 卸载。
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

const PACKAGE_ID = 'kemo.demo.hello-kemo'

async function extensionSnapshot() {
  const response = await fetch(`${BASE}/api/extensions`)
  return (await response.json()).extensions
}

const baseline = await extensionSnapshot()
check('初始快照无 hello-kemo 包', !baseline.packages.some((pkg) => pkg.id === PACKAGE_ID))

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  defaultViewport: { width: 1680, height: 1000 },
})
const page = await browser.newPage()
page.on('pageerror', (error) => console.log('PAGE ERROR:', error.message))
let failed = false

try {
  await page.goto(BASE, { waitUntil: 'networkidle2', timeout: 30000 })
  await page.waitForSelector('.react-flow', { timeout: 20000 })
  check('Studio 首页加载', true)

  await page.click('.activity [aria-label="模块库"]')
  await page.click('.palette button[aria-label="导入注册包"]')
  await page.waitForSelector('.package-panel', { timeout: 10000 })
  check('从模块库打开注册包导入面板', true)

  const picker = await page.waitForSelector('.package-panel input[type="file"]')
  await picker.uploadFile(path.resolve('tools/e2e/fixtures/hello-kemo'))
  await page.waitForFunction(() => document.querySelector('.package-card')?.textContent.includes('hello-kemo'), { timeout: 5000 })
  await page.click('.package-panel .btn.accent')
  const row = '[data-package-id="' + PACKAGE_ID + '"]'
  await page.waitForSelector(row, { timeout: 10000 })
  const title = await page.$eval(row, el => el.textContent)
  check('预览真实清单名称与权限', title.includes('Hello KEMO') && title.includes('process.spawn'), title)
  check('确认前无安装', !(await extensionSnapshot()).packages.some(pkg => pkg.id === PACKAGE_ID))
  await page.screenshot({ path: path.join(outDir, '08-packages-preview.png') })
  await page.click('.package-panel .btn.accent')
  await page.waitForSelector(row + '.installed', { timeout: 10000 })
  check('UI 确认后条目变为已安装', true)

  const afterInstall = await extensionSnapshot()
  const installedPackage = afterInstall.packages.find((pkg) => pkg.id === PACKAGE_ID)
  check('扩展快照出现 user 包', Boolean(installedPackage) && installedPackage.source === 'user', installedPackage?.root ?? '')
  check(
    '安装包模块可用（greet）',
    afterInstall.modules.some((module) => module.ref === `${PACKAGE_ID}/greet`),
    `${afterInstall.modules.length} modules`,
  )

  await page.screenshot({ path: path.join(outDir, '08-packages-ui.png') })

  page.once('dialog', dialog => dialog.accept())
  await page.click(row + ' button.btn.danger')
  await page.waitForSelector(row, { hidden: true, timeout: 10000 })
  check('卸载后列表移除该包', true)

  const afterUninstall = await extensionSnapshot()
  check('卸载后扩展快照移除了包', !afterUninstall.packages.some((pkg) => pkg.id === PACKAGE_ID))

  await page.click('.package-panel header button')
  await page.waitForFunction(() => document.querySelector('.package-panel') === null, { timeout: 5000 })
  check('关闭导入面板', true)
} catch (error) {
  failed = true
  console.log(`FAIL: ${error instanceof Error ? error.message : error}`)
  try {
    await page.screenshot({ path: path.join(outDir, '08-packages-ui-fail.png') })
  } catch {
    // 截图失败忽略
  }
} finally {
  await browser.close()
}

await wait(100)
if (failed) {
  process.exit(1)
}
console.log(`PASS packages-ui（${passed} 项）`)
