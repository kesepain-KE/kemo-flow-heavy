import { useEffect, useMemo, useState } from 'react'
import type { KemoClient, RuntimeEvent } from '@kemo/client'
import { formatTime } from '../lib/flow'
import { hasScreenData, isScreen, TerminalScreen } from './TerminalScreen'
import { Icon } from './Icon'

// 只呈现执行器已公开的字段；不转储协议包、命令参数、审批内容或子进程环境。
function line(event: RuntimeEvent) {
  const p = event.payload
  const data = p.data as Record<string, unknown> | undefined
  switch (event.type) {
    case 'node.started': return ['start', '开始执行']
    case 'node.interaction_requested': return ['wait', '等待确认']
    case 'node.interaction_resolved': return ['info', '已收到决定']
    case 'node.artifact': return ['file', String(p.file_name ?? p.port_id)]
    case 'node.failed': return ['error', String((p.error as { message?: string })?.message ?? '节点执行失败')]
    case 'node.succeeded': return ['done', '执行成功 · ' + String(p.duration_ms ?? '—') + ' ms']
    case 'node.skipped': return ['info', '已跳过']
    case 'node.state_changed': return p.to === 'cancelled' ? ['warn', '已停止'] : null
    case 'node.log':
      switch (data?.kind) {
        case 'agent.started': return ['cli', String(p.message)]
        case 'agent.turn': return ['turn', '第 ' + data.round + ' 轮 · ' + data.tools + ' 个可用工具']
        case 'agent.tool_call': return ['tool', String(data.name)]
        case 'agent.tool_result': return [data.is_error ? 'error' : 'return', data.name + (data.is_error ? ' · 失败' : ' · 已回填')]
        case 'agent.completed': return ['exit', String(p.message)]
        default: return p.level === 'warn' || p.level === 'error' ? [p.level, String(p.message)] : null
      }
  }
}

function plain(text: string) {
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

export function AgentTerminal({ client, events, runId, nodeId, state, follow, pause, records }: {
  follow: boolean
  pause: () => void
  records: boolean
  client: KemoClient
  events: RuntimeEvent[]
  runId: string
  nodeId: string
  state: string | null
}) {
  const trace = useMemo(() => events.filter(e => e.run_id === runId && e.node_id === nodeId), [events, runId, nodeId])
  const attempt = trace.map(e => e.type).lastIndexOf('node.started')
  const frames = useMemo(() => trace.slice(Math.max(0, attempt)).filter(hasScreenData), [trace, attempt])
  const latest = trace.filter(e => (e.payload.data as { kind?: string } | undefined)?.kind === 'agent.started').at(-1)
  const agent = (latest?.payload.data as { agent?: string } | undefined)?.agent
  const last = trace.filter(e => ['node.started', 'node.failed', 'node.succeeded', 'node.skipped'].includes(e.type)).at(-1)
  const done = last?.type === 'node.succeeded'
  const stopped = ['cancelled', 'interrupted', 'failed', 'succeeded'].includes(state ?? '')
  const [reply, setReply] = useState('')
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    setReply('')
    setFailed(false)
    if (!done) return
    let stale = false
    void client.getRunNodes(runId).then(({ nodes }) => {
      if (stale) return
      const output = nodes.find(n => n.run_id === runId && n.node_id === nodeId && n.state === 'succeeded')?.outputs?.text
      const text = Array.isArray(output) && output[0]?.value
      if (typeof text === 'string') setReply(plain(text))
      else setFailed(true)
    }).catch(() => { if (!stale) setFailed(true) })
    return () => { stale = true }
  }, [client, runId, nodeId, done, last?.seq, stopped, retry])
  if (!records && frames.length) return <div className="agent-terminal native-terminal">
    <TerminalScreen key={attempt} frames={frames} agent={agent} follow={follow} pause={pause} />
    {last?.type === 'node.failed' && <div className="screen-error">{plain(line(last)?.[1] ?? '节点失败')}</div>}
    {state === 'cancelled' && last?.type === 'node.started' && <div className="screen-error">工作流已停止</div>}
  </div>
  return <div className="agent-terminal" role="log" aria-label="智能体执行记录" tabIndex={0}>
    <div className="terminal-title">
      <Icon name="terminal" />{agent ? agent + ' · ' : ''}{nodeId}<span>只读</span>
    </div>
    {trace.filter(event => !isScreen(event)).slice(-800).map(event => {
      const row = line(event)
      return row && <div className={'terminal-line term-' + row[0]} key={event.event_id}>
        <time>{formatTime(event.ts)}</time><b>{row[0]}</b><span>{plain(row[1])}</span>
      </div>
    })}
    {!last && <div className="terminal-note">{stopped ? '此运行没有该节点的执行记录' : '等待节点启动…'}</div>}
    {last?.type === 'node.started' && stopped && <div className="terminal-note">{state === 'cancelled' ? '工作流已停止' : '执行已中断'}</div>}
    {done && reply && <pre className="terminal-reply">{reply}</pre>}
    {done && !reply && !stopped && <div className="terminal-note">等待节点结果写入…</div>}
    {done && failed && stopped && <div className="terminal-note">未能读取最终输出 <button onClick={() => setRetry(n => n + 1)}>重试</button></div>}
  </div>
}
