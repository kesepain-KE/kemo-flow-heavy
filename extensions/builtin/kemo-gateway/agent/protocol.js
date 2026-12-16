'use strict'

const { createHash } = require('node:crypto')
const { makeItemId } = require('../lib/kemo-gateway-http')

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function args(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { throw new Error('工具参数不是合法 JSON') }
  }
  if (!object(value)) throw new Error('工具参数必须是对象')
  return value
}

function blocks(content) {
  return Array.isArray(content) ? content : [{ type: 'text', text: content ?? '' }]
}

function contentPart(part) {
  if (['text', 'input_text', 'output_text'].includes(part.type)) return { type: 'text', text: part.text }
  if (part.type === 'tool_reference') return { type: 'text', text: part.tool_name }
  const uri = part.type === 'input_image' ? part.image_url : part.source?.type === 'base64'
    ? 'data:' + part.source.media_type + ';base64,' + part.source.data : part.source?.url
  if (['image', 'input_image'].includes(part.type) && typeof uri === 'string') {
    return { type: 'image', source: { kind: uri.startsWith('data:') ? 'data_url' : 'url', uri } }
  }
  throw new Error('KEMO 暂不支持此智能体内容块：' + part.type)
}

// 给命名空间、长名称和特殊字符分配稳定的 Kemo 函数名。只接受本轮实际声明的工具。
function wireName(name, namespace) {
  if (!namespace && /^[A-Za-z0-9_-]{1,64}$/.test(name)) return name
  const hash = createHash('sha256').update(JSON.stringify([namespace, name])).digest('hex').slice(0, 12)
  return (namespace ? namespace + '_' + name : name).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50) + '_' + hash
}

function prepareTurn(body, config, log) {
  const system = [body.system, body.instructions].flatMap(blocks).map(p => p.text)
  const input = []
  const calls = new Map()
  const tools = []
  const bindings = new Map()
  const skipped = new Set()
  function register(tool, namespace) {
    if (tool.type === 'namespace') {
      for (const child of tool.tools) register(child, tool.name)
      return
    }
    const custom = tool.type === 'custom'
    const parameters = custom ? { type: 'object', properties: { input: { type: 'string' } },
      required: ['input'], additionalProperties: false } : tool.input_schema ?? tool.parameters
    if (!tool.name || !object(parameters)) {
      skipped.add(tool.type ?? 'unknown')
      return
    }
    const name = wireName(tool.name, namespace)
    if (bindings.has(name)) throw new Error('智能体工具名重复：' + name)
    bindings.set(name, { name: tool.name, namespace, custom })
    tools.push({ type: 'function', name, description: tool.description ?? '', parameters, strict: tool.strict === true })
  }
  if (config.native) for (const tool of body.tools ?? []) register(tool)
  if (skipped.size) log('warn', '网关未映射的服务端工具：' + [...skipped].join('、'))

  function addCall(id, name, value, namespace) {
    if (!id || !name || calls.has(id)) throw new Error('智能体历史工具调用 ID 缺失或重复')
    const call = { type: 'tool_call', status: 'completed', id: makeItemId('call_'),
      call_id: /^callid_[A-Za-z0-9_-]{1,121}$/.test(id) ? id : makeItemId('callid_'),
      name: wireName(name, namespace), arguments: args(value) }
    calls.set(id, call)
    input.push(call)
  }
  function addResult(id, content, isError) {
    const call = calls.get(id)
    if (!call) throw new Error('智能体工具结果缺少匹配的调用')
    const parts = blocks(content).map(contentPart)
    input.push({ type: 'tool_result', id: makeItemId('result_'), status: 'completed',
      name: call.name, call_id: call.call_id, is_error: Boolean(isError),
      content: parts.length ? parts : [{ type: 'text', text: '(empty)' }] })
  }
  const history = body.messages ?? body.input
  for (const item of typeof history === 'string' ? [{ role: 'user', content: history }] : history ?? []) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      addCall(item.call_id, item.name, item.type === 'custom_tool_call' ? { input: item.input } : item.arguments, item.namespace)
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      addResult(item.call_id, item.output, item.status === 'failed')
    } else if (item.role === 'system' || item.role === 'developer') {
      system.push(...blocks(item.content).map(p => p.text))
    } else if (item.role === 'user' || item.role === 'assistant') {
      let message
      for (const part of blocks(item.content)) {
        if (part.type === 'tool_use') {
          addCall(part.id, part.name, part.input)
          message = null
        } else if (part.type === 'tool_result') {
          addResult(part.tool_use_id, part.content, part.is_error)
          message = null
        } else if (!['thinking', 'redacted_thinking'].includes(part.type)) {
          if (!message) {
            message = { type: 'message', id: makeItemId('msg_'), status: 'completed', role: item.role, content: [] }
            input.push(message)
          }
          message.content.push(contentPart(part))
        }
      }
    } else if (item.type !== 'reasoning') throw new Error('不支持的智能体历史类型：' + item.type)
  }
  if (!input.length) throw new Error('智能体未提供任务或历史')
  const turn = { system_prompt: [...system, config.system].filter(Boolean).join('\n\n'), input }
  const choice = body.tool_choice
  if (tools.length && choice !== 'none' && choice?.type !== 'none') {
    turn.tools = tools
    turn.parallel_tool_calls = body.parallel_tool_calls !== false && !choice?.disable_parallel_tool_use
    if (choice === 'required' || choice?.type === 'any') turn.tool_choice = { mode: 'required' }
    else if (choice?.name) {
      const name = wireName(choice.name, choice.namespace)
      if (!bindings.has(name)) throw new Error('指定的智能体工具未声明')
      turn.tool_choice = { mode: 'named', name }
      for (const key of bindings.keys()) if (key !== name) bindings.delete(key)
    } else if (choice?.type === 'allowed_tools') {
      const allowed = choice.tools.map(t => wireName(t.name, t.namespace))
      if (!allowed.length || allowed.some(name => !bindings.has(name))) throw new Error('智能体工具选择无效')
      turn.tool_choice = { mode: 'allowed', allowed_tools: allowed, allowed_mode: choice.mode }
      for (const key of bindings.keys()) if (!allowed.includes(key)) bindings.delete(key)
    }
  } else bindings.clear()
  return { turn, bindings }
}

function resolveCalls(result, bindings) {
  const seen = new Set()
  return result.calls.map(call => {
    const binding = bindings.get(call.name)
    if (!binding) throw new Error('网关请求了智能体未声明的工具')
    if (typeof call.call_id !== 'string' || !/^callid_[A-Za-z0-9_-]{1,121}$/.test(call.call_id) || seen.has(call.call_id) || call.parse_error) {
      throw new Error('网关工具调用 ID 或参数无效')
    }
    seen.add(call.call_id)
    const value = args(call.arguments ?? call.arguments_raw)
    if (binding.custom && typeof value.input !== 'string') throw new Error('自定义工具缺少输入')
    return { ...binding, id: call.call_id, value }
  })
}

module.exports = { prepareTurn, resolveCalls }
