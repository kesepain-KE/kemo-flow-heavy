// 发行包不复制整个仓库。桌面安装器、便携包和服务器共用同一份运行资源白名单。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
process.chdir(root)
const win = process.platform === 'win32'
const ext = win ? '.exe' : ''
const system = win ? 'windows' : 'linux'
const [action, arg] = process.argv.slice(2)
const { version } = JSON.parse(fs.readFileSync('version.json'))
const prefix = 'kemo-flow-heavy-' + version
const desktop = 'apps/desktop'
const cli = path.resolve(process.env.CARGO_TARGET_DIR || 'target', 'release/kemo' + ext)
const node = 'runtime/node' + ext
const dist = 'apps/studio/dist'
const output = path.resolve(process.env.KEMO_DIST_DIR || 'target/deliveries')
const manifest = JSON.parse(fs.readFileSync(desktop + '/tauri.conf.json'))
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const run = (exe, args, opts = {}) => execFileSync(exe, args, { windowsHide: true, encoding: 'utf8', ...opts }).trim()
const versionOf = file => fs.readFileSync(file, 'utf8').match(/^version\s*=\s*"(.+)"/m)?.[1]
if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw Error('version.json 必须指定正式版本号 x.y.z')
}
for (const file of ['package.json', 'apps/studio/package.json', 'packages/client/package.json', 'tools/e2e/package.json',
  desktop + '/tauri.conf.json', 'Cargo.toml', desktop + '/Cargo.toml']) {
  const actual = file.endsWith('.toml') ? versionOf(file) : JSON.parse(fs.readFileSync(file)).version
  if (actual !== version) throw Error(file + ' 版本 ' + actual + ' 与 version.json 的 ' + version + ' 不一致')
}
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== 'v' + version) throw Error('版本标签与软件版本不一致')
if (action === 'check-version') {
  console.log('KEMO-FLOW-HEAVY v' + version)
  process.exit(0)
}
if (process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform)) throw Error('发行包仅支持 Windows / Linux x64')
fs.mkdirSync(output, { recursive: true })

function copy(from, to) {
  if (!fs.lstatSync(from).isFile()) throw Error('只允许普通文件：' + from)
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
}

