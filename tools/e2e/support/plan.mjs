import fs from 'node:fs'
import path from 'node:path'

// 发行包验收由打包工作流显式传入 mode 和包路径，不能作为无参调度套件运行。
const standalone = ['run-all.mjs', 'distribution-smoke.mjs']
const suites = fs.readdirSync(path.resolve(import.meta.dirname, '..'))
  .filter(name => name.endsWith('.mjs') && !standalone.includes(name)).sort()
const offline = ['agent-protocol.mjs', 'agent-delivery.mjs', 'document-tools.mjs']
const ui = name => name.endsWith('-ui.mjs') || ['studio.mjs', 'ui-bridge.mjs', 'acceptance-demo.mjs'].includes(name)
const agent = name => ['agents-ui.mjs', 'document-golden.mjs'].includes(name)
const exclusive = 'gateway-exclusive-demo.mjs'
const profiles = {
  offline: name => offline.includes(name),
  contract: name => ['registry-ui.mjs', 'packages-demo.mjs', 'ui-bridge.mjs', 'agent-protocol.mjs'].includes(name),
  integration: name => !ui(name) && !agent(name) && !offline.includes(name),
  recovery: name => /host-boundaries|unknown-outcome|reliability|checkpoint|recovery|restart|retry|resident|scheduling/.test(name),
  ui: name => ui(name) && !agent(name),
  agent,
  e2e: name => !agent(name),
  full: () => true,
  crash: name => ['recovery.mjs', 'restart-ui.mjs'].includes(name),
  live: name => name === exclusive,
}

export function plan(args, env) {
  const profile = args.shift() || 'e2e'
  if (!Object.hasOwn(profiles, profile) || args.length > 1 || args.some(a => !a.startsWith('--filter='))) {
    throw new Error('未知测试参数：' + [profile, ...args].join(' '))
  }
  const filter = args[0]?.slice('--filter='.length) || ''
  if (filter && profile === 'full') throw new Error('完整验收不能筛选；请改用 test:e2e 或 test:agent')
  const selected = suites.filter(name => profiles[profile](name) && name.includes(filter))
  const skipped = (env.KEMO_E2E_SKIP ?? '').split(',').map(v => v.trim()).filter(Boolean)
  if (skipped.some(name => !selected.includes(name))) throw new Error('跳过列表含未知或未选中的套件')
  if (skipped.length && (env.CI || profile === 'full')) throw new Error('完整验收或 CI 禁止跳过套件')
  if (profile === 'live' && (env.CI || env.KEMO_TEST_LIVE !== '1' || !env.KEMO_GATEWAY_BASE_URL ||
      !env.KEMO_GATEWAY_API_KEY || !env.KEMO_E2E_GATEWAY_MODEL || !env.KEMO_GATEWAY_PACKAGE_SHA256)) {
    throw new Error('真实联调仅允许本地显式启用，请核对测试文档中的授权、地址、密钥、摘要和模型')
  }
  const jobs = selected.filter(name => !skipped.includes(name)).map(name => ({
    name, browser: ui(name) || name === 'agents-ui.mjs',
    mode: offline.includes(name) ? 'offline' : ['checkpoint-loop.mjs', 'host-boundaries.mjs', 'unknown-outcome.mjs', 'auth-ui.mjs', 'registry-ui.mjs', 'recovery.mjs', 'restart-ui.mjs', 'document-golden.mjs'].includes(name)
      ? 'self' : name === exclusive ? 'enforced' : 'host',
  }))
  if (!jobs.length) throw new Error('没有匹配的测试套件：' + profile + ' ' + filter)
  return { profile, filter, skipped, jobs }
}
