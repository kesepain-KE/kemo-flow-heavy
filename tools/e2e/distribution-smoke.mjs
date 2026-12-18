// 只对解压出的发行包 / NSIS 隔离安装执行。子进程看不到开发机的 Node、密钥和源码目录。
import assert from 'node:assert/strict'
import { spawn, execFileSync, execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { once } from 'node:events'
import os from 'node:os'
import { promisify } from 'node:util'
import { client, node, until } from './support/workflow.mjs'
import { mock, gatewayBase, GATEWAY_KEY } from './support/gateway.mjs'
import { stopTree } from './support/host.mjs'

const { version } = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../version.json')))
const [mode, source] = process.argv.slice(2)
const win = process.platform === 'win32'
const suffix = win ? '.exe' : ''
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kemo clean-'))
const root = mode === 'installed' ? path.resolve(source) : path.join(sandbox, 'Kemo Flow')
const server = mode === 'server'
const privateRoot = path.join(sandbox, 'KEMO-FLOW-HEAVY-App')
const config = path.join(privateRoot, 'config/kemo.toml')
const data = path.join(sandbox, 'UserData')
const env = { HOME: sandbox, TEMP: sandbox, TMP: sandbox, USERPROFILE: sandbox, LOCALAPPDATA: sandbox,
  APPDATA: sandbox, PATH: win ? path.join(process.env.SystemRoot, 'System32') : '/nonexistent' }
for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'WINDIR', 'PROGRAMDATA']) {
  if (process.env[k]) env[k] = process.env[k]
}
async function freePort() {
  const socket = net.createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  if ([8790, 8791, 17890].includes(port)) return freePort()
  return port
}
const port = await freePort()
const base = 'http://127.0.0.1:' + port
const c = client(base)
let child
let log = ''
const launch = (file, args, extra) => {
  const viaCmd = file.endsWith('.cmd')
  child = spawn(viaCmd ? env.ComSpec : path.join(root, file), viaCmd ? ['/d', '/c', file, ...args] : args, {
    cwd: viaCmd ? root : sandbox, windowsHide: true, detached: !win, env: { ...env, ...extra },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr.on('data', chunk => { log = (log + chunk.toString()).slice(-1800) })
  return once(child, 'spawn')
}
const wait = (read, message) => until(async () => {
  if (child.exitCode !== null) throw Error('程序提前退出：' + child.exitCode + ' ' + log)
  return read()
}, message, 35000)

async function ready() {
  await wait(async () => {
    try { return (await c.api('health')).ok } catch { return false }
  }, '宿主启动')
  const ext = (await c.api('extensions')).extensions
  assert.equal((await c.api('health')).framework, version)
  assert.equal((await c.api('contracts/versions')).framework, version)
  assert.equal(ext.framework_version, version)
  assert.equal(ext.gateway_policy.mode, 'enforced')
  assert.deepEqual(ext.errors, [])
  const html = await (await fetch(base)).text()
  const asset = html.match(/src="\/(assets\/index-[^"]+\.js)"/)?.[1]
  assert.ok(asset)
  const js = await fetch(base + '/' + asset)
  assert.deepEqual(Buffer.from(await js.arrayBuffer()), fs.readFileSync(path.join(root, 'apps/studio/dist', asset)))
  assert.ok(JSON.stringify(await c.api('models')).includes('kemo-gateway-demo'))
  const { route } = await c.save('纯净环境执行', [node('seed', 'text-tools/constant', { value: 'offline' })], [])
  const { run_id } = await c.api(route + '/runs', {})
  await c.state(run_id, 'succeeded')
  assert.ok(fs.existsSync(path.join(data, 'kemo.db')))
  assert.ok(!log.includes(GATEWAY_KEY))
}

try {
  assert.ok(['installed', 'portable', 'server'].includes(mode))
  if (mode !== 'installed') {
    fs.mkdirSync(root)
    execFileSync('tar', ['-xf', path.resolve(source), '-C', root])
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'version.json'))).version, version)
  for (const rel of ['data-kemo', 'tools/agent-runtimes/node_modules', '.env', '.git']) assert.ok(!fs.existsSync(path.join(root, rel)))
  for (const rel of ['runtime/node' + suffix, 'runtime/Node-LICENSE.txt', 'tools/agent-runtimes/package-lock.json',
    'apps/studio/dist/index.html', 'extensions/builtin/kemo-gateway/kemo.manifest.json']) assert.ok(fs.statSync(path.join(root, rel)).isFile())
  if (server) {
    assert.ok(fs.existsSync(path.join(root, win ? 'serve.cmd' : 'serve.sh')))
    await launch(win ? 'serve.cmd' : 'serve.sh', ['--data-dir', data, '--port', String(port)],
      { KEMO_GATEWAY_API_KEY: GATEWAY_KEY, KEMO_GATEWAY_BASE_URL: gatewayBase })
    await ready()
  } else {
    assert.ok(!fs.existsSync(config) && !fs.existsSync(path.join(root, 'config/kemo.toml')))
    const args = { KEMO_PORT: String(port), WEBVIEW2_USER_DATA_FOLDER: path.join(sandbox, 'webview') }
    await launch('kemo-desktop.exe', [], { ...args, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--force-renderer-accessibility=complete' })
    await promisify(execFile)('pwsh', ['-NoProfile', '-File', path.join(import.meta.dirname, 'desktop-setup-ui.ps1'),
      '-ProcessId', String(child.pid), '-Gateway', gatewayBase, '-DataDir', data, '-Config', config],
    { windowsHide: true, timeout: 85000 })
    await ready()
    const toml = fs.readFileSync(config, 'utf8')
    assert.match(toml, /only = true/)
    assert.ok(!toml.includes(GATEWAY_KEY))
    const keyfile = toml.match(/api_key_env = "(KEMO_DESKTOP_KEY_\w+)"/)?.[1]
    assert.ok(keyfile && !fs.readFileSync(path.join(path.dirname(config), keyfile)).includes(GATEWAY_KEY))
    await stopTree(child)
    await launch('kemo-desktop.exe', [], args)
    await ready()
    assert.equal(fs.readFileSync(config, 'utf8'), toml)
    assert.ok(!fs.existsSync(path.join(root, 'data')))
  }
  console.log('PASS', mode, '独占模式、模拟网关、前端资源、私有 Node 与工作流', server ? '' : '首次引导、密文凭据与二次启动')
} finally {
  if (child) await stopTree(child)
  mock.close()
}
