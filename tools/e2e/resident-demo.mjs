// KEMO-FLOW-HEAVY Phase 3 常驻执行器演示：
// 1) 同一次运行内的相邻节点复用同一个执行器进程（pid 相同、executions 递增）；
// 2) 紧密衔接的第二次运行复用同一进程；
// 3) 空闲超过 KEMO_RESIDENT_IDLE_SECS 后自动丢弃旧进程并重建（pid 变化、executions 归 1）。
// 运行前提：宿主 serve 已在 8790 启动，且设置了较短的 KEMO_RESIDENT_IDLE_SECS（建议 5）。
const BASE = 'http://127.0.0.1:8790/api'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(method, path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 400)}`)
  return payload
}

let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}

async function runAndCollect(id) {
  const started = await api('POST', `/workflows/${id}/runs`, {})
  const runId = started.run_id
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await wait(100)
    const detail = await api('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      const events = (await api('GET', `/runs/${runId}/events`)).events
      return { runId, detail, events }
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

/** 提取某个节点执行器上报的 { pid, executions } 序列。 */
function executorLogs(events, nodeId) {
  return events
    .filter((event) => event.type === 'node.log' && event.node_id === nodeId && event.payload?.data?.pid)
    .map((event) => ({
      pid: event.payload.data.pid,
      executions: event.payload.data.executions,
      message: event.payload.message,
    }))
}

const created = await api('POST', '/workflows', {
  name: 'Phase3 常驻执行器演示',
  description: 'resident executor demo：进程复用与空闲回收',
})
const id = created.workflow.id
console.log(`workflow: ${id}`)

try {
  const extensions = (await api('GET', '/extensions')).extensions
  const executor = extensions.executors.find(
    (item) => item.ref === 'kemo.builtin.text-tools/node-executor',
  )
  check('执行器声明 capabilities.resident', executor?.capabilities?.resident === true, JSON.stringify(executor?.capabilities ?? {}))

  const document = {
    schema_version: 1,
    id,
    name: 'Phase3 常驻执行器演示',
    description: 'resident executor demo',
    revision: created.workflow.revision,
    nodes: [
      {
        id: 'seed',
        type: 'module',
        label: '文本常量',
        position: { x: 80, y: 160 },
        config: { value: 'Resident' },
        module: 'kemo.builtin.text-tools/constant',
      },
      {
        id: 'lower',
        type: 'module',
        label: '文本小写',
        position: { x: 360, y: 160 },
        config: {},
        module: 'kemo.builtin.text-tools/lower',
      },
    ],
    edges: [
      {
        id: 'e1',
        kind: 'data',
        source: 'seed',
        source_port: 'text',
        target: 'lower',
        target_port: 'text_in',
      },
    ],
    metadata: {},
  }
  await api('PUT', `/workflows/${id}`, document)
  const validation = await api('POST', `/workflows/${id}/validate`, {})
  check('validate resident workflow', validation.valid, JSON.stringify(validation.problems ?? []))

  // 前置等待：上一个 E2E 套件可能刚用过同 key 执行器进程，等空闲回收确保从空池开始，
  // 这样首次运行才能稳定断言 executions=1/2（本套件自身耗时不受影响）。
  await wait(6500)

  // —— 第一次运行：两个节点应复用同一进程 ——
  const first = await runAndCollect(id)
  check('首次运行成功', first.detail.state === 'succeeded', first.detail.state)
  const seed1 = executorLogs(first.events, 'seed')
  const lower1 = executorLogs(first.events, 'lower')
  check('两个节点各上报一次执行器就绪日志', seed1.length === 1 && lower1.length === 1, `${seed1.length}/${lower1.length}`)
  check('同一次运行内节点复用同一 pid', seed1[0]?.pid === lower1[0]?.pid, `${seed1[0]?.pid} vs ${lower1[0]?.pid}`)
  check(
    '同一次运行内 executions 递增（1→2）',
    seed1[0]?.executions === 1 && lower1[0]?.executions === 2,
    `${seed1[0]?.executions}/${lower1[0]?.executions}`,
  )
  const pid = seed1[0]?.pid

  // —— 第二次运行：紧密衔接，应复用同一进程 ——
  const second = await runAndCollect(id)
  check('第二次运行成功', second.detail.state === 'succeeded', second.detail.state)
  const seed2 = executorLogs(second.events, 'seed')
  const lower2 = executorLogs(second.events, 'lower')
  check('第二次运行复用同一 pid', seed2[0]?.pid === pid && lower2[0]?.pid === pid, `${seed2[0]?.pid}/${lower2[0]?.pid}`)
  check(
    '第二次运行 executions 继续递增（3→4）',
    seed2[0]?.executions === 3 && lower2[0]?.executions === 4,
    `${seed2[0]?.executions}/${lower2[0]?.executions}`,
  )

  // —— 空闲超过阈值后应重建进程 ——
  await wait(6000)
  const third = await runAndCollect(id)
  check('第三次运行成功', third.detail.state === 'succeeded', third.detail.state)
  const seed3 = executorLogs(third.events, 'seed')
  const lower3 = executorLogs(third.events, 'lower')
  check('空闲超时后 pid 变化', seed3[0]?.pid !== pid && lower3[0]?.pid === seed3[0]?.pid, `${pid} → ${seed3[0]?.pid}`)
  check(
    '重建后 executions 从 1 重新计数',
    seed3[0]?.executions === 1 && lower3[0]?.executions === 2,
    `${seed3[0]?.executions}/${lower3[0]?.executions}`,
  )
} finally {
  await api('DELETE', `/workflows/${id}`).catch(() => {})
  console.log('fixture workflow deleted')
}

console.log(failed ? 'RESIDENT DEMO FAILED' : 'RESIDENT DEMO OK')
process.exit(failed ? 1 : 0)
