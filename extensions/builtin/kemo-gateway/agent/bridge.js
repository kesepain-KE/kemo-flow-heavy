'use strict'

const http = require('node:http')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { gatewayAgentTurn } = require('../lib/kemo-gateway-http')
const { prepareTurn, resolveCalls } = require('./protocol')
const { createReply } = require('./reply')

// 仅响应网关明确的能力拒绝；一旦收到增量就不能重试，避免重复推理或执行。
async function infer(request, turn, res, onDelta, warn) {
  for (;;) {
    try {
      return await gatewayAgentTurn(request, turn, onDelta)
    } catch (cause) {
      if (res.headersSent || request.signal.aborted || !(cause.status >= 400 && cause.status < 500)) throw cause
      if (onDelta && cause.code === 'STREAMING_UNSUPPORTED') {
        warn('warn', '当前模型不支持流式响应，改用完整响应')
        onDelta = undefined
      } else if (turn.parallel_tool_calls && cause.code === 'PARALLEL_TOOLS_UNSUPPORTED') {
        warn('warn', '当前模型不支持并行工具，改用串行调用')
        turn.parallel_tool_calls = false
      } else throw cause
    }
  }
}

async function startBridge(config, log, signal) {
  const token = randomUUID()
  let error
  let completed = 0
  let turns = 0
  const finished = Promise.withResolvers()
  const prompt = config.terminal ? 'Kemo Flow · 工作流任务 ' + randomUUID().slice(0, 8) : null
  const pending = new Set()
  const skipped = new Set()
  const warnOnce = (level, message) => {
    if (skipped.has(message)) return
    skipped.add(message)
    log(level, message)
  }
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token && req.headers['x-api-key'] !== token) {
      return res.writeHead(401).end()
    }
    const path = req.url.split('?')[0]
    const responses = path === '/v1/responses'
    if (req.method !== 'POST' || (!responses && path !== '/v1/messages')) return res.writeHead(404).end()
    const client = new AbortController()
    res.on('close', () => { if (!res.writableEnded) client.abort() })
    const current = AbortSignal.any([signal, client.signal])
    let main = false
    try {
      const chunks = []
      let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 32 * 1024 * 1024) throw new Error('智能体请求超过 32 MiB')
        chunks.push(chunk)
      }
      current.throwIfAborted()
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8').replaceAll(token, '[redacted]'))
      const reply = createReply(res, body, responses)
      // 任务不进入操作系统命令行、终端按键或 CLI 的斜杠命令解析器。
      // 只展开独立的用户消息，标题等辅助请求不能完成工作流，也不调用付费模型。
      if (prompt) {
        if (completed || error) return res.writeHead(409).end()
        const history = body.messages ?? body.input
        for (const item of Array.isArray(history) ? history : []) {
          if (item.role !== 'user') continue
          if (item.content === prompt) {
            item.content = config.terminal
            main = true
          } else if (Array.isArray(item.content)) {
            for (const part of item.content) {
              if (part.text !== prompt) continue
              part.text = config.terminal
              main = true
            }
          }
        }
        if (!main) {
          if (responses && history?.at?.(-1)?.content?.[0]?.text?.startsWith('Generate a concise, single-line task title')) {
            return reply.finish({ text: 'Kemo Flow' }, [])
          }
          return res.writeHead(400).end()
        }
      }
      const round = ++turns
      const { turn, bindings } = prepareTurn(body, config, warnOnce)
      for (const item of turn.input) {
        if (item.type !== 'tool_result' || !pending.delete(item.call_id)) continue
        log(item.is_error ? 'warn' : 'info', '工具回填：' + item.name + (item.is_error ? '（失败）' : ''),
          { kind: 'agent.tool_result', round, call_id: item.call_id, name: item.name, is_error: item.is_error })
      }
      log('info', '智能体推理 · 第 ' + round + ' 轮', { kind: 'agent.turn', round, tools: bindings.size })
      const request = { ...config, signal: current }
      const result = await infer(request, turn, res, body.stream ? reply.delta : undefined, warnOnce)
      current.throwIfAborted()
      const calls = resolveCalls(result, bindings)
      if (calls.some(call => turn.input.some(item => item.type === 'tool_call' && item.call_id === call.id))) {
        throw new Error('网关复用了历史工具调用 ID')
      }
      for (const call of calls) {
        if (pending.has(call.id)) throw new Error('网关工具调用 ID 冲突')
        pending.add(call.id)
        log('info', '请求原生工具：' + call.name,
          { kind: 'agent.tool_call', round, call_id: call.id, name: call.name })
      }
      if (main && !calls.length && pending.size) throw new Error('智能体未回填全部工具结果')
      reply.finish(result, calls)
      if (!calls.length) {
        completed++
        if (main) finished.resolve(result.text || reply.text)
      }
    } catch (cause) {
      if (current.aborted) return
      error = new Error(String(cause.message).replaceAll(token, '[redacted]'))
      if (prompt) finished.resolve(null)
      if (res.headersSent) return res.destroy()
      const status = Number.isInteger(cause.status) ? ' (HTTP ' + cause.status + ')' : ''
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
        type: 'error', error: { type: 'invalid_request_error', message: 'KEMO Gateway request failed' + status },
      }))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const close = () => { server.close(); server.closeAllConnections() }
  if (signal.aborted) close()
  else signal.addEventListener('abort', close, { once: true })
  return {
    prompt, finished: finished.promise, token, url: 'http://127.0.0.1:' + server.address().port,
    get started() { return turns > 0 },
    get error() { return error },
    verify() {
      if (error) throw error
      if (!completed) throw new Error('智能体未完成 KEMO 网关调用，请检查本地运行器和版本')
    },
  }
}

module.exports = { startBridge }
