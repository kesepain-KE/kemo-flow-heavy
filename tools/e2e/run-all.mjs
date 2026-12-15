// 顺序执行全部 E2E 套件；每个套件独立进程与日志，最后输出机器可读汇总。
// 前提：最新宿主运行在 KEMO_E2E_BASE（默认 http://127.0.0.1:8790），Studio 已构建。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../..')
const outDir = path.join(here, 'out')
const logDir = path.join(outDir, 'run-all')
fs.mkdirSync(logDir, { recursive: true })

const filter = process.argv.find((arg) => arg.startsWith('--filter='))?.slice('--filter='.length) ?? ''
// 部分套件需要特殊宿主（如 gateway-exclusive-demo 需要独占模式宿主），可用
// KEMO_E2E_SKIP="a.mjs,b.mjs" 跳过；默认宿主为开发模式。
const skipList = (process.env.KEMO_E2E_SKIP ?? '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
const allSuites = fs
  .readdirSync(here)
  .filter((name) => name.endsWith('.mjs') && name !== 'run-all.mjs')
  .filter((name) => name.includes(filter))
  .sort()
for (const name of skipList) {
  if (!allSuites.includes(name)) console.warn(`[skip] 未知套件（可能已删除或拼写错误）：${name}`)
}
const skipped = allSuites.filter((name) => skipList.includes(name))
const suites = allSuites.filter((name) => !skipList.includes(name))
if (suites.length === 0) {
  console.error(`没有匹配的 E2E 套件：${filter || '(全部)'}`)
  process.exit(2)
}
if (skipped.length > 0) {
  console.log(`[skip] 跳过需特殊宿主的套件（不计入通过）：${skipped.join(', ')}`)
}

const startedAt = Date.now()
const results = []
for (const [index, suite] of suites.entries()) {
  const started = Date.now()
  const logPath = path.join(logDir, `${suite.replace(/\.mjs$/, '')}.log`)
  console.log(`[${index + 1}/${suites.length}] START ${suite}`)
  const child = spawn(process.execPath, [path.join(here, suite)], {
    cwd: repoRoot,
    env: { ...process.env, KEMO_E2E_BASE: process.env.KEMO_E2E_BASE ?? 'http://127.0.0.1:8790' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let timeout = null
  // 必须等待每个子进程 close；只注册事件处理器会立即继续循环并写出空汇总。
  const result = await new Promise((resolve) => {
    let settled = false
    const finish = (code, signal, timedOut = false, error = null) => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      if (error) output += `\n${error.stack ?? error.message}\n`
      fs.writeFileSync(logPath, output)
      resolve({
        suite,
        ok: code === 0 && !timedOut && !error,
        exit_code: code,
        signal,
        timed_out: timedOut,
        duration_ms: Date.now() - started,
        log: path.relative(repoRoot, logPath).replaceAll('\\', '/'),
      })
    }
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('error', (error) => finish(-1, null, false, error))
    child.on('close', (code, signal) => finish(code, signal))
    timeout = setTimeout(() => {
      output += '\nE2E suite timeout (180s)\n'
      // 套件可能派生二级宿主/浏览器进程；超时时清理整棵进程树。
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        child.kill('SIGKILL')
      }
      finish(-1, null, true)
    }, 180_000)
  })
  results.push(result)
  console.log(`[${index + 1}/${suites.length}] ${result.ok ? 'PASS' : 'FAIL'} ${suite} (${result.duration_ms} ms)`)
}

const summary = {
  ok: results.length === suites.length && results.every((result) => result.ok),
  total: results.length,
  passed: results.filter((result) => result.ok).length,
  failed: results.filter((result) => !result.ok).length,
  skipped,
  duration_ms: Date.now() - startedAt,
  results,
}
const summaryPath = path.join(outDir, 'run-all-summary.json')
fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
console.log(`\n${summary.passed}/${summary.total} suites passed${skipped.length > 0 ? `；跳过 ${skipped.length} 个特殊宿主套件（未计入总数）` : ''}; summary: ${path.relative(repoRoot, summaryPath)}`)
process.exit(summary.ok ? 0 : 1)
