// 可选的用户主动安装：不分发第三方 CLI，不使用全局 npm 或执行依赖的生命周期脚本。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const target = path.join(import.meta.dirname, 'agent-runtimes')
const modules = path.join(target, 'node_modules')
const hash = data => createHash('sha512').update(data).digest('base64')
const lock = fs.readFileSync(path.join(target, 'package-lock.json'))
if (fs.existsSync(modules)) {
  const marker = path.join(modules, '.kemo-lock')
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === hash(lock)) {
    console.log('智能体运行器已安装。')
    process.exit(0)
  }
  throw Error('检测到其他版本。请先退出宿主并将原运行器目录移到包外备份：' + modules)
}
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'kemo-npm-'))
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32/tar.exe') : 'tar'
console.log('下载并校验 npm，随后按锁文件安装 Pi、Claude Code、DSH 和 Codex…')
const res = await fetch('https://registry.npmjs.org/npm/-/npm-11.6.2.tgz', { redirect: 'error', signal: AbortSignal.timeout(60000) })
if (!res.ok) throw Error('npm 下载失败：' + res.status)
const data = Buffer.from(await res.arrayBuffer())
if (hash(data) !== '7iKzNfy8lWYs3zq4oFPa8EXZz5xt9gQNKJZau3B1ErLBb6bF7sBJ00x09485DOvRT2l5Gerbl3VlZNT57MxJVA==') throw Error('npm 校验失败')
execFileSync(tar, ['-xzf', '-', '-C', cache], { input: data, windowsHide: true })
const stage = fs.mkdtempSync(path.join(target, '.install-'))
for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(target, file), path.join(stage, file))
const env = { ...process.env, PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH }
for (const name of Object.keys(env)) if (/^(KEMO_|NODE_OPTIONS$|NODE_PATH$|NPM_CONFIG_)/i.test(name)) delete env[name]
execFileSync(process.execPath, [path.join(cache, 'package/bin/npm-cli.js'), 'ci', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund'],
  { cwd: stage, env, stdio: 'inherit', timeout: 600000, windowsHide: true })
const ready = path.join(stage, 'node_modules')
fs.writeFileSync(path.join(ready, '.kemo-lock'), hash(lock))
fs.renameSync(ready, modules)
console.log('智能体运行器已安装，请重新启动工作台。')
