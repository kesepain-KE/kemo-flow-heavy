import fs from 'node:fs'
import path from 'node:path'

export const sandbox = process.env.KEMO_TEST_SANDBOX
if (!sandbox) throw new Error('请使用 pnpm test:e2e --filter=套件名，由调度器创建隔离宿主')
const assigned = JSON.parse(fs.readFileSync(path.join(sandbox, 'hosts.json'), 'utf8'))
export const base = assigned.base
export const secondaryBase = assigned.secondary
for (const url of [base, secondaryBase].filter(Boolean)) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || ['8790', '8791'].includes(new URL(url).port)) {
    throw new Error('拒绝访问非测试宿主：' + url)
  }
}
if (!base && !assigned.selfHosted) throw new Error('此套件没有分配宿主')
