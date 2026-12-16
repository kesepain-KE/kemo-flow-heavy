'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { openScreen, runTerminal } = require('./terminal')
const { startBridge } = require('./bridge')
const { deliveryPlan, prepareTask, collectDelivery } = require('./delivery')
const { gatewayConnection } = require('../lib/kemo-gateway-http')
const { assertModelInCatalog } = require('./gateway-chat')

const root = path.resolve(__dirname, '../../../../tools/agent-runtimes/node_modules')
const win = process.platform === 'win32'
const platform = process.platform + '-' + process.arch
const suffix = win ? '.exe' : ''

async function launchSpec(id, dir, { url, token, prompt }, native, cwd) {
  // 不继承用户的云端密钥、启动钩子、代理、CLI 配置或全局会话。
  const env = { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, TEMP: dir, TMP: dir,
    TMPDIR: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, NO_COLOR: '1', CI: '1' }
  for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG', 'ProgramFiles']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (prompt) {
    delete env.CI
    delete env.NO_COLOR
    Object.assign(env, { TERM: 'xterm-256color', COLORTERM: 'truecolor' })
  }
  const spec = (file, args, extra) => ({ file, args, env: { ...env, ...extra } })
  switch (id) {
    case 'pi':
      await fs.writeFile(path.join(dir, 'models.json'), JSON.stringify({ providers: { kemo: {
        baseUrl: url, api: 'anthropic-messages', apiKey: '$KEMO_BRIDGE_TOKEN', models: [{ id: 'kemo-agent' }],
      } } }))
      return spec(process.execPath, [path.join(root, '@earendil-works/pi-coding-agent/dist/bundle/cli.js'),
        '--offline', '--no-session', '--no-approve', ...(native ? [] : ['--no-tools', '--no-extensions', '--no-skills']),
        '--provider', 'kemo', '--model', 'kemo-agent', ...(prompt ? [] : ['-p'])],
      { PI_CODING_AGENT_DIR: dir, KEMO_BRIDGE_TOKEN: token })
    case 'claude-code':
      if (prompt) {
        // 仅在用户同意后，在一次性配置中信任本次新建任务目录，不信任父仓库。
        await fs.writeFile(path.join(dir, '.claude.json'), JSON.stringify({
          hasCompletedOnboarding: true, theme: 'dark',
          projects: { [cwd.split(path.sep).join('/')]: { hasTrustDialogAccepted: true } },
          customApiKeyResponses: { approved: [token.slice(-20)] },
        }))
      }
      return spec(path.join(root, '@anthropic-ai/claude-code-' + platform, 'claude' + suffix),
        [...(prompt ? [] : ['-p', '--no-session-persistence', '--output-format', 'text']), '--setting-sources', 'user', '--strict-mcp-config',
          ...(native ? ['--permission-mode', 'acceptEdits'] : ['--bare', '--tools', '', '--disable-slash-commands']),
          '--model', 'claude-sonnet-4-6'],
        { CLAUDE_CONFIG_DIR: dir, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: token,
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_SUGGESTIONS: '1',
          ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' })
    case 'dsh':
      await fs.writeFile(path.join(dir, 'task.yml'), JSON.stringify([
        { id: 'session-title-llm', disabled: true }, { id: 'agent-instructions', disabled: true },
      ]))
      return spec(process.execPath, [path.join(root, '@deepseek-ai/dsh/lib/bin.js'),
        'headless', '--patch', path.join(dir, 'task.yml'), '-'],
      { DSH_HOME: dir, DEEPSEEK_BASE_URL: url, DEEPSEEK_API_KEY: token })
    case 'codex': {
      if (prompt) {
        await fs.writeFile(path.join(dir, 'config.toml'),
          'project_root_markers = []\n[projects.' + JSON.stringify(cwd) + ']\ntrust_level = "trusted"\n')
      }
      const os = { win32: 'pc-windows-msvc', darwin: 'apple-darwin', linux: 'unknown-linux-musl' }[process.platform]
      const triple = (process.arch === 'arm64' ? 'aarch64-' : 'x86_64-') + os
      return spec(path.join(root, '@openai/codex-' + platform, 'vendor', triple, 'bin', 'codex' + suffix),
        [...(prompt ? ['--no-alt-screen', '-c', 'check_for_update_on_startup=false']
          : ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check']),
          '--sandbox', native ? 'workspace-write' : 'read-only',
          ...(native && win ? ['-c', 'windows.sandbox="unelevated"'] : []),
          '-c', 'model_provider="kemo"', '-c', 'model_providers.kemo.name="KEMO"',
          '-c', 'model_providers.kemo.base_url="' + url + '/v1"', '-c', 'model_providers.kemo.wire_api="responses"',
          '-c', 'model_providers.kemo.env_key="KEMO_BRIDGE_TOKEN"', '-c', 'model_providers.kemo.request_max_retries=0',
          '-c', 'model_providers.kemo.stream_max_retries=0',
          ...(native ? [] : ['-c', 'features.shell_tool=false', '-c', 'web_search="disabled"']),
          '-m', 'kemo-agent', ...(prompt ? [] : ['-'])],
        { CODEX_HOME: dir, KEMO_BRIDGE_TOKEN: token })
    }
    default: throw new Error('智能体运行器未注册')
  }
}

// Windows 取消时先结束子树，避免只杀 CLI 留下 Shell；POSIX 使用独立进程组。
function stopTree(child) {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return
  if (win) {
    const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 550 })
    if (result.status !== 0) child.kill()
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
  }
}

