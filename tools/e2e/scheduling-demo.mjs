// Phase 2 资源调度验证：模块级并发治理、工作流并发上限、全局运行队列。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'http://127.0.0.1:8790'
// 二级宿主端口：避开独占模式验收宿主通常占用的 8791，可用 KEMO_E2E_SECONDARY_PORT 覆盖。
const SECONDARY_PORT = Number(process.env.KEMO_E2E_SECONDARY_PORT ?? 8792)
const SECONDARY_BASE = `http://127.0.0.1:${SECONDARY_PORT}`
const REPO_ROOT = process.cwd()

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1
    console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(base, method, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  return { status: response.status, body: json }
}

async function waitHealth(base, timeoutMs = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const health = await api(base, 'GET', '/api/health')
      if (health.status === 200 && health.body?.ok) return true
    } catch {
      // server not ready yet
    }
    await sleep(120)
  }
  return false
}

async function createWorkflow(base) {
  const created = await api(base, 'POST', '/api/workflows', { name: `调度验证 ${Date.now()}` })
  if (created.status !== 200 && created.status !== 201) {
    throw new Error(`创建工作流失败：${created.status} ${JSON.stringify(created.body)}`)
  }
  return created.body.id ?? created.body.workflow?.id
}

function moduleNode(id, module, label, config = undefined) {
  return { id, type: 'module', label, position: { x: 0, y: 0 }, module, ...(config ? { config } : {}) }
}

function dataEdge(id, source, sourcePort, target, targetPort) {
  return {
    id,
    source_node: source,
    source_port: sourcePort,
    target_node: target,
    target_port: targetPort,
    kind: 'data',
  }
}

function slowWorkflow(ms, metadata = undefined) {
  return {
    schema_version: 1,
    id: 'pending',
    name: '慢速双分支',
    revision: 1,
    nodes: [
      moduleNode('c1', 'kemo.builtin.text-tools/constant', '常量 A', { value: 'A' }),
      moduleNode('c2', 'kemo.builtin.text-tools/constant', '常量 B', { value: 'B' }),
      moduleNode('s1', 'kemo.builtin.text-tools/slow', '慢速 A', { ms }),
      moduleNode('s2', 'kemo.builtin.text-tools/slow', '慢速 B', { ms }),
    ],
    edges: [
      dataEdge('e1', 'c1', 'text', 's1', 'text_in'),
      dataEdge('e2', 'c2', 'text', 's2', 'text_in'),
    ],
    ...(metadata ? { metadata } : {}),
  }
}

async function putDocument(base, workflowId, document) {
  const doc = { ...document, id: workflowId }
  const saved = await api(base, 'PUT', `/api/workflows/${workflowId}`, doc)
  if (saved.status !== 200) {
    throw new Error(`保存工作流失败：${saved.status} ${JSON.stringify(saved.body)}`)
  }
  return saved.body
}

async function runAndWait(base, workflowId, timeoutMs = 30000) {
  const startedAt = Date.now()
  const created = await api(base, 'POST', `/api/workflows/${workflowId}/runs`, {})
  if (created.status !== 200 && created.status !== 201) {
    throw new Error(`启动运行失败：${created.status} ${JSON.stringify(created.body)}`)
  }
  const runId = created.body.run_id
  while (Date.now() - startedAt < timeoutMs) {
    const detail = await api(base, 'GET', `/api/runs/${runId}`)
    if (detail.status === 200) {
      const state = detail.body.state
      if (state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'interrupted') {
        return { runId, state, elapsed: Date.now() - startedAt, detail: detail.body }
      }
    }
    await sleep(80)
  }
  throw new Error('运行超时')
}

async function nodeStates(base, runId) {
  const nodes = await api(base, 'GET', `/api/runs/${runId}/nodes`)
  const map = new Map()
  for (const node of nodes.body?.nodes ?? []) map.set(node.node_id, node.state)
  return map
}

async function cleanupWorkflow(base, workflowId) {
  await api(base, 'DELETE', `/api/workflows/${workflowId}`)
}

