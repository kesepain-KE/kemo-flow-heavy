import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { root, exe, startHost } from './support/host.mjs'
import { sandbox as data } from './support/base.mjs'
import puppeteer from 'puppeteer-core'
import { executablePath } from './support/browser.mjs'

// 独立数据目录，不改变已有宿主或用户扩展。
const config = path.join(data, 'registry.toml')
fs.writeFileSync(config, '[gateway]\nonly = false\n[runtime]\nextension_paths = []\n')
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
for (const pkg of [provider, consumer]) {
  fs.mkdirSync(path.join(data, pkg.id, 'ui'), { recursive: true })
  write(pkg.id + '/kemo.manifest.json', pkg)
}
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
const args = ['--config', config, '--repo-root', root, '--data-dir', data]
const cli = (...cmd) => JSON.parse(execFileSync(exe, [...cmd, ...args], { encoding: 'utf8', windowsHide: true }))
const folders = ['demo.forms', 'demo.editor'].map(id => path.join(data, id))
const preview = cli('package', 'install', ...folders, '--dry-run')
assert.equal(preview.install.length, 2)
assert.equal(fs.existsSync(path.join(data, 'extensions/demo.forms')), false)
assert.equal(cli('package', 'install', ...folders, '--confirm').installed, true)
assert.equal(cli('package', 'uninstall', 'demo.forms').uninstalled, true)
assert.equal(cli('package', 'uninstall', 'demo.editor').uninstalled, true)
const { base, stop } = await startHost(data, { config })
const api = async (route, body, status = 200, method = body ? 'POST' : 'GET') => {
  const res = await fetch(base + '/api/' + route, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
  const json = await res.json()
  assert.equal(res.status, status, route + ': ' + JSON.stringify(json.error))
  return json
}
let browser
try {
  const file = (dir, name) => ({ path: name, base64: fs.readFileSync(path.join(dir, name)).toString('base64') })
  const packages = folders.map(dir => ({ files: [file(dir, 'kemo.manifest.json')] }))
  packages[1].files.push(file(folders[1], 'ui/editor.html'))
  const missing = await api('packages/plan', { packages: [packages[0]] }, 422)
  assert.match(missing.error.message, /demo.editor/)
  assert.ok(!fs.readdirSync(data).some(name => name.startsWith('.install-')))
  const req = { packages }
  const plan = await api('packages/plan', req)
  assert.equal(plan.install.length, 2)
  assert.deepEqual(plan.install, preview.install)
  await api('packages/install', req, 409)
  await api('packages/install', { ...req, confirmation: [] }, 409)
  const installed = await api('packages/install', { ...req, confirmation: plan.install })
  assert.equal(installed.extensions.ui_components.find(c => c.ref === component).package, 'demo.editor')
  await api('packages/uninstall', { package_id: 'demo.editor' }, 409)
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
  browser = await puppeteer.launch({ executablePath, headless: true, defaultViewport: { width: 1600, height: 960 } })
  const page = await browser.newPage()
  await page.goto(base, { waitUntil: 'networkidle2' })
  for (const {id} of nodes) {
    await page.click('.react-flow__node[data-id="' + id + '"]')
    if (await page.$('.custom-fields:not([open])')) await page.click('.custom-fields > summary')
    const frame = await (await page.waitForSelector('.ui-bridge-frame')).contentFrame()
    await frame.waitForFunction(label => document.title === label + ':' + label + ':undefined', { timeout: 6000 }, id)
    // iframe 刚挂载时可能仍为 about:blank，等组件握手后再核对最终资源地址。
    assert.equal(new URL(frame.url()).pathname, '/api/packages/demo.editor/ui/editor.html')
    if (id === 'left') await frame.click('button')
  }
  const saved = page.waitForResponse(r => r.url().endsWith(route) && r.request().method() === 'PUT')
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => b.textContent.includes('保存')).click())
  await saved
  const result = (await api(route)).workflow.nodes
  assert.equal(result.find(n => n.id === 'left').config.value, 'left-edited')
  assert.equal(result.find(n => n.id === 'right').config.value, 'right')
  await api('packages/uninstall', { package_id: 'demo.forms' })
  const removed = await api('packages/uninstall', { package_id: 'demo.editor' })
  assert.ok(fs.existsSync(removed.recovery_path))
  console.log('PASS 共享 iframe 资源、Props、端口权限、节点配置隔离和可恢复卸载')
} finally {
  await browser?.close()
  await stop()
}