function stage(dir) {
  if (Number(process.versions.node.split('.')[0]) !== 24) throw Error('请使用 Node.js 24 x64 制作发行包')
  const license = ['LICENSE', '../LICENSE'].map(p => path.resolve(path.dirname(process.execPath), p))
    .find(p => fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('Node.js'))
  if (!license) throw Error('找不到 Node.js 发行版 LICENSE，请使用官方 Node.js 24 发行版')
  if (run(cli, ['--version']) !== 'kemo ' + version) throw Error('CLI 版本与 version.json 不一致，请重新构建')
  copy('version.json', path.join(dir, 'version.json'))
  copy(process.execPath, path.join(dir, node))
  copy(license, path.join(dir, 'runtime/Node-LICENSE.txt'))
  function tree(folder, depth, allowed) {
    if (depth < 0 || !fs.lstatSync(folder).isDirectory()) throw Error('异常资源目录：' + folder)
    for (const e of fs.readdirSync(folder, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      const file = folder + '/' + e.name
      if (e.isDirectory()) tree(file, depth - 1, allowed)
      else if (allowed.test(e.name)) copy(file, path.join(dir, file))
      else throw Error('未登记的发行资源：' + file)
    }
  }
  tree(dist, 3, /\.(js|html|css|svg|ico|txt|woff2?|wasm)$/)
  tree('schemas/v1', 0, /\.schema\.json$/)
  for (const name of ['document-tools', 'json-tools', 'kemo-gateway', 'media-tools', 'text-tools']) {
    tree('extensions/builtin/' + name, 4, /^(kemo\.manifest\.json|pipeline\.json|.+\.(js|html|css))$/)
  }
  for (const name of ['package.json', 'package-lock.json']) {
    const file = 'tools/agent-runtimes/' + name
    copy(file, path.join(dir, file))
  }
  copy('deploy/install-agents.mjs', path.join(dir, 'tools/install-agents.mjs'))
  const launcher = win ? 'install-agents.cmd' : 'install-agents.sh'
  copy('deploy/' + launcher, path.join(dir, launcher))
  if (!win) fs.chmodSync(path.join(dir, launcher), 0o755)
  const digest = run(cli, ['gateway', 'digest', '--repo-root', dir])
  if (!/^[0-9a-f]{64}$/.test(digest) || digest !== run(cli, ['gateway', 'digest', '--repo-root', root])) throw Error('网关资源不完整')
  return digest
}

function archive(dir, name) {
  const file = path.join(output, prefix + '-' + name + (win ? '.zip' : '.tar.gz'))
  const tmp = file + '.' + process.pid + (win ? '.zip' : '.tar.gz')
  run('tar', [win ? '-acf' : '-czf', tmp, '-C', dir, '.'])
  fs.renameSync(tmp, file)
  console.log(file)
}

if (action === 'desktop-stage' && win) {
  fs.mkdirSync(path.resolve(desktop, 'target'), { recursive: true })
  const temp = fs.mkdtempSync(path.resolve(desktop, 'target/bundle-'))
  const dir = path.join(temp, 'payload')
  const digest = stage(dir)
  const source = path.relative(desktop, dir).replaceAll('\\', '/')
  const config = path.join(temp, 'resources.json')
  fs.writeFileSync(config, JSON.stringify({ bundle: { resources: { [source]: '.' } } }))
  console.log(JSON.stringify({ config, digest, dir }))
} else if (action === 'desktop-finish' && win) {
  const installer = desktop + '/target/release/bundle/nsis/' + manifest.productName + '_' + version + '_x64-setup.exe'
  fs.copyFileSync(installer, path.join(output, prefix + '-windows-x64-setup.exe'))
  copy(desktop + '/target/release/kemo-desktop.exe', path.join(arg, 'kemo-desktop.exe'))
  const loader = desktop + '/target/release/WebView2Loader.dll'
  if (fs.existsSync(loader)) copy(loader, path.join(arg, 'WebView2Loader.dll'))
  // 部署绑定必须在用户解压后按需生成，不把机器路径或快捷方式打进发行包。
  copy('deploy/bind-existing.ps1', path.join(arg, 'bind-existing.ps1'))
  archive(arg, 'windows-x64-portable')
} else if (action === 'server') {
  const dir = fs.mkdtempSync(path.resolve('target/server-'))
  const digest = stage(dir)
  copy(cli, path.join(dir, 'bin/kemo' + ext))
  copy('deploy/' + (win ? 'windows-host.ps1' : 'kemo-flow.service'), path.join(dir, win ? 'windows-host.ps1' : 'kemo-flow.service'))
  copy('docs/KEMO-DISTRIBUTION.md', path.join(dir, 'README.md'))
  const launcher = win ? 'serve.cmd' : 'serve.sh'
  copy('deploy/' + launcher, path.join(dir, launcher))
  if (!win) fs.chmodSync(path.join(dir, launcher), 0o755)
  fs.mkdirSync(path.join(dir, 'config'))
  copy('config/kemo.example.toml', path.join(dir, 'config/kemo.example.toml'))
  fs.writeFileSync(path.join(dir, 'config/kemo.toml'), [
    '[server]', 'host = "127.0.0.1"', 'port = 8790', '',
    '[gateway]', 'only = true', 'package_sha256 = "' + digest + '"', '',
    '[runtime]', 'node_bin = "' + node + '"', '',
  ].join('\n'))
  archive(dir, 'server-' + system + '-x64')
} else if (action === 'checksums') {
  const files = ['windows-x64-setup.exe', 'windows-x64-portable.zip', 'server-windows-x64.zip', 'server-linux-x64.tar.gz']
    .map(name => prefix + '-' + name).sort()
  if (fs.readdirSync(output).some(file => !files.includes(file) && file !== 'SHA256SUMS.txt')) throw Error('发行目录含意外文件')
  const sums = files.map(name => hash(path.join(output, name)) + '  ' + name)
  fs.writeFileSync(path.join(output, 'SHA256SUMS.txt'), sums.join('\n') + '\n')
} else throw Error('未知的打包入口：' + action)
