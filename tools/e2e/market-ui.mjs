// 扩展市场 UI 冒烟：Studio 打开"市场"面板 → 安装 hello-kemo → 扩展快照出现 user 包 → 卸载。
import fs from 'node:fs'
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const BASE = 'http://127.0.0.1:8790'
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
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

async function marketState() {
  const response = await fetch(`${BASE}/api/market`)
  const listing = await response.json()
  return listing.entries.find((entry) => entry.id === 'hello-kemo')
}

async function extensionSnapshot() {
  const response = await fetch(`${BASE}/api/extensions`)
  return (await response.json()).extensions
}

async function uninstallIfNeeded() {
  const entry = await marketState()
  if (entry?.installed) {
    await fetch(`${BASE}/api/market/uninstall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ package_id: PACKAGE_ID }),
    })
  }
}

await uninstallIfNeeded()
const baseline = await extensionSnapshot()
check('初始快照无 hello-kemo 包', !baseline.packages.some((pkg) => pkg.id === PACKAGE_ID))

const browser = await puppeteer.launch({
  executablePath: EDGE,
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

  await page.click('button[aria-label="扩展市场"]')
  await page.waitForSelector('.market-panel', { timeout: 10000 })
  check('打开扩展市场面板', true)

  const entryInfo = await page
    .waitForSelector('[data-entry-id="hello-kemo"]', { timeout: 10000 })
    .then(() =>
      page.$eval('[data-entry-id="hello-kemo"]', (element) => ({
        title: element.querySelector('.market-entry-title strong')?.textContent ?? '',
        installed: element.classList.contains('installed'),
        hasInstall: !!element.querySelector('button.btn.accent'),
      })),
    )
  check('市场列出 hello-kemo', entryInfo.title.includes('Hello KEMO'), entryInfo.title)
  check('初始为未安装状态', !entryInfo.installed && entryInfo.hasInstall)

  await page.click('[data-entry-id="hello-kemo"] button.btn.accent')
  await page.waitForFunction(
    () => document.querySelector('[data-entry-id="hello-kemo"]')?.classList.contains('installed') === true,
    { timeout: 15000 },
  )
  check('UI 安装后条目变为已安装', true)

  const afterInstall = await extensionSnapshot()
  const installedPackage = afterInstall.packages.find((pkg) => pkg.id === PACKAGE_ID)
  check('扩展快照出现 user 包', Boolean(installedPackage) && installedPackage.source === 'user', installedPackage?.root ?? '')
  check(
    '安装包模块可用（greet）',
    afterInstall.modules.some((module) => module.ref === `${PACKAGE_ID}/greet`),
    `${afterInstall.modules.length} modules`,
  )

  await page.screenshot({ path: path.join(outDir, '08-market-ui.png') })

  await page.click('[data-entry-id="hello-kemo"] button.btn.danger')
  await page.waitForFunction(
    () => document.querySelector('[data-entry-id="hello-kemo"]')?.classList.contains('installed') === false,
    { timeout: 15000 },
  )
  check('UI 卸载后条目回到未安装', true)

  const afterUninstall = await extensionSnapshot()
  check('卸载后扩展快照移除了包', !afterUninstall.packages.some((pkg) => pkg.id === PACKAGE_ID))

  await page.click('.market-head button:last-child')
  await page.waitForFunction(() => document.querySelector('.market-panel') === null, { timeout: 5000 })
  check('关闭市场面板', true)
} catch (error) {
  failed = true
  console.log(`FAIL: ${error instanceof Error ? error.message : error}`)
  try {
    await page.screenshot({ path: path.join(outDir, '08-market-ui-fail.png') })
  } catch {
    // 截图失败忽略
  }
} finally {
  await uninstallIfNeeded().catch(() => {})
  await browser.close()
}

await wait(100)
if (failed) {
  process.exit(1)
}
console.log(`PASS market-ui（${passed} 项）`)
