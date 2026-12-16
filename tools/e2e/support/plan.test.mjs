import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plan } from './plan.mjs'
import { testEnv } from './host.mjs'

test('常规 CI 与智能体任务不重不漏，独占模式测试默认走离线宿主', () => {
  const names = profile => plan([profile], { CI: 'true' }).jobs.map(j => j.name)
  const daily = names('e2e')
  const agents = names('agent')
  assert.deepEqual([...daily, ...agents].sort(), names('full'))
  assert.deepEqual(agents, ['agents-ui.mjs', 'document-golden.mjs'])
  assert.ok(names('ui').includes('acceptance-demo.mjs'))
  assert.ok(!names('full').includes('distribution-smoke.mjs'))
  assert.ok(names('e2e').includes('distribution-smoke.mjs') === false)
  assert.ok(daily.includes('gateway-exclusive-demo.mjs'))
  assert.ok(plan(['offline'], {}).jobs.every(job => job.mode === 'offline' && !job.browser))
})

test('错误筛选、CI 跳过和未授权的真实联调都必须失败', () => {
  assert.throws(() => plan(['e2e', '--filter=does-not-exist'], {}), /没有匹配/)
  assert.throws(() => plan(['full', '--filter=studio'], {}), /不能筛选/)
  assert.throws(() => plan(['full'], { KEMO_E2E_SKIP: 'agents-ui.mjs' }), /禁止跳过/)
  assert.throws(() => plan(['e2e'], { CI: 'true', KEMO_E2E_SKIP: 'asset-gc-demo.mjs' }), /禁止跳过/)
  assert.throws(() => plan(['live'], {}), /显式启用/)
  assert.throws(() => plan(['live'], { CI: 'true', KEMO_TEST_LIVE: '1', KEMO_GATEWAY_BASE_URL: 'x',
    KEMO_GATEWAY_API_KEY: 'x', KEMO_GATEWAY_PACKAGE_SHA256: 'x', KEMO_E2E_GATEWAY_MODEL: 'x' }), /显式启用/)
})

test('不向测试进程继承宿主地址、自定义密钥或预加载脚本', () => {
  const keys = ['KEMO_E2E_BASE', 'KEMO_GATEWAY_API_KEY', 'MY_PRIVATE_CREDENTIAL', 'NODE_OPTIONS']
  const old = keys.map(key => process.env[key])
  try {
    keys.forEach(key => { process.env[key] = 'sentinel' })
    for (const key of keys) assert.equal(testEnv()[key], undefined)
  } finally {
    keys.forEach((key, i) => { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i] })
  }
})
