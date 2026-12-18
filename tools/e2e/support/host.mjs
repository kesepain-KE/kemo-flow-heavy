import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

export const root = path.resolve(import.meta.dirname, '../../..')
export const target = path.resolve(root, process.env.CARGO_TARGET_DIR || 'target/test-host')
export const exe = path.join(target, 'debug', process.platform === 'win32' ? 'kemo.exe' : 'kemo')

// 只传工具链、系统目录和浏览器所需环境，不转发开发配置、密钥或 Node 预加载脚本。
export function testEnv() {
  const names = new Set(('PATH PATHEXT SYSTEMROOT WINDIR SYSTEMDRIVE COMSPEC PROGRAMDATA PROGRAMFILES ' +
    'PROGRAMFILES(X86) COMMONPROGRAMFILES USERPROFILE USERNAME HOMEDRIVE HOMEPATH HOME APPDATA LOCALAPPDATA ' +
    'TMP TEMP TMPDIR LANG LC_ALL TZ CHROME_PATH PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS').split(' '))
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => names.has(key.toUpperCase()))),
    CARGO_TARGET_DIR: target }
}

export async function stopTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  if (process.platform === 'win32') {
    const killed = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 })
    if (killed.status !== 0) child.kill()
  } else {
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (err) { if (err.code !== 'ESRCH') throw err }
  }
  await exited
}

export async function startHost(data, { config, gateway, auth, runtime = '', restartPort = 0, executable = exe } = {}) {
  fs.mkdirSync(data, { recursive: true })
  const env = testEnv()
  if (!config) {
    config = path.join(data, 'test.toml')
    const gatewayConfig = gateway
      ? 'only = true\nbase_url = ' + JSON.stringify(gateway.origin) + '\npackage_sha256 = "' + gateway.digest + '"'
      : 'only = false'
    fs.writeFileSync(config, '[gateway]\n' + gatewayConfig + '\n[runtime]\nextension_paths = []\n' + runtime)
    if (gateway) env.KEMO_GATEWAY_API_KEY = gateway.key
  }
  if (auth?.token) env.KEMO_WEB_ACCESS_TOKEN = auth.token
  if (auth?.password) env.KEMO_WEB_PASSWORD = auth.password
  if (restartPort === 8790 || restartPort === 8791) throw new Error('拒绝使用工作台端口')
  const probe = net.createServer().listen(restartPort, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise(resolve => probe.close(resolve))
  if (port === 8790 || port === 8791) throw new Error('拒绝使用工作台端口')
  const base = 'http://127.0.0.1:' + port
  const child = spawn(executable, ['serve', '--config', config, '--repo-root', root, '--host', '127.0.0.1',
    '--data-dir', data, '--port', String(port)], {
    cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'],
  })
  let log = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { log = (log + chunk).slice(-4000) })
  const stop = () => stopTree(child)
  try {
    await once(child, 'spawn')
    // CLI 在 bind 成功后才向 stderr 输出地址。仅探测 health 会误认抢占端口的其他进程。
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
      if (log.includes(base + ' — gateway.only = ' + Boolean(gateway))) {
        const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000) }).then(r => r.json())
        if (health.ok && health.product === 'KEMO-FLOW-HEAVY') return { base, stop, child }
      }
      await delay(50)
    }
    throw new Error('隔离宿主启动失败：' + log)
  } catch (err) {
    await stop()
    throw err
  }
}
