// 开发模式：只有 Rust 解析配置，Vite 只接收代理目标。两个进程共用一个终端。
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../../', import.meta.url))
const args = process.argv.slice(process.argv[2] === '--' ? 3 : 2)
const run = (file, argv) => execFileSync(file, argv, {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
})
const artifacts = run('cargo', ['build', '-p', 'kemo-cli', '--message-format=json-render-diagnostics'])
const binary = artifacts.trim().split('\n').map(line => JSON.parse(line))
  .find(msg => msg.target?.name === 'kemo' && msg.executable)?.executable
if (!binary) throw new Error('未找到 kemo 可执行产物')

const { server, gateway } = JSON.parse(run(binary, ['config', 'show', ...args]))
const host = server.host === '0.0.0.0' ? '127.0.0.1' : server.host === '::' ? '::1' : server.host
const target = 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + server.port
const child = spawn(binary, ['serve', ...args], { cwd: root, stdio: 'inherit', windowsHide: true })
delete process.env[gateway.api_key_env]
delete process.env.KEMO_GATEWAY_API_KEY
delete process.env.KEMO_WEB_ACCESS_TOKEN
delete process.env.KEMO_WEB_PASSWORD
process.once('exit', () => child.kill())
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit())
child.once('exit', code => process.exit(code ?? 1))
const vite = await createServer({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // 宿主的资产内容和扩展 UI 均位于 /api；/assets 由 Studio 自己提供。
  server: { proxy: { '/api': { target, changeOrigin: false } } },
})
await vite.listen()
vite.printUrls()
console.log('宿主 API:', target)
