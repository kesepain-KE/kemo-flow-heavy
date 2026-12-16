import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isScreen } from './TerminalScreen'
import { AgentTerminal } from './AgentTerminal'
import type { KemoClient, ModuleInfo, RunRecord, RuntimeEvent } from '@kemo/client'
import { Icon } from './Icon'
import { formatTime } from '../lib/flow'
import { artifactFromEvent, type ArtifactInfo } from '../lib/assets'
import { ArtifactPreview } from './ArtifactPreview'
import { UiMountFrame, type BridgeActionHandler, type BridgeInteractionDecisionHandler } from './UiMountFrame'

interface ConsoleProps {
  onPreview: (files: ArtifactInfo[]) => void
  open: boolean
  onToggle: () => void
  events: RuntimeEvent[]
  runId: string | null
  runState: string | null
  runs: RunRecord[] | null
  historyOpen: boolean
  onToggleHistory: () => void
  onSelectRun: (runId: string) => void
  onResumeRun: (runId: string) => void
  client: KemoClient
  cleared: number
  onClear: () => void
  module: ModuleInfo | null
  nodeId?: string | null
  config: Record<string, unknown>
  onChangeConfig: (config: Record<string, unknown>) => void
  onBridgeAction: BridgeActionHandler
  onBridgeInteractionDecision?: BridgeInteractionDecisionHandler
}

function tone(type: string): string {
  if (type === 'run.finished') return 'ok'
  if (type.endsWith('failed') || type === 'error') return 'error'
  if (type === 'node.log' || type === 'node.progress') return 'log'
  return 'node'
}

const RESUMABLE = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])

function messageOf(event: RuntimeEvent): string {
  const payload = event.payload ?? {}
  switch (event.type) {
    case 'node.log':
      return `${String(payload.level ?? 'info')} · ${String(payload.message ?? '')}`
    case 'node.started':
      return `attempt ${String(payload.attempt ?? 1)}`
    case 'node.progress':
      return `${String(payload.percent ?? '')}% ${String(payload.message ?? '')}`
    case 'node.succeeded':
      return `成功 · ${String(payload.duration_ms ?? '?')}ms`
    case 'node.failed':
      return JSON.stringify(payload.error ?? payload)
    case 'node.artifact':
      return '产物 ' + String(payload.port_id ?? '已生成')
    case 'node.interaction_requested':
      return `等待人工交互 ${String(payload.interaction_id ?? '')} · ${String((payload.schema as { title?: string } | undefined)?.title ?? '')}`
    case 'node.interaction_resolved':
      return `交互已应答 ${String(payload.interaction_id ?? '')} · ${JSON.stringify(payload.decision ?? {})}`
    case 'node.state_changed':
    case 'run.state_changed':
      return `${String(payload.from ?? '?')} → ${String(payload.to ?? '?')}`
    case 'run.finished':
      return `${String(payload.state ?? '?')} · ${String(payload.duration_ms ?? '?')}ms ${payload.error ? JSON.stringify(payload.error) : ''}`
    case 'run.created':
      if (payload.parent_run_id) return (payload.automatic ? '重启后自动接续' : '从检查点恢复') + ' · ' + payload.parent_run_id
      return `workflow ${String(payload.workflow_id ?? '')} rev ${String(payload.revision ?? '')}`
    default:
      return JSON.stringify(payload)
  }
}

