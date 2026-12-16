'use strict'

const { randomUUID } = require('node:crypto')

// 文本增量可以直接显示；工具必须等 KEMO 给出已验证的完整终态，不能执行参数分片。
function createReply(res, body, responses) {
  const id = randomUUID().replaceAll('-', '')
  const model = body.model
  const usage = { input_tokens: 0, output_tokens: 0 }
  let sequence = 0
  let sent = ''
  const message = { id: 'msg_' + id, type: 'message', role: 'assistant', content: [] }
  const response = { id: 'resp_' + id, object: 'response', created_at: Math.floor(Date.now() / 1000),
    model, status: 'in_progress', output: [] }
  function emit(type, data) {
    if (!body.stream) return
    const event = responses ? { type, sequence_number: sequence++, ...data } : { type, ...data }
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  }
  function begin() {
    if (!body.stream || res.headersSent) return
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (responses) emit('response.created', { response })
    else emit('message_start', { message: { ...message, model, usage, stop_reason: null, stop_sequence: null } })
  }
  const position = { item_id: message.id, output_index: 0, content_index: 0 }
  function delta(value) {
    if (!value || !body.stream) return
    begin()
    if (!sent) {
      if (responses) {
        emit('response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress' } })
        emit('response.content_part.added', { ...position, part: { type: 'output_text', text: '', annotations: [] } })
      } else emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    }
    sent += value
    if (responses) emit('response.output_text.delta', { ...position, delta: value })
    else emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: value } })
  }
  function finish(result, calls) {
    const text = result.text || sent
    if (!text && !calls.length) throw new Error('智能体响应没有文本或工具调用')
    if (!text.startsWith(sent)) throw new Error('网关流式文本与最终响应不一致')
    begin()
    delta(text.slice(sent.length))
    for (const key of Object.keys(usage)) {
      const n = result.usage?.[key]
      if (Number.isSafeInteger(n) && n >= 0) usage[key] = n
    }
    const output = []
    if (text) {
      if (responses) {
        const part = { type: 'output_text', text, annotations: [] }
        const item = { ...message, status: 'completed', content: [part] }
        emit('response.output_text.done', { ...position, text })
        emit('response.content_part.done', { ...position, part })
        emit('response.output_item.done', { output_index: 0, item })
        output.push(item)
      } else {
        emit('content_block_stop', { index: 0 })
        output.push({ type: 'text', text })
      }
    }
    for (const call of calls) {
      const index = output.length
      const raw = JSON.stringify(call.value)
      if (responses) {
        const type = call.custom ? 'custom_tool_call' : 'function_call'
        const field = call.custom ? 'input' : 'arguments'
        const value = call.custom ? call.value.input : raw
        const item = { type, id: (call.custom ? 'ctc_' : 'fc_') + id + '_' + index,
          call_id: call.id, name: call.name, namespace: call.namespace, status: 'completed', [field]: value }
        const loc = { output_index: index, item_id: item.id }
        emit('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress', [field]: '' } })
        emit('response.' + type + '_' + field + '.delta', { ...loc, delta: value })
        emit('response.' + type + '_' + field + '.done', { ...loc, name: item.name, [field]: value })
        emit('response.output_item.done', { output_index: index, item })
        output.push(item)
      } else {
        const block = { type: 'tool_use', id: call.id, name: call.name, input: call.value }
        emit('content_block_start', { index, content_block: { ...block, input: {} } })
        emit('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: raw } })
        emit('content_block_stop', { index })
        output.push(block)
      }
    }
    const stop_reason = calls.length ? 'tool_use' : 'end_turn'
    const completed = responses
      ? { ...response, status: 'completed', output, usage: { ...usage, total_tokens: usage.input_tokens + usage.output_tokens } }
      : { ...message, model, content: output, stop_reason, stop_sequence: null, usage }
    if (!body.stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(completed))
    if (responses) emit('response.completed', { response: completed })
    else {
      emit('message_delta', { delta: { stop_reason, stop_sequence: null }, usage })
      emit('message_stop', {})
    }
    res.end()
  }
  return { delta, finish, get text() { return sent } }
}

module.exports = { createReply }
