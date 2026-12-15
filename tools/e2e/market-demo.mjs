// KEMO-FLOW-HEAVY Phase 2 扩展市场演示：
// 市场列表 → 安装 hello-kemo 注册包 → 扩展出现（user 来源）→
// 用包内 greet 模块建工作流并运行 → 重复安装被拒 → 卸载 → 模块消失、
// 已存在工作流校验失败 → 内置包不可卸载 → 清理夹具。
// 运行前提：宿主 serve 已在 http://127.0.0.1:8790 启动。
import process from 'node:process'

const BASE = process.env.KEMO_E2E_BASE ?? 'http://127.0.0.1:8790'
const ENTRY = 'hello-kemo'
const PACKAGE = 'kemo.demo.hello-kemo'
const GREET_REF = 'kemo.demo.hello-kemo/greet'

const request = async (method, path, body) => {
  const response = await fetch(`${BASE}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  return { status: response.status, ok: response.ok, json, text }
}
const api = async (method, path, body) => {
  const result = await request(method, path, body)
  if (!result.ok) throw new Error(`${method} ${path} ${result.status}: ${result.text.slice(0, 500)}`)
  return result.json
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  PASS ${name}${detail ? ` (${detail})` : ''}`)
  else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}

async function waitRun(runId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await sleep(120)
    const detail = await api('GET', `/runs/${runId}`)
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(detail.state)) {
      return detail
    }
  }
  throw new Error(`run ${runId} 未在预期时间内结束`)
}

let workflowId = null
try {
  // 1. 市场列表初始状态
  let market = await api('GET', '/market')
  let entry = market.entries.find((item) => item.id === ENTRY || item.package_id === PACKAGE)
  check('市场目录包含 hello-kemo', Boolean(entry), market.catalog_path)
  if (entry?.installed) {
    // 上一次中断的演示遗留：先恢复到未安装状态。
    await api('POST', '/market/uninstall', { package_id: PACKAGE })
    market = await api('GET', '/market')
    entry = market.entries.find((item) => item.id === ENTRY || item.package_id === PACKAGE)
  }
  check('初始未安装', entry != null && entry.installed === false, String(entry?.installed))

  // 2. 安装
  const installed = await api('POST', '/market/install', { entry_id: ENTRY })
  check('安装返回成功', installed.installed === true && installed.package_id === PACKAGE, installed.package_id)
  const packages = installed.extensions?.packages ?? []
  const packageInfo = packages.find((item) => item.id === PACKAGE)
  check('扩展快照包含新包', Boolean(packageInfo), packageInfo?.id ?? 'missing')
  check('来源标记为 user', packageInfo?.source === 'user', packageInfo?.source ?? '')
  const modules = installed.extensions?.modules ?? []
  check('注册模块 greet 可用', modules.some((module) => module.ref === GREET_REF), GREET_REF)

  // 3. 重复安装被拒绝
  const duplicate = await request('POST', '/market/install', { entry_id: ENTRY })
  check('重复安装被拒绝', duplicate.status === 409, `${duplicate.status} ${duplicate.text.slice(0, 120)}`)

  // 4. 用包内模块建工作流并运行
  const created = await api('POST', '/workflows', {
    name: 'Phase2 扩展市场演示',
    description: 'market demo',
  })
  workflowId = created.workflow.id
  console.log(`workflow: ${workflowId}`)
  const document = {
    schema_version: 1,
    id: workflowId,
    name: 'Phase2 扩展市场演示',
    description: 'market demo',
    revision: created.workflow.revision,
    nodes: [
      {
        id: 'name',
        type: 'module',
        label: '名字常量',
        position: { x: 0, y: 0 },
        config: { value: 'KEMO' },
        module: 'kemo.builtin.text-tools/constant',
      },
      {
        id: 'greet',
        type: 'module',
        label: '问候（市场包）',
        position: { x: 260, y: 0 },
        config: {},
        module: GREET_REF,
      },
      {
        id: 'report',
        type: 'module',
        label: '报告',
        position: { x: 520, y: 0 },
        config: { title: '市场问候' },
        module: 'kemo.builtin.text-tools/report',
      },
    ],
    edges: [
      { id: 'e1', source_node: 'name', source_port: 'text', target_node: 'greet', target_port: 'name' },
      {
        id: 'e2',
        source_node: 'greet',
        source_port: 'greeting',
        target_node: 'report',
        target_port: 'text_in',
      },
    ],
  }
  const saved = await api('PUT', `/workflows/${workflowId}`, document)
  check('工作流已保存', saved.workflow != null, `rev ${saved.workflow?.revision}`)
  const validation = await api('POST', `/workflows/${workflowId}/validate`, {})
  check('工作流静态校验通过', validation.valid === true, JSON.stringify(validation.problems ?? []))

  const started = await api('POST', `/workflows/${workflowId}/runs`, {})
  const detail = await waitRun(started.run_id)
  check('工作流运行成功', detail.state === 'succeeded', detail.state)
  const events = (await api('GET', `/runs/${started.run_id}/events`)).events
  const artifact = events.find(
    (event) => event.type === 'node.artifact' && event.payload && event.payload.artifact_id,
  )
  check('运行产生报告产物', Boolean(artifact), artifact?.payload?.file_name ?? '')
  if (artifact) {
    const response = await fetch(`${BASE}/api/assets/${artifact.payload.artifact_id}/content`)
    const content = await response.text()
    check('产物包含问候语', content.includes('你好，KEMO！'), content.slice(0, 60))
  }

  // 5. 卸载后模块消失、既有工作流校验失败
  const uninstalled = await api('POST', '/market/uninstall', { package_id: PACKAGE })
  check('卸载返回成功', uninstalled.uninstalled === true, uninstalled.removed_path)
  const after = await api('GET', '/extensions')
  const stillThere = (after.extensions.modules ?? []).some((module) => module.ref === GREET_REF)
  check('卸载后模块不再注册', stillThere === false)
  const invalid = await api('POST', `/workflows/${workflowId}/validate`, {})
  check(
    '卸载后既有工作流校验失败',
    invalid.valid === false &&
      (invalid.problems ?? []).some((problem) => problem.includes('未注册')),
    JSON.stringify(invalid.problems ?? []),
  )

  // 6. 内置包不可卸载
  const builtin = await request('POST', '/market/uninstall', { package_id: 'kemo.builtin.text-tools' })
  check(
    '内置包不可卸载',
    builtin.status >= 400 && builtin.status < 500,
    `${builtin.status} ${builtin.text.slice(0, 120)}`,
  )

  // 7. 市场列表反映卸载状态
  const marketAfter = await api('GET', '/market')
  const entryAfter = marketAfter.entries.find((item) => item.package_id === PACKAGE)
  check('市场状态回到未安装', entryAfter?.installed === false, String(entryAfter?.installed))
} catch (error) {
  failed += 1
  console.log(`  FAIL 未捕获异常：${error.message}`)
} finally {
  if (workflowId) {
    try {
      await api('DELETE', `/workflows/${workflowId}`)
    } catch (error) {
      console.log(`  WARN 清理工作流失败：${error.message}`)
    }
  }
}
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} market-demo（失败 ${failed} 项）`)
process.exit(failed === 0 ? 0 : 1)
