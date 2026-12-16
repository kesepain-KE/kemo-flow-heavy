// 每个套件使用全新的数据库、工作区和进程。真实网关只能由 live 入口显式启用。
import { spawn, execFileSync, execSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { plan } from './support/plan.mjs'
import { root, target, exe, testEnv, startHost, stopTree } from './support/host.mjs'

const here = import.meta.dirname
const args = process.argv.slice(2)
if (args[0]?.startsWith('--filter=')) args.unshift('e2e')
const { profile, filter, jobs, skipped } = plan(args, process.env)
const live = profile === 'live'
const out = path.join(here, 'out')
const logs = path.join(out, 'run-all')
fs.mkdirSync(logs, { recursive: true })
const summaryPath = path.join(out, profile === 'crash' ? 'crash-summary.json' : 'run-all-summary.json')
const started = Date.now()
const results = []
let interrupted = false
let current
const interrupt = () => {
  interrupted = true
  if (current) void stopTree(current)
}
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)

function prepare() {
  if (jobs.some(job => job.mode !== 'offline')) {
    execFileSync('cargo', ['build', '--locked', '-p', 'kemo-cli'], {
      cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: target,
        CARGO_PROFILE_DEV_DEBUG: process.env.CARGO_PROFILE_DEV_DEBUG || '0' },
    })
  }
  if (jobs.some(job => job.browser)) {
    const pnpm = process.env.npm_execpath
    const command = ['--filter', '@kemo/studio', 'build']
    if (pnpm && /pnpm\.[cm]?js$/.test(pnpm)) execFileSync(process.execPath, [pnpm, ...command], { cwd: root, stdio: 'inherit' })
    else execSync('pnpm --filter @kemo/studio build', { cwd: root, stdio: 'inherit' })
  }
}

async function run({ name, mode }) {
  const start = Date.now()
  const log = path.join(logs, (profile === 'crash' ? 'crash-' : '') + name.replace(/\.mjs$/, '.log'))
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kemo-test-'))
  const env = { ...testEnv(), KEMO_TEST_SANDBOX: sandbox, UI_TEMP: out }
  if (profile === 'crash') env.KEMO_TEST_CRASH = '1'
  const hosts = []
  const launch = async (dir, options) => {
    const host = await startHost(path.join(sandbox, dir), options)
    hosts.push(host)
    return host.base
  }
  let mock, timer, output = '', timedOut = false, code = null, signal = null
  try {
    const assigned = { selfHosted: mode === 'self' }
    if (mode === 'enforced') {
      let gateway
      if (live) {
        gateway = { origin: process.env.KEMO_GATEWAY_BASE_URL, key: process.env.KEMO_GATEWAY_API_KEY,
          digest: process.env.KEMO_GATEWAY_PACKAGE_SHA256 }
        env.KEMO_E2E_GATEWAY_MODEL = process.env.KEMO_E2E_GATEWAY_MODEL
      } else {
        const fixture = await import('./support/gateway.mjs')
        mock = fixture.mock
        const digest = execFileSync(exe, ['gateway', 'digest'], { cwd: root, env: testEnv(), encoding: 'utf8' }).trim()
        gateway = { origin: fixture.gatewayBase, key: fixture.GATEWAY_KEY, digest }
        env.KEMO_E2E_GATEWAY_MODEL = fixture.GATEWAY_MODEL
      }
      if (!/^[a-f0-9]{64}$/.test(gateway.digest)) throw new Error('官方包摘要无效')
      assigned.base = await launch('data', { gateway })
    } else if (mode === 'host') {
      assigned.base = await launch('data', { runtime: name === 'resident-demo.mjs' ? 'resident_idle_seconds = 5\n' : '' })
      if (name === 'scheduling-demo.mjs') assigned.secondary = await launch('queue', { runtime: 'max_concurrent_runs = 1\n' })
    }
    fs.writeFileSync(path.join(sandbox, 'hosts.json'), JSON.stringify(assigned))
    if (interrupted) throw new Error('已中断')
    const child = current = spawn(process.execPath, [path.join(here, name)], {
      cwd: root, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk })
    timer = setTimeout(() => {
      timedOut = true
      output += '\n套件超时，终止测试进程树\n'
      void stopTree(child)
    }, name === 'agents-ui.mjs' ? 360000 : 180000)
    ;[code, signal] = await once(child, 'close')
  } catch (err) {
    output += '\n' + err.stack
  } finally {
    clearTimeout(timer)
    current = undefined
    for (const host of hosts) {
      if (host.child.exitCode !== null || host.child.signalCode) {
        code = -1
        output += '\n隔离宿主异常退出'
      }
      await host.stop()
    }
    mock?.close()
    // 路径只能来自本次 mkdtemp；不清理调用者指定的目录。
    try {
      fs.rmSync(sandbox, { recursive: true, maxRetries: 6, retryDelay: 200 })
    } catch (error) {
      // 临时目录清理不属于业务断言；Windows 残留句柄由 runner 回收，不能据此把已通过套件判失败。
      if (process.platform !== 'win32') throw error
      console.warn(`临时目录清理失败（不影响套件结果）：${error.code} ${sandbox}`)
    }
  }
  if (live) output = output.replaceAll(process.env.KEMO_GATEWAY_API_KEY, '[redacted]')
  fs.writeFileSync(log, output)
  const ok = code === 0 && !timedOut && !interrupted
  if (!ok) console.error(output.slice(-1800))
  return { suite: name, ok, exit_code: code, signal, timed_out: timedOut,
    duration_ms: Date.now() - start, log: path.relative(root, log).replaceAll('\\', '/') }
}

let error
try {
  prepare()
  if (skipped.length) console.log('已显式排除，不计入通过：', skipped)
  for (const [i, job] of jobs.entries()) {
    if (interrupted) break
    console.log('[' + (i + 1) + '/' + jobs.length + '] ' + job.name)
    const result = await run(job)
    results.push(result)
    console.log(result.ok ? 'PASS' : 'FAIL', result.duration_ms + ' ms')
  }
} catch (err) {
  error = err.message
  console.error(err)
}
const passed = results.filter(result => result.ok).length
const summary = { ok: !error && !interrupted && passed === jobs.length, profile, filter, total: jobs.length, passed,
  failed: results.length - passed, not_run: jobs.slice(results.length).map(job => job.name),
  skipped, interrupted, error, duration_ms: Date.now() - started, results }
fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n')
console.log(passed + '/' + jobs.length + ' suites passed · ' + summaryPath)
process.exitCode = summary.ok ? 0 : 1
