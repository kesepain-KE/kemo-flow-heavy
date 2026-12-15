import { useMemo, useState } from 'react'
import type { ModuleInfo, RunRecord, RuntimeEvent } from '@kemo/client'
import { formatTime } from '../lib/flow'
import { artifactFromEvent } from '../lib/assets'
import { ArtifactPreview } from './ArtifactPreview'
import { UiMountFrame, type BridgeActionHandler, type BridgeInteractionDecisionHandler } from './UiMountFrame'

interface ConsoleProps {
  events: RuntimeEvent[]
  runId: string | null
  runState: string | null
  runs: RunRecord[]
  historyOpen: boolean
  onToggleHistory: () => void
  onSelectRun: (runId: string) => void
  onResumeRun: (runId: string) => void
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
      return `产物 ${String(payload.file_name ?? payload.asset_id ?? payload.artifact_id ?? '')} · ${String(payload.size_bytes ?? '?')}B · ${String(payload.mime_type ?? '')}`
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
      return `workflow ${String(payload.workflow_id ?? '')} rev ${String(payload.revision ?? '')}`
    default:
      return JSON.stringify(payload)
  }
}

export function Console({
  events,
  runId,
  runState,
  runs,
  historyOpen,
  onToggleHistory,
  onSelectRun,
  onResumeRun,
  onClear,
  module,
  nodeId,
  config,
  onChangeConfig,
  onBridgeAction,
  onBridgeInteractionDecision,
}: ConsoleProps) {
  const visible = events.slice(-800)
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
  return (
    <section className="console">
      <div className="console-head">
        <span className="panel-title">运行事件</span>
        <span className="tab-badge">{runId ? runId.slice(0, 24) : 'idle'}</span>
        {runState ? <span className={`status-pill ${runState}`}>{runState}</span> : null}
        <span style={{ marginLeft: 'auto' }} />
        <button className="btn" onClick={onToggleHistory} aria-expanded={historyOpen}>
          历史{runs.length > 0 ? ` · ${runs.length}` : ''}
        </button>
        <button className="btn" onClick={onClear} disabled={events.length === 0}>
          清空
        </button>
      </div>

      {historyOpen ? (
        <div className="run-history" role="list" aria-label="运行历史">
          {runs.length === 0 ? (
            <div className="run-history-empty">暂无运行记录。</div>
          ) : (
            runs.slice(0, 30).map((run) => (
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
                  <span className="run-history-workflow">{run.workflow_id.slice(0, 20)} · r{run.workflow_revision}</span>
                  <span className="run-history-time">{formatTime(run.updated_at)}</span>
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

      <div className="console-body">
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
          <div className="console-empty">运行工作流后，Runtime Event Protocol 事件会实时出现在这里。</div>
        ) : (
          visible.map((event) => {
            const artifact = artifactFromEvent(event)
            return (
              <div className={`log-line tone-${tone(event.type)}`} key={`${event.run_id}-${event.seq}-${event.event_id}`}>
                <span className="log-seq">{event.seq}</span>
                <span className="log-type">
                  {formatTime(event.ts)} · {event.node_id ? `${event.node_id} · ` : ''}
                  {event.type}
                </span>
                <span className="log-msg">{messageOf(event)}</span>
                {artifact ? <ArtifactPreview artifact={artifact} /> : null}
              </div>
            )
          })
        )}
      </div>

      <div className="console-foot">
        <span>events {events.length}</span>
        <span>last seq {events.length > 0 ? events[events.length - 1].seq : 0}</span>
        <span style={{ marginLeft: 'auto' }}>Runtime Event Protocol · kemo.contracts/events/v1</span>
      </div>
    </section>
  )
}
