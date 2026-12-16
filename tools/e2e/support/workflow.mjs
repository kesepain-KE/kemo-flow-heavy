import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

export const node = (id, module, config = {}) => ({
  id, module: 'kemo.builtin.' + module, config, type: 'module', label: id, position: { x: 0, y: 0 },
})
export const edge = (from, output, to, input) => ({
  id: [from, output, to].join('_'), source_node: from, source_port: output, target_node: to, target_port: input, kind: 'data',
})
export async function until(read, message, timeout = 15000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await delay(80)
  }
  throw new Error('等待超时：' + message)
}

export function client(base) {
  const api = async (route, body, status, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + '/api/' + route, { method, body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000) })
    const data = await response.json()
    assert.ok(status ? response.status === status : response.ok, route + ' ' + response.status + ' ' + JSON.stringify(data.error))
    return data
  }
  const save = async (name, nodes, edges) => {
    const { workflow } = await api('workflows', { name })
    const route = 'workflows/' + workflow.id
    const saved = await api(route, { ...workflow, nodes, edges }, 200, 'PUT')
    const validation = await api(route + '/validate', {})
    assert.equal(validation.valid, true, JSON.stringify(validation.problems))
    return { route, revision: saved.workflow.revision }
  }
  const events = async id => (await api('runs/' + id + '/events')).events
  const state = (id, expected) => until(async () => {
    const run = await api('runs/' + id)
    if (run.state === expected) {
      if (expected === 'waiting_interaction') {
        return (await events(id)).some(e => e.type === 'node.interaction_requested') && run
      }
      return (await events(id)).some(e => e.type === 'run.finished') && run
    }
    if (['succeeded', 'cancelled', 'interrupted', 'failed'].includes(run.state)) {
      throw new Error('预期 ' + expected + '，实际 ' + run.state + '：' + JSON.stringify(run.error))
    }
  }, id + ' ' + expected)
  const download = async ({ run_id, seq, payload }) => {
    const url = base + '/api/assets/' + encodeURIComponent(payload.asset_id) + '/content?download=true&' +
      new URLSearchParams({ run_id, seq })
    const response = await fetch(url)
    assert.equal(response.status, 200)
    assert.ok(decodeURIComponent(response.headers.get('content-disposition')).includes(payload.file_name))
    return Buffer.from(await response.arrayBuffer())
  }
  return { api, save, events, state, download }
}
