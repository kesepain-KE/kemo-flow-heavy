// 本地组件包导入、执行、依赖失效和可恢复卸载。
import fs from 'node:fs'
import process from 'node:process'

import { base as BASE } from './support/base.mjs'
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
  const files = ['kemo.manifest.json', 'runner.js', 'modules/greet.js'].map(path => ({
    path, base64: fs.readFileSync(new URL('./fixtures/hello-kemo/' + path, import.meta.url)).toString('base64'),
  }))
  const upload = { packages: [{ files }] }
  const plan = await api('POST', '/packages/plan', upload)
  check('预览显示包名、真实声明权限与摘要', plan.install[0].package_id === PACKAGE &&
    plan.install[0].permissions.includes('process.spawn') && /^[a-f0-9]{64}$/.test(plan.install[0].sha256))
  const absent = async () => !(await api('GET', '/extensions')).extensions.packages.some(item => item.id === PACKAGE)
  check('预览未安装', await absent())
  for (const path of ['../outside', 'D:/outside', 'runner.js:secret', 'RUNNER.js', '.env']) {
    const resp = await request('POST', '/packages/plan', { packages: [{ files: [...files, { path, base64: '' }] }] })
    check('拒绝非法路径或重名：' + path, resp.status === 422)
  }
  check('不接受宿主路径', (await request('POST', '/packages/plan', { path: '.', packages: [] })).status === 422)
  check('单包也必须确认', (await request('POST', '/packages/install', upload)).status === 409)
  const confirmed = { ...upload, confirmation: plan.install }
  const changed = structuredClone(confirmed)
  changed.packages[0].files[1].base64 = Buffer.from('changed').toString('base64')
  check('清单不变、脚本变更需要重新确认', (await request('POST', '/packages/install', changed)).status === 409)
  check('失败不发布', await absent())
  const installed = await api('POST', '/packages/install', confirmed)
  check('安装返回成功', installed.installed === true && installed.package_id === PACKAGE, installed.package_id)
  const packages = installed.extensions?.packages ?? []
  const packageInfo = packages.find((item) => item.id === PACKAGE)
  check('扩展快照包含新包', Boolean(packageInfo), packageInfo?.id ?? 'missing')
  check('来源标记为 user', packageInfo?.source === 'user', packageInfo?.source ?? '')
  const modules = installed.extensions?.modules ?? []
  check('注册模块 greet 可用', modules.some((module) => module.ref === GREET_REF), GREET_REF)

  // 3. 重复安装被拒绝
  const duplicate = await request('POST', '/packages/install', confirmed)
  check('重复安装被拒绝', duplicate.status === 409, `${duplicate.status} ${duplicate.text.slice(0, 120)}`)

  // 4. 用包内模块建工作流并运行
  const created = await api('POST', '/workflows', {
    name: '本地包导入演示',
    description: 'local package demo',
  })
  workflowId = created.workflow.id
  console.log(`workflow: ${workflowId}`)
  const document = {
    schema_version: 1,
    id: workflowId,
    name: '本地包导入演示',
    description: 'local package demo',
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
        label: '问候（本地包）',
        position: { x: 260, y: 0 },
        config: {},
        module: GREET_REF,
      },
      {
        id: 'report',
        type: 'module',
        label: '报告',
        position: { x: 520, y: 0 },
        config: { title: '本地问候' },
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
  const uninstalled = await api('POST', '/packages/uninstall', { package_id: PACKAGE })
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
  const builtin = await request('POST', '/packages/uninstall', { package_id: 'kemo.builtin.text-tools' })
  check(
    '内置包不可卸载',
    builtin.status >= 400 && builtin.status < 500,
    `${builtin.status} ${builtin.text.slice(0, 120)}`,
  )

  check('卸载后快照不再包含用户包', await absent())
  check('卸载保留可恢复目录', fs.existsSync(uninstalled.recovery_path))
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
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} packages-demo（失败 ${failed} 项）`)
process.exit(failed === 0 ? 0 : 1)
