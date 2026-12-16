'use strict'

const path = require('node:path')
const { createRequire } = require('node:module')
const runtime = createRequire(path.resolve(__dirname, '../../../../tools/agent-runtimes/package.json'))
const cols = 96
const rows = 20

// 只导出已经排版的可见字符和数值样式。OSC、剪贴板、链接和查询序列不进入事件总线。
function snapshot(term, secrets) {
  const buffer = term.buffer.active
  const lines = []
  const cell = buffer.getNullCell()
  for (let y = Math.max(0, buffer.length - 44); y < buffer.length; y++) {
    const line = buffer.getLine(y)
    const runs = []
    const width = line.translateToString(true).length
    let length = 0
    for (let x = 0; length < width && x < cols; x++) {
      line.getCell(x, cell)
      if (!cell.getWidth()) continue
      const text = cell.getChars() || ' '
      length += text.length
      const fg = cell.isFgDefault() ? -1 : cell.getFgColor() + (cell.isFgRGB() ? 256 : 0)
      const bg = cell.isBgDefault() ? -1 : cell.getBgColor() + (cell.isBgRGB() ? 256 : 0)
      const flags = (cell.isBold() ? 1 : 0) | (cell.isDim() ? 2 : 0) | (cell.isInverse() ? 4 : 0)
      const prev = runs.at(-1)
      if (prev && prev[1] === fg && prev[2] === bg && prev[3] === flags) prev[0] += text
      else runs.push([text, fg, bg, flags])
    }
    lines.push(runs)
  }
  while (lines.length && !lines.at(-1).length) lines.pop()
  // 先合并色段、软换行再脱敏；跨帧只露出密钥前缀时也不落库。
  const runs = lines.flat()
  const text = runs.map(r => r[0]).join('')
  const compact = text.replace(/\s/g, '')
  let safe = compact
  for (const secret of secrets.filter(Boolean)) {
    const key = secret.replace(/\s/g, '')
    if (!key) continue
    safe = safe.replaceAll(key, '*'.repeat(key.length))
    // 当前光标后通常还有状态栏；也遮住尚未打印完整的长密钥。
    if (key.length >= 12 && safe.includes(key.slice(0, 8))) {
      const chars = safe.split('')
      for (let i = safe.indexOf(key.slice(0, 8)); i !== -1; i = safe.indexOf(key.slice(0, 8), i + 8)) {
        for (let n = 0; n < key.length && safe[i + n] === key[n]; n++) chars[i + n] = '*'
      }
      safe = chars.join('')
    }
  }
  if (safe !== compact) {
    let pos = 0
    for (const run of runs) run[0] = run[0].replace(/\S/g, () => safe[pos++])
  }
  return lines
}

function openScreen(log, secrets, mode) {
  const { Terminal } = runtime('@xterm/headless')
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 24, convertEol: mode === 'pipe' })
  let dirty = false
  let previous = ''
  // 短任务每 400ms 采样；长任务以 3 KiB/s 补充额度，避免用尽后整段失去画面。
  let budget = 256 * 1024
  let last = Date.now()
  function publish(final) {
    if (!dirty) return
    const now = Date.now()
    budget = Math.min(256 * 1024, budget + (now - last) * 3)
    last = now
    if (!final && budget <= 0) return
    dirty = false
    const lines = snapshot(term, secrets)
    if (!lines.length) return
    let encoded = JSON.stringify(lines)
    if (Buffer.byteLength(encoded) > 64 * 1024) {
      for (const line of lines) line.splice(0, line.length, [line.map(r => r[0]).join(''), -1, -1, 0])
      encoded = JSON.stringify(lines)
    }
    if (encoded === previous || Buffer.byteLength(encoded) > 64 * 1024) return
    previous = encoded
    budget -= Buffer.byteLength(encoded)
    log('info', '智能体终端画面', { kind: 'agent.terminal', mode, lines })
  }
  const timer = setInterval(() => publish(false), 400)
  return {
    term,
    write(data, done) { term.write(data, () => { dirty = true; done?.() }) },
    async close() {
      clearInterval(timer)
      await new Promise(resolve => term.write('', resolve))
      publish(true)
      term.dispose()
    },
  }
}

async function runTerminal({ file, args, env }, cwd, bridge, log, apiKey, signal, stopTree) {
  const pty = runtime('node-pty')
  const screen = openScreen(log, [bridge.token, apiKey], 'pty')
  let child
  let closed = false
  let stopping = false
  let startTimer
  let killTimer
  let settleTimer
  const exit = Promise.withResolvers()
  const stop = () => {
    if (closed || stopping) return
    stopping = true
    if (process.platform !== 'win32' && child.pid > 0) return stopTree(child)
    // ConPTY 自己清理控制台进程。不要同时 taskkill 和关闭同一 PTY。
    // 启动即取消时，kill 可能等首帧才执行；若进程一直没有输出，用已连接的 PID 兜底。
    if (process.platform === 'win32') {
      killTimer = setTimeout(() => { if (!closed && child.pid > 0) stopTree(child) }, 1250)
    }
    try { child.kill() } catch { /* 子进程已退出 */ }
  }
  try {
    signal.throwIfAborted()
    child = pty.spawn(file, [...args, bridge.prompt], { cwd, env, cols, rows, name: env.TERM })
    const outcome = Promise.withResolvers()
    child.onExit(({ exitCode }) => {
      closed = true
      exit.resolve()
      if (!stopping) outcome.reject(new Error('智能体终端提前退出，状态码 ' + exitCode))
    })
    let queued = 0
    child.onData(data => {
      if (stopping) return
      queued += data.length
      if (queued > 512 * 1024) child.pause()
      screen.write(data, () => {
        queued -= data.length
        if (!closed && !stopping && queued < 128 * 1024) child.resume()
      })
    })
    screen.term.onData(data => {
      // 仅允许终端模拟器回答设备属性和光标位置，不接收任何浏览器输入。
      if (!stopping && !closed && /^\x1b\[[0-9;?]+[Rc]$/.test(data)) child.write(data)
    })
    const abort = () => { stop(); outcome.reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    startTimer = setTimeout(() => {
      if (!bridge.started) outcome.reject(new Error('CLI 未提交任务，请查看终端中的启动或授权提示'))
    }, 30000)
    // TUI 不会在一轮结束时退出。完成以网关终态为准，只留短暂时间让 CLI 绘制最后一屏。
    bridge.finished.then(text => {
      if (closed || stopping) return
      settleTimer = setTimeout(() => {
        if (bridge.error) outcome.reject(bridge.error)
        else if (!text?.trim()) outcome.reject(new Error('智能体未返回文本'))
        else if (Buffer.byteLength(text) > 4 * 1024 * 1024) outcome.reject(new Error('智能体结果超过 4 MiB'))
        else outcome.resolve(text.trim().replaceAll(bridge.token, '[redacted]'))
      }, 850)
    })
    try { return await outcome.promise }
    finally { signal.removeEventListener('abort', abort) }
  } finally {
    clearTimeout(startTimer)
    clearTimeout(settleTimer)
    if (child) stop()
    await screen.close()
    if (child && !closed) await Promise.race([exit.promise, new Promise(resolve => setTimeout(resolve, 1600).unref())])
    clearTimeout(killTimer)
  }
}

module.exports = { openScreen, runTerminal }
