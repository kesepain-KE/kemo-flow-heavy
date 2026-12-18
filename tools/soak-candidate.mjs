// 单机候选指纹，不是签名。长测只核对现存文件，不在两轮之间重新构建。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { root, target, exe } from './e2e/support/host.mjs'

const release = path.join(target, 'release', path.basename(exe))
const args = ['build', '--locked', '--release', '-p', 'kemo-cli']
const hash = data => createHash('sha256').update(data).digest('hex')
const read = name => fs.readFileSync(path.resolve(root, name))
const run = (name, ...argv) => execFileSync(name, argv, { cwd: root, encoding: 'utf8', windowsHide: true }).trim()

function fingerprint() {
  const files = new Set(run('git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'Cargo.toml', 'Cargo.lock', '.cargo/config.toml', 'crates', 'schemas/v1', 'apps/studio', 'packages',
    'version.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tools/agent-runtimes/package*.json',
    'tools/soak*.mjs', 'tools/maintenance.py', 'tools/e2e/support').split('\0').filter(Boolean))
  function collect(dir, depth) {
    assert.ok(depth >= 0 && fs.lstatSync(path.join(root, dir)).isDirectory(), dir)
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const name = dir + '/' + entry.name
      if (entry.isDirectory()) collect(name, depth - 1)
      else {
        assert.ok(entry.isFile(), name)
        files.add(name)
      }
    }
  }
  collect('extensions/builtin', 6)
  collect('apps/studio/dist', 4)
  const pi = 'tools/agent-runtimes/node_modules/@earendil-works/pi-coding-agent'
  files.add(pi + '/dist/bundle/cli.js')
  files.add(pi + '/package.json')
  for (const required of ['apps/studio/dist/index.html', 'version.json', 'Cargo.lock', 'pnpm-lock.yaml',
    'tools/agent-runtimes/package-lock.json', 'tools/soak.mjs', 'tools/soak-candidate.mjs']) {
    assert.ok(files.has(required), '缺少候选文件：' + required)
  }
  return {
    format: 1, baseline: run('git', 'rev-parse', 'HEAD'), system: [os.platform(), os.release(), os.arch()],
    rust: run('rustc', '-vV'), cargo: run('cargo', '-V'), build: ['cargo', ...args],
    node: process.version, node_sha256: hash(read(process.execPath)), pi: JSON.parse(read(pi + '/package.json')).version,
    cli_sha256: hash(read(release)),
    files: Object.fromEntries([...files].sort().map(name => [name, hash(read(name))])),
  }
}

export function freeze(file) {
  assert.ok(file && !fs.existsSync(file), '请指定新的候选清单路径')
  execFileSync('cargo', args, { cwd: root, env: { ...process.env, CARGO_TARGET_DIR: target }, stdio: 'inherit' })
  const manifest = JSON.stringify(fingerprint(), null, 2) + '\n'
  fs.writeFileSync(file, manifest, { flag: 'wx' })
  console.log('release candidate SHA-256:', hash(manifest))
}

export function candidate(file) {
  const manifest = fs.readFileSync(file)
  const id = hash(manifest)
  const verify = () => {
    assert.equal(hash(fs.readFileSync(file)), id, '候选清单已改变')
    assert.equal(hash(JSON.stringify(fingerprint(), null, 2) + '\n'), id, '候选不匹配，请重新冻结并从头验收')
  }
  verify()
  return { executable: release, id, verify }
}
