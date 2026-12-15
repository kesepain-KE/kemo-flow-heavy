'use strict'

/**
 * 本地模型注册包共用的 OpenAI 兼容 HTTP 工具（无第三方依赖）。
 *
 * 约定：所有网络错误都不抛出，而是返回统一结构，由调用方决定
 * 是否把「不可达」作为正常输出（探活）或错误（对话）。
 */

function normalizeBaseUrl(value) {
  let url = typeof value === 'string' ? value.trim() : ''
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  return url.replace(/\/+$/, '')
}

function clampTimeout(config) {
  const raw = config && typeof config.timeout_seconds === 'number' ? config.timeout_seconds : 10
  const seconds = Math.min(60, Math.max(1, raw))
  return Math.round(seconds * 1000)
}

function headersFor(apiKey) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (typeof apiKey === 'string' && apiKey.trim()) {
    headers.authorization = `Bearer ${apiKey.trim()}`
  }
  return headers
}

async function requestJson(url, options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 10000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers ?? {},
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    })
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return {
      status: response.status,
      ok: response.ok,
      json,
      text,
      latency_ms: Date.now() - startedAt,
    }
  } catch (error) {
    const message =
      error && error.name === 'AbortError'
        ? `请求超时（${timeoutMs}ms）`
        : error && error.message
          ? error.message
          : String(error)
    return { status: 0, ok: false, json: null, text: '', latency_ms: Date.now() - startedAt, error: message }
  } finally {
    clearTimeout(timer)
  }
}

/** GET {base}/models，兼容 data:[{id}] / [{id}] / [{name}] 三种返回。 */
async function listModels(config = {}) {
  const base = normalizeBaseUrl(config.base_url)
  if (!base) {
    return { reachable: false, models: [], latency_ms: 0, error: '缺少 base_url' }
  }
  const response = await requestJson(`${base}/models`, {
    headers: headersFor(config.api_key),
    timeoutMs: clampTimeout(config),
  })
  if (response.status === 0) {
    return { reachable: false, models: [], latency_ms: response.latency_ms, error: response.error }
  }
  if (!response.ok) {
    return {
      reachable: true,
      models: [],
      latency_ms: response.latency_ms,
      error: `HTTP ${response.status}：${response.text.slice(0, 300)}`,
    }
  }
  const payload = response.json
  const raw = Array.isArray(payload) ? payload : payload && Array.isArray(payload.data) ? payload.data : []
  const models = raw
    .map((item) => {
      if (typeof item === 'string') return item
      if (!item || typeof item !== 'object') return null
      return typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : null
    })
    .filter((id) => typeof id === 'string' && id)
  return { reachable: true, models, latency_ms: response.latency_ms }
}

/** POST {base}/chat/completions，返回模型文本与耗时；失败抛出可读错误。 */
async function chatCompletion(config = {}, messages) {
  const base = normalizeBaseUrl(config.base_url)
  if (!base) throw new Error('缺少模型 API 地址（base_url）')
  const model = typeof config.model === 'string' && config.model.trim() ? config.model.trim() : 'kemo-local-echo'
  const response = await requestJson(`${base}/chat/completions`, {
    method: 'POST',
    headers: headersFor(config.api_key),
    timeoutMs: clampTimeout(config),
    body: {
      model,
      messages,
      temperature: typeof config.temperature === 'number' ? config.temperature : undefined,
      stream: false,
    },
  })
  if (response.status === 0) throw new Error(`连接模型端点失败：${response.error}`)
  if (!response.ok) throw new Error(`模型端点返回 HTTP ${response.status}：${response.text.slice(0, 300)}`)
  const payload = response.json
  const content =
    payload &&
    payload.choices &&
    payload.choices[0] &&
    payload.choices[0].message &&
    payload.choices[0].message.content
  if (typeof content !== 'string') {
    throw new Error('模型端点返回格式不合法：缺少 choices[0].message.content')
  }
  return { text: content, latency_ms: response.latency_ms, model }
}

module.exports = { normalizeBaseUrl, listModels, chatCompletion, requestJson, headersFor, clampTimeout }