export function Console({
  onPreview,
  open,
  onToggle,
  events,
  runId,
  runState,
  runs,
  historyOpen,
  onToggleHistory,
  onSelectRun,
  onResumeRun,
  client, cleared, onClear,
  module,
  nodeId,
  config,
  onChangeConfig,
  onBridgeAction,
  onBridgeInteractionDecision,
}: ConsoleProps) {
  const logs = useMemo(() => events.slice(cleared).filter(event => !isScreen(event)), [events, cleared])
  const visible = logs.slice(-800)
  const [records, setRecords] = useState(false)
  const canInspect = !!runId && !!nodeId && module?.ref === 'kemo.builtin.kemo-gateway/gateway_agent'
  const [terminal, setTerminal] = useState(false)
  const inspecting = canInspect && terminal && !historyOpen
  useLayoutEffect(() => { if (!canInspect || historyOpen) setTerminal(false) }, [canInspect, historyOpen, runId])
  const followKey = 'kemo.studio.follow'
  const [follow, setFollow] = useState(() => {
    try { return localStorage.getItem(followKey) !== 'off' } catch { return true }
  })
  const scrollPaused = useRef(false)
  useLayoutEffect(() => { scrollPaused.current = false }, [runId, nodeId, inspecting, records])
  function pauseReplay() {
    scrollPaused.current = false
    setFollow(false)
  }
  function toggleFollow() {
    scrollPaused.current = false
    setFollow(!follow)
    try { localStorage.setItem(followKey, follow ? 'off' : 'on') } catch { /* 仅当前标签有效 */ }
  }
  const body = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // console_tab / runtime_view 挂载点：注册包面板出现在运行区标签页中。
  const consoleMounts = useMemo(
    () =>
      (module?.ui ?? []).filter(
        (mount) =>
          (mount.mount === 'console_tab' || mount.mount === 'runtime_view') &&
          mount.kind === 'component' &&
          typeof mount.entry === 'string' &&
          mount.entry.length > 0,
      ),
    [module],
  )
  const [activeTab, setActiveTab] = useState(0)
  const currentTab = activeTab <= consoleMounts.length ? activeTab : 0
  const activeMount = currentTab > 0 ? consoleMounts[currentTab - 1] : null
  const outputOpen = open && !historyOpen && (inspecting || !activeMount)
  useLayoutEffect(() => {
    if (!follow || !outputOpen) return
    const pane = body.current!
    const bottom = () => { pane.scrollTop = pane.scrollHeight }
    bottom()
    const observer = new ResizeObserver(bottom)
    observer.observe(pane)
    observer.observe(content.current!)
    return () => observer.disconnect()
  }, [follow, outputOpen, inspecting, records, nodeId, runId, events])
  function showOutput(agent: boolean) {
    setTerminal(agent)
    setRecords(false)
    setActiveTab(0)
    if (historyOpen) onToggleHistory()
    else if (!open || (!agent && !inspecting && !activeMount)) onToggle()
  }
  return (
    <section className={!open ? 'console collapsed' : inspecting ? 'console inspecting' : 'console'}>
      {open && <div className="console-grip" title="拖动调整事件栏高度，双击还原"
        onDoubleClick={event => event.currentTarget.closest<HTMLElement>('.editor')?.style.removeProperty('--console-size')}
        onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId) }}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          const editor = event.currentTarget.closest<HTMLElement>('.editor')!
          const rect = editor.getBoundingClientRect()
          editor.style.setProperty('--console-size', Math.max(108, Math.min(rect.height * 0.66, rect.bottom - event.clientY)) + 'px')
        }} />}
      <div className="console-head">
        <button className="console-toggle" onClick={() => showOutput(false)} aria-expanded={open && !historyOpen && !inspecting} aria-controls="event-body" title="切换事件栏 (Ctrl+J)">
          <Icon name="events" />运行事件<span className="count">{logs.length}</span>
        </button>
        <button className="history-toggle" onClick={onToggleHistory} aria-expanded={historyOpen && open}>
          <Icon name="history" size={14} />历史{historyOpen && runs && <span className="count">{runs.length}</span>}
        </button>
        {canInspect && <button className="terminal-toggle" onClick={() => showOutput(true)}
          aria-expanded={open && inspecting} aria-controls="event-body" title="智能体执行终端（只读）">
          <Icon name="terminal" />智能体执行终端
        </button>}
        <div className="console-actions">
          {inspecting && <button className="terminal-view" aria-pressed={records} onClick={() => setRecords(!records)}
            title={records ? '返回终端画面' : '查看执行记录'}>
            <Icon name={records ? 'terminal' : 'events'} />{records ? '终端画面' : '执行记录'}
          </button>}
          {!historyOpen && (inspecting || !activeMount) && <button className="follow-output" role="switch"
            aria-label="跟随最新输出" aria-checked={follow} onClick={toggleFollow} title="跟随最新输出">
            <Icon name="follow" /><span>跟随最新输出</span><i />
          </button>}
          {!inspecting && <button className="tool clear-events" title="清空事件" aria-label="清空事件" onClick={onClear} disabled={historyOpen || !!activeMount || !visible.length}>
            <Icon name="clear" />
          </button>}
          <button className="tool" onClick={onToggle} aria-expanded={open} aria-label={open ? '折叠事件栏' : '展开事件栏'} title={open ? '折叠事件栏' : '展开事件栏'}>
            <Icon name={open ? 'down' : 'up'} />
          </button>
        </div>
      </div>

      {open && historyOpen ? (
        <div className="run-history" role="list" aria-label="运行历史">
          {!runs ? <div className="run-history-empty">正在读取运行历史…</div> : runs.length === 0 ? (
            <div className="run-history-empty">暂无运行记录。</div>
          ) : (
            runs.map((run) => (
              <div
                className={`run-history-item ${run.run_id === runId ? 'active' : ''}`}
                key={run.run_id}
                role="listitem"
              >
                <button
                  type="button"
                  className="run-history-open"
                  onClick={() => onSelectRun(run.run_id)}
                >
                  <span className={`status-pill ${run.state}`}>{run.state}</span>
                  <span className="run-history-id">{run.run_id.slice(0, 26)}</span>
                  <span className="run-history-workflow">版本 r{run.workflow_revision}</span>
                  <span className="run-history-time">{new Date(run.updated_at).toLocaleDateString()} {formatTime(run.updated_at)}</span>
                </button>
                {RESUMABLE.has(run.state) ? (
                  <button
                    type="button"
                    className="run-history-resume"
                    title="以该运行的检查点恢复：已完成节点不重跑"
                    onClick={() => onResumeRun(run.run_id)}
                  >
                    恢复
                  </button>
                ) : null}
              </div>
            ))
          )}
        </div>
      ) : null}

      <div className="console-body" id="event-body" hidden={!open || historyOpen} ref={body}
        onScroll={event => {
          const pane = event.currentTarget
          if (!outputOpen) return
          const bottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 4
          if (follow && !bottom) {
            scrollPaused.current = inspecting && !records
            setFollow(false)
          } else if (bottom && scrollPaused.current) {
            scrollPaused.current = false
            setFollow(true)
          }
        }}>
        <div ref={content}>
          {inspecting ? <AgentTerminal key={runId + ':' + nodeId} client={client} runId={runId} nodeId={nodeId}
            events={events} state={runState} follow={follow} pause={pauseReplay} records={records} /> : <>
            {consoleMounts.length > 0 ? (
              <div className="console-tabs" role="tablist" aria-label="运行区标签页">
                <button
                  type="button"
                  role="tab"
                  aria-selected={currentTab === 0}
                  className={`console-tab ${currentTab === 0 ? 'active' : ''}`}
                  onClick={() => setActiveTab(0)}
                >
                  事件
                </button>
                {consoleMounts.map((mount, index) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={currentTab === index + 1}
                    className={`console-tab ${currentTab === index + 1 ? 'active' : ''}`}
                    key={`${mount.entry}-${index}`}
                    onClick={() => setActiveTab(index + 1)}
                  >
                    {mount.title ?? (mount.mount === 'runtime_view' ? '运行视图' : '扩展面板')}
                  </button>
                ))}
              </div>
            ) : null}

            {activeMount && module ? (
              <div className="console-tab-panel">
                <UiMountFrame
                  module={module}
                  mount={activeMount}
                  nodeId={nodeId}
                  config={config}
                  onChangeConfig={onChangeConfig}
                  events={visible}
                  runState={runState}
                  onAction={onBridgeAction}
                  onInteractionDecision={onBridgeInteractionDecision}
                />
              </div>
            ) : visible.length === 0 ? (
              <div className="console-empty"><Icon name="terminal" size={17} />等待运行</div>
            ) : (
              visible.map((event) => {
                const artifact = artifactFromEvent(event)
                return (
                  <div className={`log-line tone-${tone(event.type)}`} key={`${event.run_id}-${event.seq}-${event.event_id}`}>
                    <span className="log-seq">{event.seq}</span>
                    <time>{formatTime(event.ts)}</time>
                    <span className="log-content">
                      <span className="log-type">{event.node_id ? event.node_id + ' · ' : ''}{event.type}</span>
                      <span className="log-msg">{messageOf(event)}</span>
                    </span>
                    {artifact ? <ArtifactPreview artifact={artifact} onPreview={onPreview} /> : null}
                  </div>
                )
              })
            )}
          </>}
        </div>
      </div>
    </section>
  )
}
