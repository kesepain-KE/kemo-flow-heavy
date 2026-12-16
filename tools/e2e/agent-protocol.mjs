// 离线协议验收：不拉起 CLI，不访问用户工作台或真实模型。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { startBridge } from '../../extensions/builtin/kemo-gateway/agent/bridge.js'
import { prepareTurn, resolveCalls } from '../../extensions/builtin/kemo-gateway/agent/protocol.js'
import runAgent from '../../extensions/builtin/kemo-gateway/agent/cli.js'

const native = { native: true }
const tool = { name: 'read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }
const user = { role: 'user', content: '任务' }
const request = { messages: [user], tools: [tool] }
const call = { type: 'tool_call', call_id: 'callid_abc', name: 'read', arguments: { path: 'a' } }
const { bindings } = prepareTurn(request, native)
for (const bad of [{ ...call, name: 'not_declared' }, { ...call, arguments: [] },
  { ...call, arguments: 'broken' }, { ...call, call_id: '' }, { ...call, parse_error: {} }]) {
  assert.throws(() => resolveCalls({ calls: [bad] }, bindings))
}
assert.throws(() => resolveCalls({ calls: [call, call] }, bindings))
assert.throws(() => resolveCalls({ calls: [call] }, prepareTurn(request, { native: false }).bindings))
assert.throws(() => prepareTurn({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'missing' }] }] }, native))
const parallel = prepareTurn({ tools: [tool], messages: [
  user, { role: 'assistant', content: [{ type: 'text', text: '正在核对' },
    ...['a', 'b'].map(id => ({ type: 'tool_use', name: 'read', id, input: { path: id } }))] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: '失败' },
    { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: '成功' }] }] },
] }, native).turn
assert.deepEqual(parallel.input.map(i => i.type), ['message', 'message', 'tool_call', 'tool_call', 'tool_result', 'tool_result'])
assert.equal(parallel.input[2].call_id, parallel.input[5].call_id)
assert.equal(parallel.input[3].call_id, parallel.input[4].call_id)
assert.equal(parallel.input[4].is_error, true)
for (const output_file of ['../private', 'a/b', 'a\\b', 'NUL.txt', 'a:stream', 'C:\\result.md']) {
  await assert.rejects(runAgent({ args: ['pi'], config: { output_file }, inputs: {} }), /交付文件名/)
}
console.log('PASS 不可信调用、异常参数、交错回填、未授权工具与交付文件名检查')

const controller = new AbortController()
const turns = []
let token
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const part of req) chunks.push(part)
  const body = JSON.parse(Buffer.concat(chunks))
  turns.push(body)
  assert.equal(req.headers.authorization, 'Bearer mock-gateway-key')
  assert.equal(req.headers['idempotency-key'], body.request_id)
  assert.equal(req.headers['x-kemo-protocol-version'], '2.0')
  assert.equal(body.model, 'host-model')
  assert.ok(!JSON.stringify(body).includes(token))
  if (body.system_prompt === 'fallback' && (body.stream || body.parallel_tool_calls)) {
    const code = body.stream ? 'STREAMING_UNSUPPORTED' : 'PARALLEL_TOOLS_UNSUPPORTED'
    return res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code } }))
  }
  const output = body.input.some(i => i.type === 'tool_result')
    ? [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: '完成' }] }]
    : [{ ...call, name: body.tools[0].name }]
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ object: 'kemo.response', request_id: body.request_id,
    status: output[0].type === 'tool_call' ? 'requires_action' : 'completed', output }))
})
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bridge = await startBridge({ native: true, model: 'host-model', api_key: 'mock-gateway-key',
    base_url: 'http://127.0.0.1:' + server.address().port }, () => {}, controller.signal)
  token = bridge.token
  const post = (path, body, key = token) => fetch(bridge.url + '/v1/' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + key }, body: JSON.stringify(body),
  })
  assert.equal((await post('messages', request, 'other')).status, 401)
  assert.equal(turns.length, 0)
  const first = await (await post('messages', { ...request, system: token })).json()
  assert.equal(first.stop_reason, 'tool_use')
  const use = first.content[0]
  assert.deepEqual(use, { type: 'tool_use', id: call.call_id, name: call.name, input: call.arguments })
  const second = await (await post('messages', { ...request, messages: [user, first,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: '42' }] }] })).json()
  assert.equal(second.content[0].text, '完成')
  const tools = [{ type: 'namespace', name: 'files', tools: [
    { type: 'function', name: 'read', parameters: tool.input_schema },
  ] }]
  const third = await (await post('responses', { tools, input: [user] })).json()
  const action = third.output[0]
  assert.equal(action.namespace, 'files')
  assert.equal(action.name, 'read')
  assert.equal(action.call_id, call.call_id)
  const fourth = await (await post('responses', { tools, input: [user, action,
    { type: 'function_call_output', call_id: action.call_id, output: '数据' }] })).json()
  assert.equal(fourth.output[0].content[0].text, '完成')
  assert.equal(turns[3].input.at(-1).name, turns[2].tools[0].name)
  const fallback = await post('messages', { ...request, system: 'fallback', stream: true })
  assert.ok((await fallback.text()).includes('message_stop'))
  assert.deepEqual(turns.slice(4).map(t => [t.stream, t.parallel_tool_calls]),
    [[true, true], [false, true], [false, false]])
  bridge.verify()
  console.log('PASS 非流式 Messages / Responses、命名空间往返、鉴权及桥令牌隔离')
} finally {
  controller.abort()
  server.close()
}
