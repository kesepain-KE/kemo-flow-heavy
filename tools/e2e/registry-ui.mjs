import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer-core'

// 独立数据目录，不改变已有宿主、市场目录或用户扩展。
const root = path.resolve(import.meta.dirname, '../..')
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'kemo-registry-'))
const exe = path.join(root, 'target/debug', process.platform === 'win32' ? 'kemo.exe' : 'kemo')
const env = { ...process.env, KEMO_GATEWAY_ONLY: 'false', KEMO_EXTENSION_PATHS: '', KEMO_MARKET_CATALOG: path.join(data, 'catalog.json') }
const browserPath = [process.env.CHROME_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(p => p && fs.existsSync(p))
const component = 'demo.editor/shared'
const provider = {
  schema_version: 1, id: 'demo.editor', version: '1.1.0', display: { name: '共享编辑器' },
  contributions: [{ kind: 'ui_component', id: 'shared', entry: 'ui/editor.html', mounts: ['inspector'],
    bridge: 'kemo.contracts/ui-bridge/v1', capabilities: ['read_config', 'write_config'],
    props_schema: { type: 'object', required: ['label'], properties: { label: { type: 'string' } } } }],
}
const consumer = {
  schema_version: 1, id: 'demo.forms', version: '1.0.0', display: { name: '两份配置' },
  dependencies: [{ ref: component, version: '^1.0.0' }],
  contributions: ['left', 'right'].map(id => ({
    kind: 'module', id, display: { name: id }, module_type: 'prompt',
    contract: { ports: { inputs: [], outputs: [] } },
    ui: [{ mount: 'inspector', kind: 'component', component, props: { label: id } }],
  })),
}
const write = (file, obj) => fs.writeFileSync(path.join(data, file), JSON.stringify(obj))
const entries = [provider, consumer].map(pkg => {
  fs.mkdirSync(path.join(data, pkg.id, 'ui'), { recursive: true })
  write(pkg.id + '/kemo.manifest.json', pkg)
  return { id: pkg.id, package_id: pkg.id, version: pkg.version, path: pkg.id }
})
write('catalog.json', { schema_version: 1, entries })
fs.writeFileSync(path.join(data, 'demo.editor/ui/editor.html'), `<!doctype html><button>edit</button><script>
const protocol = 'kemo.contracts/ui-bridge/v1'
const send = (type, payload = {}) => parent.postMessage({protocol, type, ...payload}, '*')
onmessage = ({data}) => {
  if (data.type !== 'init') return
  const {props,config,ports} = data.context
  document.title = props.label + ':' + config.value + ':' + typeof ports
  document.querySelector('button').onclick = () => send('config_patch', {patch: {value: props.label + '-edited'}})
  send('ready')
}
</script>`)
const probe = net.createServer()
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
const port = probe.address().port
await new Promise(resolve => probe.close(resolve))
const base = 'http://127.0.0.1:' + port
const args = ['--repo-root', root, '--data-dir', data]
const cli = (...cmd) => JSON.parse(execFileSync(exe, [...cmd, ...args], { env, encoding: 'utf8', windowsHide: true }))
assert.equal(cli('market', 'install', 'demo.forms', '--dry-run').install.length, 2)
const host = spawn(exe, ['serve', ...args, '--port', String(port)], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] })
const api = async (route, body, status = 200, method = body ? 'POST' : 'GET') => {
  const res = await fetch(base + '/api/' + route, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const json = await res.json()
  assert.equal(res.status, status, route + ': ' + JSON.stringify(json.error))
  return json
}
let browser
try {
  for (let i = 0; i < 100 && host.exitCode === null; i++) {
    if (await fetch(base + '/api/health').catch(() => null)) break
    await delay(100)
  }
  const req = { entry_id: 'demo.forms' }
  const plan = await api('market/plan', req)
  assert.equal(plan.install.length, 2)
  await api('market/install', req, 409)
  await api('market/install', { ...req, confirmation: [] }, 409)
  const installed = await api('market/install', { ...req, confirmation: plan.install })
  assert.equal(installed.extensions.ui_components.find(c => c.ref === component).package, 'demo.editor')
  await api('market/uninstall', { package_id: 'demo.editor' }, 409)
  const manifest = 'extensions/demo.forms/kemo.manifest.json'
  for (const bad of [{ props: { label: 7 } }, { mount: 'dialog' }, { entry: 'ui/editor.html' }]) {
    const copy = structuredClone(consumer)
    Object.assign(copy.contributions[0].ui[0], bad)
    write(manifest, copy)
    await api('extensions/reload', {}, 422)
    assert.equal((await api('extensions')).extensions.modules.find(m => m.ref === 'demo.forms/left').ui[0].props.label, 'left')
  }
  write(manifest, consumer)
  await Promise.all(Array.from({ length: 5 }, () => api('extensions/reload', {})))
  console.log('PASS 安装预览、确认、反向依赖、无效挂载回滚与并发重载')
  const { workflow } = await api('workflows', { name: '共享组件隔离' })
  const route = 'workflows/' + workflow.id
  const nodes = ['left', 'right'].map((id, i) => ({ id, type: 'module', label: id, module: 'demo.forms/' + id, config: { value: id }, position: { x: 60 + i * 360, y: 140 } }))
  await api(route, { ...workflow, nodes, edges: [] }, 200, 'PUT')
  browser = await puppeteer.launch({ executablePath: browserPath, headless: true, defaultViewport: { width: 1600, height: 960 } })
  const page = await browser.newPage()
  await page.goto(base, { waitUntil: 'networkidle2' })
  for (const {id} of nodes) {
    await page.click('.react-flow__node[data-id="' + id + '"]')
    const frame = await (await page.waitForSelector('.ui-bridge-frame')).contentFrame()
    assert.ok(frame.url().includes('/api/packages/demo.editor/ui/editor.html'))
    await frame.waitForFunction(label => document.title === label + ':' + label + ':undefined', { timeout: 6000 }, id)
    if (id === 'left') await frame.click('button')
  }
  const saved = page.waitForResponse(r => r.url().endsWith(route) && r.request().method() === 'PUT')
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.textContent.includes('保存')).click())
  await saved
  const result = (await api(route)).workflow.nodes
  assert.equal(result.find(n => n.id === 'left').config.value, 'left-edited')
  assert.equal(result.find(n => n.id === 'right').config.value, 'right')
  await api('market/uninstall', { package_id: 'demo.forms' })
  const removed = await api('market/uninstall', { package_id: 'demo.editor' })
  assert.ok(fs.existsSync(removed.recovery_path))
  console.log('PASS 共享 iframe 资源、Props、端口权限、节点配置隔离和可恢复卸载')
} finally {
  await browser?.close()
  host.kill()
}
