#!/usr/bin/env node
/**
 * kemo.builtin.kemo-gateway 的进程执行器。
 *
 * 协议：kemo.contracts/executor/v1（NDJSON over stdin/stdout）。
 * 注意：stdout 只允许写协议消息；调试请用 stderr。
 *
 * 执行器只负责生命周期、输出归一化与常驻复用；Kemo Protocol 2.0 的
 * 请求/响应编解码全部在注册包的 adapter / agent_runtime 中完成。
 */
'use strict'

const path = require('node:path')
const readline = require('node:readline')
const { randomUUID } = require('node:crypto')

const PROTOCOL = 'kemo.contracts/executor/v1'
const EXECUTOR = { id: 'kemo.builtin.kemo-gateway/gateway-executor', version: '0.1.0' }

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const running = new Map()
const approvals = new Map()

async function interact(requestId, schema, signal) {
  signal.throwIfAborted()
  const interactionId = 'int_native_' + randomUUID().replaceAll('-', '')
  const { promise, resolve, reject } = Promise.withResolvers()
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  approvals.set(interactionId, { requestId, resolve })
  try {
    send({ type: 'interaction_request', request_id: requestId, interaction_id: interactionId,
      schema, timeout_seconds: 120 })
    return await promise
  } finally {
    signal.removeEventListener('abort', abort)
    approvals.delete(interactionId)
  }
}

/** 本进程累计处理的 execute 次数（验证常驻复用）。 */
let executions = 0
let shuttingDown = false

function fail(requestId, code, message, retryable = false) {
  send({
    type: 'error',
    request_id: requestId,
    error: { code, message, retryable },
  })
}

function wrapValue(port, raw) {
  return {
    data_type: port.data_type,
    dimension: port.dimension,
    value: raw ?? null,
  }
}

function normalizeOutputs(contract, rawOutputs) {
  const outputs = {}
  for (const port of contract ?? []) {
    const has = rawOutputs != null && Object.prototype.hasOwnProperty.call(rawOutputs, port.id)
    if (!has) {
      if (port.required) {
        throw Object.assign(new Error(`缺少必需输出端口 ${port.id}`), { code: 'INVALID_OUTPUT' })
      }
      continue
    }
    const raw = rawOutputs[port.id]
    const values = Array.isArray(raw) ? raw : [raw]
    if (['file', 'image', 'video', 'audio'].includes(port.data_type)) {
      if (port.dimension === 'single' && values.length !== 1) throw new Error('单文件端口只能交付一个文件')
      for (const value of values) {
        if (typeof value?.staged_file !== 'string' && typeof value?.asset_id !== 'string') {
          throw new Error('媒体端口 ' + port.id + ' 必须返回 StagedFile 或 AssetRef')
        }
      }
    }
    outputs[port.id] = values.map((value) => wrapValue(port, value))
  }
  return outputs
}

async function handleExecute(message) {
  const requestId = message.request_id
  const entry = message.binding && message.binding.entry
  if (typeof entry !== 'string' || !entry) {
    fail(requestId, 'INVALID_BINDING', 'execute.binding.entry 缺失')
    return
  }

  // 网关报错可能回显 Authorization。只处理本次调用的响应内容，不修改协议字段。
  const secret = message.context?.secrets?.KEMO_GATEWAY_API_KEY?.trim()
  const redact = value => {
    if (typeof value !== 'string' || !secret) return value
    return value.replaceAll(secret, '[redacted]')
  }
  const log = (level, text, data) => {
    if (shuttingDown) return
    send({ type: 'log', request_id: requestId, level, message: redact(text), ...(data === undefined ? {} : { data }) })
  }

  executions += 1
  log('info', 'KEMO Gateway 执行器常驻进程已就绪', { pid: process.pid, executions })

  let handler
  try {
    const modulePath = path.resolve(process.cwd(), entry)
    handler = require(modulePath)
  } catch (error) {
    fail(requestId, 'INVALID_BINDING', `无法加载模块实现 ${entry}：${error.message}`)
    return
  }
  if (typeof handler !== 'function') {
    fail(requestId, 'INVALID_BINDING', `模块实现 ${entry} 必须导出函数`)
    return
  }

  const controller = new AbortController()
  running.set(requestId, controller)
  try {
    const raw = await handler({
      args: message.binding.args ?? [],
      signal: controller.signal,
      inputs: message.inputs ?? {},
      outputsContract: message.outputs_contract ?? [],
      config: message.config ?? {},
      config_inputs: message.config_inputs ?? {},
      context: message.context ?? {},
      log,
      interact: schema => interact(requestId, schema, controller.signal),
    })
    if (controller.signal.aborted) {
      send({ type: 'cancelled', request_id: requestId })
      return
    }
    // 兼容两种约定：直接返回 outputs，或返回 { outputs?, control? }。
    const structured =
      raw != null && typeof raw === 'object' && ('outputs' in raw || 'control' in raw)
    const outputSource = structured ? raw.outputs : raw
    const result = {
      type: 'result',
      request_id: requestId,
      outputs: normalizeOutputs(message.outputs_contract, outputSource),
      metrics: { duration_ms: 0 },
    }
    if (structured && raw.control != null) {
      result.control = raw.control
    }
    // 探活失败的 HTTP 响应文本也可能由服务端回显，不能原样进入节点记录。
    for (const values of Object.values(result.outputs)) {
      for (const item of values) {
        if (typeof item.value?.error === 'string') item.value.error = redact(item.value.error)
      }
    }
    send(result)
  } catch (error) {
    if (controller.signal.aborted) {
      send({ type: 'cancelled', request_id: requestId })
      return
    }
    const code = error?.code === 'INVALID_OUTPUT' ? 'INVALID_OUTPUT' : 'INTERNAL_ERROR'
    fail(requestId, code, redact(error && error.message ? error.message : String(error)))
  } finally {
    running.delete(requestId)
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
    case 'interaction_response': {
      const approval = approvals.get(message.interaction_id)
      if (approval && approval.requestId === message.request_id) approval.resolve(message.decision)
      break
    }
    case 'cancel':
      running.get(message.request_id)?.abort()
      break
    case 'shutdown':
      shuttingDown = true
      for (const job of running.values()) job.abort()
      send({ type: 'shutdown_ack' })
      rl.close()
      process.stdin.unref()
      break
    default:
      break
  }
})

rl.on('close', () => {
  for (const job of running.values()) job.abort()
  shuttingDown = true
})

send({
  type: 'hello',
  protocol: PROTOCOL,
  executor: EXECUTOR,
  languages: ['javascript'],
  capabilities: { streaming: false, cancel: true, interaction: true, artifacts: false, resume: false, resident: true },
})
