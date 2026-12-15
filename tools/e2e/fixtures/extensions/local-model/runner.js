#!/usr/bin/env node
/**
 * kemo.builtin.local-model 的进程执行器。
 *
 * 协议：kemo.contracts/executor/v1（NDJSON over stdin/stdout）。
 * 注意：stdout 只允许写协议消息；调试请用 stderr。
 *
 * 与 text-tools 的 fixture 不同，这里刻意不实现 streaming / interaction：
 * 模型端点由注册包内的 api_adapter / agent_runtime / 模块脚本自行访问，
 * 执行器只负责生命周期、输出归一化与常驻复用。
 */
'use strict'

const path = require('node:path')
const readline = require('node:readline')

const PROTOCOL = 'kemo.contracts/executor/v1'
const EXECUTOR = { id: 'kemo.builtin.local-model/model-executor', version: '0.1.0' }

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const cancelled = new Set()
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
        throw new Error(`缺少必需输出端口 ${port.id}`)
      }
      continue
    }
    const raw = rawOutputs[port.id]
    if (port.data_type === 'file' || port.data_type === 'image' || port.data_type === 'video' || port.data_type === 'audio') {
      const isStaged = raw != null && typeof raw === 'object' && typeof raw.staged_file === 'string'
      const isAssetRef = raw != null && typeof raw === 'object' && typeof raw.asset_id === 'string'
      if (!isStaged && !isAssetRef) {
        throw new Error(`媒体端口 ${port.id} 必须返回 StagedFile（staged_file 相对输出目录）或 AssetRef（asset_id）`)
      }
      outputs[port.id] = [wrapValue(port, raw)]
      continue
    }
    const values = Array.isArray(raw) ? raw : [raw]
    outputs[port.id] = values.map((value) => wrapValue(port, value))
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

  const log = (level, text, data) => {
    if (shuttingDown) return
    send({ type: 'log', request_id: requestId, level, message: text, ...(data === undefined ? {} : { data }) })
  }

  executions += 1
  log('info', '本地模型执行器常驻进程已就绪', { pid: process.pid, executions })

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

  try {
    const raw = await handler({
      inputs: message.inputs ?? {},
      config: message.config ?? {},
      config_inputs: message.config_inputs ?? {},
      context: message.context ?? {},
      log,
      // 明确不提供 interact：模型适配器不应依赖人工交互。
    })
    if (cancelled.has(requestId)) {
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
    send(result)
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
      shuttingDown = true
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
  capabilities: { streaming: false, cancel: true, interaction: false, artifacts: false, resume: false, resident: true },
})
