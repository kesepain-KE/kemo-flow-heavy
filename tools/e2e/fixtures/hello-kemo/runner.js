#!/usr/bin/env node
/**
 * kemo.demo.hello-kemo 的最小进程执行器。
 *
 * 协议：kemo.contracts/executor/v1（NDJSON over stdin/stdout）。
 * stdout 只写协议消息；调试信息请走 stderr。
 */
'use strict'

const path = require('node:path')
const readline = require('node:readline')

const PROTOCOL = 'kemo.contracts/executor/v1'
const EXECUTOR = { id: 'kemo.demo.hello-kemo/node-executor', version: '0.1.0' }
const cancelled = new Set()

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function fail(requestId, code, message, retryable = false) {
  send({ type: 'error', request_id: requestId, error: { code, message, retryable } })
}

function wrapValue(port, raw) {
  return { data_type: port.data_type, dimension: port.dimension, value: raw ?? null }
}

function normalizeOutputs(contract, rawOutputs) {
  const outputs = {}
  for (const port of contract ?? []) {
    const has = rawOutputs != null && Object.prototype.hasOwnProperty.call(rawOutputs, port.id)
    if (!has) {
      if (port.required) throw new Error(`缺少必需输出端口 ${port.id}`)
      continue
    }
    const raw = rawOutputs[port.id]
    outputs[port.id] = Array.isArray(raw) ? raw.map((value) => wrapValue(port, value)) : [wrapValue(port, raw)]
  }
  return outputs
}

async function handleExecute(message) {
  const requestId = message.request_id
  if (cancelled.has(requestId)) {
    send({ type: 'cancelled', request_id: requestId })
    return
  }
  const entry = message.binding && message.binding.entry
  if (typeof entry !== 'string' || !entry) {
    fail(requestId, 'INVALID_BINDING', 'execute.binding.entry 缺失')
    return
  }
  let handler
  try {
    handler = require(path.resolve(process.cwd(), entry))
  } catch (error) {
    fail(requestId, 'INVALID_BINDING', `无法加载模块实现 ${entry}：${error.message}`)
    return
  }
  if (typeof handler !== 'function') {
    fail(requestId, 'INVALID_BINDING', `模块实现 ${entry} 必须导出函数`)
    return
  }
  send({ type: 'log', request_id: requestId, level: 'info', message: 'hello-kemo 执行中' })
  try {
    const raw = await handler({
      inputs: message.inputs ?? {},
      config: message.config ?? {},
      config_inputs: message.config_inputs ?? {},
      log: (level, text) => send({ type: 'log', request_id: requestId, level, message: text }),
    })
    if (cancelled.has(requestId)) {
      send({ type: 'cancelled', request_id: requestId })
      return
    }
    send({
      type: 'result',
      request_id: requestId,
      outputs: normalizeOutputs(message.outputs_contract, raw),
      metrics: { duration_ms: 0 },
    })
  } catch (error) {
    if (cancelled.has(requestId)) {
      send({ type: 'cancelled', request_id: requestId })
      return
    }
    fail(requestId, 'INTERNAL_ERROR', error && error.message ? error.message : String(error))
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return
  }
  switch (message.type) {
    case 'hello_ack':
      break
    case 'execute':
      void handleExecute(message)
      break
    case 'cancel':
      cancelled.add(message.request_id)
      break
    case 'shutdown':
      send({ type: 'shutdown_ack' })
      process.exit(0)
      break
    default:
      break
  }
})
rl.on('close', () => process.exit(0))

send({
  type: 'hello',
  protocol: PROTOCOL,
  executor: EXECUTOR,
  languages: ['javascript'],
  capabilities: { streaming: false, cancel: true, interaction: false, artifacts: false, resume: false },
})