// ---------------------------------------------------------------------------
// 0. 扩展快照包含模块级治理器
// ---------------------------------------------------------------------------
console.log('Resource scheduling demo @', BASE)
const reload = await api(BASE, 'POST', '/api/extensions/reload')
check(
  '重载扩展报告模块级并发治理',
  reload.status === 200 && reload.body?.governor?.limited_modules >= 1,
  JSON.stringify(reload.body?.governor),
)

// ---------------------------------------------------------------------------
// 1. 控制组：单慢模块耗时约为 ms
// ---------------------------------------------------------------------------
const singleId = await createWorkflow(BASE)
try {
  const single = {
    schema_version: 1,
    id: singleId,
    name: '单慢速节点',
    revision: 1,
    nodes: [
      moduleNode('c1', 'kemo.builtin.text-tools/constant', '常量', { value: 'A' }),
      moduleNode('s1', 'kemo.builtin.text-tools/slow', '慢速', { ms: 350 }),
    ],
    edges: [dataEdge('e1', 'c1', 'text', 's1', 'text_in')],
  }
  await putDocument(BASE, singleId, single)
  const outcome = await runAndWait(BASE, singleId)
  check('单慢速节点运行成功', outcome.state === 'succeeded', outcome.detail.error ?? '')
  check('单慢速节点耗时不因治理翻倍', outcome.elapsed < 800, `${outcome.elapsed}ms`)
} finally {
  await cleanupWorkflow(BASE, singleId)
}

// ---------------------------------------------------------------------------
// 2. 模块 max_concurrency=1：两个并行慢节点被串行化
// ---------------------------------------------------------------------------
const governorId = await createWorkflow(BASE)
try {
  await putDocument(BASE, governorId, slowWorkflow(400))
  const outcome = await runAndWait(BASE, governorId)
  check('双慢速分支运行成功', outcome.state === 'succeeded', outcome.detail.error ?? '')
  check('模块级 max_concurrency=1 串行化并发节点', outcome.elapsed >= 750, `${outcome.elapsed}ms`)
  const states = await nodeStates(BASE, outcome.runId)
  check(
    '两个慢速节点均执行成功',
    states.get('s1') === 'succeeded' && states.get('s2') === 'succeeded',
    `s1=${states.get('s1')} s2=${states.get('s2')}`,
  )
} finally {
  await cleanupWorkflow(BASE, governorId)
}

// ---------------------------------------------------------------------------
// 3. 工作流 metadata.limits.max_parallel 合法/非法
// ---------------------------------------------------------------------------
const cappedId = await createWorkflow(BASE)
try {
  await putDocument(BASE, cappedId, slowWorkflow(350, { limits: { max_parallel: 1 } }))
  const valid = await api(BASE, 'POST', `/api/workflows/${cappedId}/validate`)
  check('metadata.limits.max_parallel=1 通过校验', valid.status === 200 && valid.body.valid === true, JSON.stringify(valid.body))
  const outcome = await runAndWait(BASE, cappedId)
  check('工作流并发上限运行成功', outcome.state === 'succeeded', outcome.detail.error ?? '')
} finally {
  await cleanupWorkflow(BASE, cappedId)
}

const invalidId = await createWorkflow(BASE)
try {
  const invalidDoc = { ...slowWorkflow(100), id: invalidId, metadata: { limits: { max_parallel: 0 } } }
  await putDocument(BASE, invalidId, invalidDoc)
  const invalid = await api(BASE, 'POST', `/api/workflows/${invalidId}/validate`)
  const problems = (invalid.body?.problems ?? []).join('\n')
  check(
    'max_parallel=0 被拒绝',
    invalid.status === 200 && invalid.body.valid === false && problems.includes('max_parallel'),
    problems || JSON.stringify(invalid.body),
  )
} finally {
  await cleanupWorkflow(BASE, invalidId)
}

