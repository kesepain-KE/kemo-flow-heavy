// 只验收本次创建的隔离进程；不接受现有网址、配置或数据路径。
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { root, startHost, target, testEnv, exe } from './e2e/support/host.mjs'
import { client, node, edge, until } from './e2e/support/workflow.mjs'
import { candidate, freeze } from './soak-candidate.mjs'

const [profile = 'smoke', file] = process.argv.slice(2)
if (profile === 'freeze' && process.argv.length === 4) {
  freeze(file)
  process.exit(0)
}
if (!['smoke', 'timer', '24h', '72h'].includes(profile) || process.argv.length > 4 || (profile.endsWith('h') && !file)) {
  throw new Error('usage: node tools/soak.mjs freeze|24h|72h MANIFEST or smoke|timer [MANIFEST]')
}
const smoke = profile === 'smoke'
const period = smoke ? 1000 : 60_000
const count = smoke ? 3 : profile === 'timer' ? 2 : parseInt(profile, 10) * 60
const frozen = file ? candidate(file) : null
const executable = frozen?.executable ?? exe
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kemo-soak-'))
const data = path.join(folder, 'data')
const evidence = path.join(folder, 'samples.jsonl')
console.log('Evidence:', evidence)
const write = entry => fs.appendFileSync(evidence, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
if (!frozen) {
  execFileSync('cargo', ['build', '--locked', '-p', 'kemo-cli'], {
    cwd: root, env: { ...process.env, CARGO_TARGET_DIR: target, CARGO_PROFILE_DEV_DEBUG: '0' }, stdio: 'inherit',
  })
}
const digest = execFileSync(executable, ['gateway', 'digest'], { cwd: root, env: testEnv(), encoding: 'utf8' }).trim()
assert.match(digest, /^[0-9a-f]{64}$/)
const { mock, gatewayBase, GATEWAY_KEY, GATEWAY_MODEL, requests } = await import('./e2e/support/gateway.mjs')
let host

function resources(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  const space = fs.statfsSync(data)
  const disk = { free_bytes: space.bavail * space.bsize }
  if (process.platform === 'win32') {
    const script = `$ErrorActionPreference='Stop';$p=Get-Process -Id ${pid}
      $children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -Property ProcessId)
      @{rss_bytes=$p.WorkingSet64;handles=$p.HandleCount;children=$children.Count}|ConvertTo-Json -Compress`
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    return { ...disk, ...JSON.parse(raw) }
  }
  assert.equal(process.platform, 'linux', '资源采样仅支持 Windows/Linux')
  const proc = '/proc/' + pid
  const rss = fs.readFileSync(proc + '/status', 'utf8').match(/^VmRSS:\s+(\d+)/m)
  const children = new Set()
  for (const tid of fs.readdirSync(proc + '/task')) {
    try {
      const ids = fs.readFileSync(proc + '/task/' + tid + '/children', 'utf8')
      for (const id of ids.match(/\d+/g) ?? []) children.add(id)
    } catch (err) { if (err.code !== 'ENOENT') throw err }
  }
  return { ...disk, rss_bytes: Number(rss[1]) * 1024, fds: fs.readdirSync(proc + '/fd').length, children: children.size }
}
function size(file) {
  return fs.statSync(path.join(data, file), { throwIfNoEntry: false })?.size ?? 0
}

const stop = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort())
try {
  host = await startHost(data, { executable, gateway: { origin: gatewayBase, key: GATEWAY_KEY, digest } })
  const c = client(host.base)
  const { route } = await c.save('隔离常驻验收', [
    node('seed', 'text-tools/constant', { value: 'kemo-soak' }), node('report', 'text-tools/report'),
  ], [edge('seed', 'text', 'report', 'text_in')])
  const { route: agent } = await c.save('隔离 Pi 文本任务', [
    node('seed', 'text-tools/constant', { value: 'offline-agent' }),
    node('pi', 'kemo-gateway/gateway_agent', { agent: 'Pi', model: GATEWAY_MODEL, delivery: 'text', tools: false }),
    node('report', 'text-tools/report'),
  ], [edge('seed', 'text', 'pi', 'text_in'), edge('pi', 'text', 'report', 'text_in')])
  async function mixed() {
    const before = requests.filter(r => r.url === '/model/responses').length
    const { run_id } = await c.api(agent + '/runs', {})
    await c.state(run_id, 'succeeded')
    const events = await c.events(run_id)
    assert.ok(!events.some(e => e.type === 'node.interaction_requested'))
    assert.equal(requests.filter(r => r.url === '/model/responses').length, before + 1)
    const files = events.filter(e => e.type === 'node.artifact')
    assert.equal(files.length, 1)
    assert.match((await c.download(files[0])).toString(), /offline-agent/)
    const ledger = (await c.api('runs/' + run_id + '/operations')).operations
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].state, 'completed')
    write({ agent: 'Pi', run_id, mock_calls: 1 })
  }
  const minutes = profile === 'timer' ? 1 : 5
  const slots = smoke ? 1 : count / minutes
  const schedule = smoke ? { mode: 'once', at: new Date(Date.now() + 2300).toISOString() } : { mode: 'interval', minutes }
  const { route: timer } = await c.save('由宿主时钟触发', [
    node('clock', 'text-tools/timer', { enabled: true, ...schedule }), node('report', 'text-tools/report'),
  ], [edge('clock', 'time', 'report', 'text_in')])
  const timerState = async () => (await c.api(timer + '/timer')).timer
  const first = (await timerState()).next_at
  assert.ok(Number.isSafeInteger(first))
  const start = performance.now()
  const wall = Date.now()
  const times = []
  let maxGap = 0, previous = start, tick = 0
  async function reconcile() {
    while (tick < slots && Date.now() >= first + tick * minutes * 60000) {
      const due = first + tick * minutes * 60000
      const slot = await until(async () => {
        const row = await timerState()
        assert.ok(!row.notice, row.notice)
        return row.next_at !== due && row
      }, '定时票据未推进')
      assert.equal(slot.next_at, smoke ? null : due + minutes * 60000)
      await c.state(slot.last_run, 'succeeded')
      const events = await c.events(slot.last_run)
      assert.equal(events[0].payload.trigger, 'timer')
      assert.equal(events[0].payload.scheduled_for, due)
      const reports = events.filter(e => e.type === 'node.artifact')
      assert.equal(reports.length, 1)
      assert.ok((await c.download(reports[0])).length)
      write({ slot: ++tick, due, run_id: slot.last_run, delay_ms: Date.parse(events[0].ts) - due })
    }
  }
  const seen = new Set()
  write({ profile, build: frozen ? 'release' : 'dev', candidate_sha256: frozen?.id, count, pid: host.child.pid, slots, first, digest })
  for (let i = 0; i < count; i++) {
    const now = performance.now()
    assert.ok(now - start - i * period < period + 10000, '采样中断，不可算作连续运行')
    maxGap = Math.max(maxGap, now - previous)
    previous = now
    assert.ok(Math.abs((Date.now() - wall) - (now - start)) < 10000, '墙钟偏移')
    await reconcile()
    const submitted = performance.now()
    const submit = async () => {
      const response = await fetch(host.base + '/api/' + route + '/runs', {
        method: 'POST', headers: { 'Idempotency-Key': 'sample-' + i }, signal: AbortSignal.timeout(10000),
      })
      assert.ok(response.ok)
      return (await response.json()).run_id
    }
    const [id, duplicate] = await Promise.all([submit(), submit()])
    assert.ok(id && id === duplicate && !seen.has(id))
    seen.add(id)
    await c.state(id, 'succeeded')
    const events = await c.events(id)
    assert.ok(events.every((event, index) => event.seq === index + 1))
    const reports = events.filter(e => e.type === 'node.artifact')
    assert.equal(reports.length, 1)
    assert.match((await c.download(reports[0])).toString(), /kemo-soak/)
    const status = await c.api('system/status')
    assert.ok(status.ready && !status.waiting && !status.outcome_unknown && !status.deferred)
    const elapsed = Math.round(performance.now() - submitted)
    times.push(elapsed)
    if (i % 30 === 0) await mixed()
    write({ sample: i + 1, id, elapsed_ms: elapsed, monotonic_ms: Math.round(now - start),
      database_bytes: size('kemo.db'), wal_bytes: size('kemo.db-wal'), ...resources(host.child.pid), status })
    await delay(Math.max(0, start + (i + 1) * period - performance.now()), undefined, { signal: stop.signal })
  }
  await reconcile()
  assert.equal(tick, slots)
  assert.equal((await c.api('ready')).ready, true)
  // 只读核对宿主自己的票据；不能只检查 last_run 而漏掉同一时隙重复提交。
  const db = new DatabaseSync(path.join(data, 'kemo.db'), { readOnly: true })
  try {
    const firings = db.prepare('SELECT count(*) AS total FROM runs WHERE workflow_id=?').get(timer.split('/')[1])
    assert.equal(firings.total, slots)
  } finally { db.close() }
  frozen?.verify()
  // 对账使用同一单调时钟终点；最后一次指纹校验也计入末段间隔。
  const end = performance.now()
  maxGap = Math.max(maxGap, end - previous)
  assert.ok(maxGap < period + 10000, '采样间隔超限')
  times.sort((a,b) => a-b)
  write({ completed: profile, count: seen.size, slots: tick, duration_ms: Math.round(end - start),
    max_gap_ms: Math.round(maxGap), p95_ms: times[Math.ceil(times.length * .95) - 1] })
  console.log('PASS', profile, seen.size)
} catch (error) {
  write({ failed: true, message: error.message })
  throw error
} finally {
  await host?.stop()
  mock.close()
}