async function invoke(id, home, cwd, bridge, native, input, signal, log, apiKey) {
  const { file, args, env } = await launchSpec(id, home, bridge, native, cwd)
  try { await fs.access(file === process.execPath ? args[0] : file) }
  catch { throw new Error('本机没有安装 ' + id + '，请运行安装目录的 install-agents.cmd 或 install-agents.sh；源码版使用 pnpm agents:install') }
  signal.throwIfAborted()
  if (bridge.prompt) return runTerminal({ file, args, env }, cwd, bridge, log, apiKey, signal, stopTree)
  const screen = openScreen(log, [bridge.token, apiKey], 'pipe')
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, env, detached: !win, shell: false })
    const stop = () => stopTree(child)
    signal.addEventListener('abort', stop, { once: true })
    let failure
    const chunks = []
    let bytes = 0
    child.on('error', err => { failure = err })
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        failure = new Error('智能体结果超过 4 MiB')
        stop()
      } else { chunks.push(chunk); screen.write(chunk) }
    })
    child.stderr.resume()
    child.stdin.on('error', err => { if (err.code !== 'EPIPE') failure = err })
    child.on('close', async code => {
      await screen.close()
      signal.removeEventListener('abort', stop)
      if (signal.aborted) return reject(signal.reason)
      if (bridge.error) return reject(bridge.error)
      if (failure) return reject(failure)
      if (code !== 0) return reject(new Error(id + ' 运行器退出，状态码 ' + code))
      const output = Buffer.concat(chunks).toString('utf8').trim()
      if (!output) return reject(new Error(id + ' 未返回文本'))
      resolve(output.replaceAll(bridge.token, '[redacted]'))
    })
    child.stdin.end(input)
  })
}

// 仅去除普通盘符的扩展长度前缀，供 DSH 的 ESM 插件解析使用。
function localPath(value) {
  return win && /^\\\\\?\\[A-Za-z]:\\/.test(value) ? value.slice(4) : value
}

module.exports = async function runAgent({ inputs, config, context, log, args, signal, interact, outputsContract = [] }) {
  const id = args.at(-1)
  const model = typeof config.model === 'string' && config.model.trim()
  const input = inputs?.text_in?.[0]?.value
  const plan = deliveryPlan(config)
  plan.requireFiles = outputsContract.some(port => port.id === 'files' && port.required)
  const native = config.tools !== false
  if (!model) throw new Error('请先选择智能体模型')
  if (typeof input !== 'string' || !input.trim()) throw new Error('请连接非空文本任务')
  if (!native && (plan.mode !== 'text' || inputs.source?.length || inputs.sources?.length)) throw new Error('文件任务需要先恢复原生工具')
  const { baseUrl, apiKey, enforced } = gatewayConnection(context, {})
  if (enforced) await assertModelInCatalog(model, baseUrl, apiKey, log)
  if (native) {
    const displayName = { pi: 'Pi', 'claude-code': 'Claude Code', dsh: 'DSH', codex: 'Codex' }[id]
    const decision = await interact({
      title: '允许 ' + displayName + ' 使用本机工具？',
      description: '本次节点将信任新建的任务目录，可通过原生工具读写文件、执行命令或联网。终端画面会保存到运行历史。独立工作目录不是系统沙箱，请只授权可信任务和网关。',
      fields: [{ id: 'native', type: 'approve_reject', label: '授权仅对本次节点执行有效',
        approve_label: '允许本次执行', reject_label: '拒绝并停止' }],
      allow_cancel: true,
    })
    if (decision?.approved !== true) throw new Error('本次智能体工具授权被拒绝')
  }
  signal.throwIfAborted()
  const temp = localPath(context.temp_dir)
  const cwd = await fs.mkdtemp(path.join(localPath(context.output_dir), 'task-'))
  const home = await fs.mkdtemp(path.join(temp, 'agent-'))
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const remaining = (context.deadline_epoch_ms || (Date.now() + 600000)) - Date.now() - 600
  const timer = setTimeout(() => controller.abort(new Error('智能体运行超时')), Math.max(1, Math.min(remaining, 600000)))
  try {
    signal.throwIfAborted()
    const { task, references } = await prepareTask(inputs, context, cwd, input, plan)
    log('info', '启动智能体 ' + id + ' · ' + model,
      { kind: 'agent.started', agent: id, native, workspace: path.basename(cwd) })
    const bridge = await startBridge({
      base_url: baseUrl, api_key: apiKey, model, system: config.system, reasoning_effort: config.reasoning_effort,
      timeout_seconds: 300, native, terminal: native && id !== 'dsh' ? task : null,
    }, log, controller.signal)
    const result = await invoke(id, home, cwd, bridge, native, task, controller.signal, log, apiKey)
    bridge.verify()
    // 智能体已退出，文件选择不应继续开放模型桥，也不应触发第二次推理。
    abort()
    log('info', '智能体执行完成 · ' + id, { kind: 'agent.completed', agent: id })
    const outputs = { text: apiKey ? result.replaceAll(apiKey, '[redacted]') : result }
    try {
      Object.assign(outputs, await collectDelivery(cwd, plan, references, interact, log))
    } catch (error) {
      throw Object.assign(new Error('智能体已完成，文件验收失败：' + error.message), { code: 'INVALID_OUTPUT' })
    }
    return outputs
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    abort()
    // 仅清理本次生成的临时配置，不删除任务文件。
    if (path.dirname(home) === path.resolve(temp) && path.basename(home).startsWith('agent-')) {
      await fs.rm(home, { recursive: true, maxRetries: 3 }).catch(() => log('warn', '未能清理智能体临时会话'))
    }
  }
}
