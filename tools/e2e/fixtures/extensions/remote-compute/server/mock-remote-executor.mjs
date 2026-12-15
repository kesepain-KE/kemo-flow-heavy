#!/usr/bin/env node
/**
 * KEMO 远程执行服务模拟器（演示 / E2E 用，零依赖）。
 *
 * 协议：kemo.contracts/executor/v1 的 HTTP 传输（与进程传输同一消息集）。
 * 端点：
 *   GET  /health                    健康检查
 *   POST /kemo/executor/execute     执行请求（JSON 请求 → JSON 响应 {protocol, request_id, messages}）
 *
 * 支持的任务入口（对应 kemo.builtin.remote-compute 注册包）：
 *   tasks/transform  文本变换：config.operation ∈ uppercase | reverse | length
 *   tasks/fail       恒定返回可预期错误
 *   tasks/slow       延迟 config.delay_ms（默认 2000ms）后返回
 *
 * 用法：node extensions/builtin/remote-compute/server/mock-remote-executor.mjs
 * 端口：KEMO_REMOTE_EXECUTOR_PORT（默认 8099）
 */
'use strict'

import http from 'node:http'

const PORT = Number(process.env.KEMO_REMOTE_EXECUTOR_PORT ?? '8099')
const HOST = process.env.KEMO_REMOTE_EXECUTOR_HOST ?? '127.0.0.1'
const EXECUTE_PATH = '/kemo/executor/execute'
const PROTOCOL = 'kemo.contracts/executor/v1'

const log = (message) => process.stderr.write(`[remote-executor] ${message}\n`)

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    connection: 'close',
  })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 16 * 1024 * 1024) {
        reject(new Error('请求体超过 16MiB'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

class RemoteFailure extends Error {
  constructor(code, message, retryable = false) {
    super(message)
    this.code = code
    this.retryable = retryable
  }
}

function readInputText(inputs) {
  const values = inputs && inputs.text_in
  const first = Array.isArray(values) ? values[0] : values
  const value = first && first.value
  if (typeof value !== 'string') {
    throw new RemoteFailure('InvalidInput', '输入端口 text_in 需要字符串')
  }
  return value
}

function buildOutputs(contract, rawOutputs) {
  const outputs = {}
  for (const port of contract ?? []) {
    const has = Object.prototype.hasOwnProperty.call(rawOutputs, port.id)
    if (!has) {
      if (port.required) {
        throw new RemoteFailure('MissingOutput', `缺少必需输出端口 ${port.id}`)
      }
      continue
    }
    outputs[port.id] = [
      { data_type: port.data_type, dimension: port.dimension, value: rawOutputs[port.id] },
    ]
  }
  return outputs
}

async function transform(text, operation) {
  switch (operation ?? 'uppercase') {
    case 'uppercase':
      return text.toUpperCase()
    case 'reverse':
      return [...text].reverse().join('')
    case 'length':
      return String(text.length)
    default:
      throw new RemoteFailure('InvalidConfig', `未知操作 ${operation}`)
  }
}

async function handleExecute(body) {
  if (body === null || typeof body !== 'object') {
    throw new RemoteFailure('ProtocolError', '请求体必须是 JSON 对象')
  }
  if (body.type !== 'execute') {
    throw new RemoteFailure('ProtocolError', 'HTTP 传输只接受 execute 请求')
  }
  const requestId = body.request_id
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw new RemoteFailure('ProtocolError', 'execute 缺少 request_id')
  }
  const entry =
    body.binding && typeof body.binding.entry === 'string'
      ? body.binding.entry
      : typeof body.entry === 'string'
        ? body.entry
        : ''
  const config = body.config ?? {}
  const contract = body.outputs_contract ?? []
  const messages = [
    {
      type: 'log',
      request_id: requestId,
      level: 'info',
      message: `远程执行开始：entry=${entry || '(空)'} node=${body.node_id ?? '?'}`,
    },
  ]
  let rawOutputs
  if (entry === 'tasks/transform') {
    const text = readInputText(body.inputs)
    rawOutputs = { text: await transform(text, config.operation) }
    messages.push({
      type: 'log',
      request_id: requestId,
      level: 'info',
      message: `远程执行完成：${config.operation ?? 'uppercase'}`,
    })
  } else if (entry === 'tasks/fail') {
    throw new RemoteFailure('RemoteTaskFailed', '远程任务失败（演示）')
  } else if (entry === 'tasks/slow') {
    const delay = Number(config.delay_ms ?? 2000)
    await new Promise((resolve) => setTimeout(resolve, Number.isFinite(delay) ? delay : 2000))
    rawOutputs = { text: readInputText(body.inputs) }
  } else {
    throw new RemoteFailure('ProtocolError', `远程执行服务不支持入口 ${entry}`)
  }
  messages.push({
    type: 'result',
    request_id: requestId,
    outputs: buildOutputs(contract, rawOutputs),
    metrics: { duration_ms: 0 },
  })
  return messages
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'kemo-remote-executor-mock',
        protocol: PROTOCOL,
        entries: ['tasks/transform', 'tasks/fail', 'tasks/slow'],
      })
      return
    }
    if (req.method === 'POST' && req.url === EXECUTE_PATH) {
      const raw = await readBody(req)
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        sendJson(res, 400, { error: { code: 'BadRequest', message: '请求体不是合法 JSON' } })
        return
      }
      const requestId = body && typeof body.request_id === 'string' ? body.request_id : null
      try {
        const messages = await handleExecute(body)
        sendJson(res, 200, { protocol: PROTOCOL, request_id: requestId, messages })
      } catch (error) {
        const failure =
          error instanceof RemoteFailure
            ? error
            : new RemoteFailure('InternalError', String(error && error.message ? error.message : error), true)
        log(`执行失败 entry=${body && body.entry}: ${failure.code} ${failure.message}`)
        sendJson(res, 200, {
          protocol: PROTOCOL,
          request_id: requestId,
          messages: [
            {
              type: 'error',
              request_id: requestId,
              error: { code: failure.code, message: failure.message, retryable: failure.retryable },
            },
          ],
        })
      }
      return
    }
    sendJson(res, 404, { error: { code: 'NotFound', message: `未知路径 ${req.method} ${req.url}` } })
  } catch (error) {
    log(`未处理异常：${error && error.stack ? error.stack : error}`)
    try {
      sendJson(res, 500, { error: { code: 'InternalError', message: String(error) } })
    } catch {
      /* 响应已发送 */
    }
  }
})

server.listen(PORT, HOST, () => {
  log(`监听 http://${HOST}:${PORT}（execute: ${EXECUTE_PATH}）`)
})

const shutdown = () => {
  log('关闭模拟远程执行服务')
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