// ---------------------------------------------------------------------------
// 4. 二级宿主 KEMO_MAX_CONCURRENT_RUNS=1：运行排队而不是并行
// ---------------------------------------------------------------------------
const dataDir = path.join(REPO_ROOT, 'data-kemo-sched')
fs.rmSync(dataDir, { recursive: true, force: true })
const secondary = spawn(path.join(REPO_ROOT, 'target', 'debug', 'kemo.exe'), [
  'serve',
  '--repo-root',
  REPO_ROOT,
  '--data-dir',
  dataDir,
  '--port',
  String(SECONDARY_PORT),
], {
  cwd: REPO_ROOT,
  env: { ...process.env, KEMO_GATEWAY_ONLY: 'false', KEMO_MAX_CONCURRENT_RUNS: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let secondaryLog = ''
secondary.stdout?.on('data', (chunk) => {
  secondaryLog += chunk.toString()
})
secondary.stderr?.on('data', (chunk) => {
  secondaryLog += chunk.toString()
})

try {
  const ready = await waitHealth(SECONDARY_BASE)
  check('二级宿主启动', ready, ready ? '' : secondaryLog.slice(-400))
  if (ready) {
    const queueId = await createWorkflow(SECONDARY_BASE)
    try {
      await putDocument(SECONDARY_BASE, queueId, {
        schema_version: 1,
        id: queueId,
        name: '排队运行',
        revision: 1,
        nodes: [
          moduleNode('c1', 'kemo.builtin.text-tools/constant', '常量', { value: 'A' }),
          moduleNode('s1', 'kemo.builtin.text-tools/slow', '慢速', { ms: 600 }),
        ],
        edges: [dataEdge('e1', 'c1', 'text', 's1', 'text_in')],
      })
      const first = await api(SECONDARY_BASE, 'POST', `/api/workflows/${queueId}/runs`, {})
      const firstId = first.body.run_id
      let firstRunning = false
      for (let i = 0; i < 100; i += 1) {
        const state = await api(SECONDARY_BASE, 'GET', `/api/runs/${firstId}`)
        if (state.body?.state === 'running') {
          firstRunning = true
          break
        }
        await sleep(50)
      }
      check('第一运行进入 running', firstRunning)

      const second = await api(SECONDARY_BASE, 'POST', `/api/workflows/${queueId}/runs`, {})
      const secondId = second.body.run_id
      // 同时采样两个运行：第二运行在第一运行结束前必须保持 created，且不得出现 running。
      let secondRunningWhileFirstActive = false
      let secondSawCreated = false
      let firstTerminal = null
      const samplingStarted = Date.now()
      while (Date.now() - samplingStarted < 30000) {
        const firstState = (await api(SECONDARY_BASE, 'GET', `/api/runs/${firstId}`)).body?.state
        const secondState = (await api(SECONDARY_BASE, 'GET', `/api/runs/${secondId}`)).body?.state
        if (firstTerminal === null) {
          if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(firstState)) {
            firstTerminal = firstState
          } else {
            if (secondState === 'running') secondRunningWhileFirstActive = true
            if (secondState === 'created') secondSawCreated = true
          }
        } else if (secondState === 'succeeded' || ['failed', 'cancelled'].includes(secondState)) {
          break
        }
        await sleep(50)
      }
      check('第一运行成功', firstTerminal === 'succeeded', String(firstTerminal))
      check(
        '第二运行在第一运行完成前保持 created 排队',
        secondSawCreated && !secondRunningWhileFirstActive,
        `created=${secondSawCreated} earlyRunning=${secondRunningWhileFirstActive}`,
      )
      const secondOutcome = await (async () => {
        const started = Date.now()
        while (Date.now() - started < 20000) {
          const state = await api(SECONDARY_BASE, 'GET', `/api/runs/${secondId}`)
          if (state.body?.state === 'succeeded') return 'succeeded'
          if (['failed', 'cancelled'].includes(state.body?.state)) return state.body.state
          await sleep(80)
        }
        return 'timeout'
      })()
      check('第二运行随后被推进并成功', secondOutcome === 'succeeded', secondOutcome)
    } finally {
      await cleanupWorkflow(SECONDARY_BASE, queueId)
    }
  }
} finally {
  secondary.kill()
  await sleep(400)
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
