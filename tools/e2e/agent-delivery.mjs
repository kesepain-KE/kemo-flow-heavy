// 仅使用本次测试创建的临时工作区，不连接宿主、模型或用户资产库。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deliveryPlan, prepareTask, collectDelivery } from '../../extensions/builtin/kemo-gateway/agent/delivery.js'
import runAgent from '../../extensions/builtin/kemo-gateway/agent/cli.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kemo-delivery-'))
const log = () => {}
const unexpected = () => assert.fail('不应要求用户选择')
const named = output_file => deliveryPlan({ output_file })
const auto = deliveryPlan({ delivery: 'auto', output_file: 'old.md' })
const task = () => fs.mkdtemp(path.join(root, 'task-'))
const write = (dir, name) => fs.writeFile(path.join(dir, name), name)

try {
  assert.equal(deliveryPlan({}).mode, 'text')
  assert.equal(named('').mode, 'text')
  assert.equal(deliveryPlan({ tools: false }).mode, 'text')
  assert.equal(named('工具调研').mode, 'named')
  assert.equal(auto.name, '')
  assert.throws(() => deliveryPlan({ delivery: 'named' }), /交付文件名/)
  assert.throws(() => deliveryPlan({ delivery: 'other' }), /交付方式/)
  for (const name of ['..', 'CON .txt', 'COM1', 'a.', 'a ', 'a\nb', '/tmp/a', 'a\\b', 'a:b', '.env']) {
    assert.throws(() => named(name), /交付文件名/)
  }
  await assert.rejects(runAgent({ args: ['pi'], config: { tools: false, model: 'test', delivery: 'auto' },
    inputs: { text_in: [{ value: '任务' }] } }), /恢复原生工具/)
  const cwd = await task()
  const collect = (name, interact = unexpected) => collectDelivery(cwd, named(name), new Set(), interact, log)
  for (const ext of ['tmp', 'part', 'LOG', 'pem', 'key', 'env', 'pfx']) {
    await write(cwd, 'report.' + ext)
    await assert.rejects(collect('report'), /未找到指定文件/)
  }
  assert.equal((await collect('report.LOG')).file.file_name, 'report.LOG')
  await write(cwd, 'report.md')
  assert.equal((await collect('report')).file.file_name, 'report.md')
  await write(cwd, '工具调研.md')
  await fs.mkdir(path.join(cwd, '工具调研.pdf'))
  await fs.link(path.join(cwd, '工具调研.md'), path.join(cwd, '禁止硬链接.md'))
  await assert.rejects(collect('禁止硬链接.md'), /独立的普通文件/)
  await fs.unlink(path.join(cwd, '禁止硬链接.md'))
  assert.equal((await collect('工具调研')).file.file_name, '工具调研.md')
  await assert.rejects(collect('工具调研.txt'), /实际生成：工具调研.md/)
  await write(cwd, '工具调研.txt')
  const selected = await collect('工具调研', schema => {
    assert.deepEqual(schema.fields[0].options.map(o => o.value), ['工具调研.md', '工具调研.txt'])
    return { file: '工具调研.txt' }
  })
  assert.equal(selected.file.mime_type, 'text/plain')
  await assert.rejects(collect('工具调研', () => ({ file: '../outside' })), /未选择有效/)
  await write(cwd, '工具调研')
  assert.equal((await collect('工具调研')).file.file_name, '工具调研')
  assert.equal((await collect('工具调研.md')).file.file_name, '工具调研.md')
  assert.deepEqual(await collectDelivery(cwd, deliveryPlan({ delivery: 'text', output_file: '工具调研' }),
    new Set(), unexpected, log), {})
  console.log('PASS 旧配置、工具开关、精确匹配、唯一后缀、多候选选择与严格格式')

  const ref = { value: { asset_id: 'demo', file_name: '../../示例.MD' } }
  const context = { assets: { demo: { path: path.join(cwd, '工具调研.md') } } }
  const work = await task()
  const { references } = await prepareTask({ source: [ref], sources: [ref] }, context, work, '任务', auto)
  assert.deepEqual([...references], ['reference.md', 'reference-2.md'])
  assert.equal(await fs.readFile(path.join(work, 'reference-2.md'), 'utf8'), '工具调研.md')
  await assert.rejects(collectDelivery(work, named('reference'), references, unexpected, log), /未找到/)
  await assert.rejects(prepareTask({ source: [ref] }, context, work, '', named('reference.md')), /覆盖参考/)
  await assert.rejects(prepareTask({ source: [ref] }, {}, work, '', auto), /宿主未提供/)
  await assert.rejects(prepareTask({ sources: Array(65).fill(ref) }, context, work, '', auto), /最多接收/)
  const dir = path.join(work, 'deliverables')
  const batch = () => collectDelivery(work, auto, references, unexpected, log)
  assert.deepEqual(await batch(), {})
  await write(work, '中间文件.md')
  for (const name of ['.env', 'a.key', '~$临时.docx', 'a.tmp', 'a.log']) await write(dir, name)
  await fs.mkdir(path.join(dir, '子目录'))
  await write(path.join(dir, '子目录'), '不收集.md')
  const link = (target, dest) => fs.symlink(target, dest, process.platform === 'win32' ? 'junction' : 'dir')
  await link(cwd, path.join(dir, '链接'))
  assert.deepEqual(await batch(), {})
  for (const name of ['调研（终稿）10.md', '调研（终稿）2.md']) await write(dir, name)
  const { files } = await batch()
  assert.deepEqual(files.map(f => f.file_name), ['调研（终稿）2.md', '调研（终稿）10.md'])
  for (const f of files) assert.equal(path.resolve(root, f.staged_file), path.join(dir, f.file_name))
  for (let i = 0; i < 62; i++) await write(dir, i + '.txt')
  assert.equal((await batch()).files.length, 64)
  await write(dir, 'extra.txt')
  await assert.rejects(batch(), /超过 64/)
  const escape = await task()
  await link(cwd, path.join(escape, 'deliverables'))
  await assert.rejects(collectDelivery(escape, auto, new Set(), unexpected, log), /交付目录无效/)
  console.log('PASS 参考副本、自动收集、中文标点、排序、空目录、临时文件、链接与数量限制')
} finally {
  await fs.rm(root, { recursive: true })
}
