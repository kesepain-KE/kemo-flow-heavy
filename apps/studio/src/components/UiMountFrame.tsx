import { useEffect, useRef, useState } from 'react'
import type { ModuleInfo, RuntimeEvent, UiMount } from '@kemo/client'

const BRIDGE_PROTOCOL = 'kemo.contracts/ui-bridge/v1'
const MAX_REPLAY_EVENTS = 60
const THEME_KEYS = ['--bg', '--paper', '--canvas', '--ink', '--muted', '--line', '--soft', '--accent']

function themeTokens() {
  const style = getComputedStyle(document.documentElement)
  return Object.fromEntries(THEME_KEYS.map(key => [key, style.getPropertyValue(key).trim()]))
}

/** 动作请求上下文：扩展面板所属注册包与节点，供宿主定位 page/dialog 挂载点。 */
export interface BridgeActionContext {
  package: string
  nodeId: string | null
}

export type BridgeActionHandler = (
  action: string,
  args: Record<string, unknown>,
  context: BridgeActionContext,
) => Promise<{ ok: boolean; error?: string; result?: unknown }>

/** 扩展面板提交人工交互决策（无需宿主 InteractionPanel）。 */
export interface BridgeInteractionDecision {
  interaction_id: string
  decision: Record<string, unknown>
}

export type BridgeInteractionDecisionHandler = (
  message: BridgeInteractionDecision,
  context: BridgeActionContext,
) => Promise<{ ok: boolean; error?: string }>

interface UiMountFrameProps {
  module: ModuleInfo
  mount: UiMount
  /** 当前节点 ID（global_panel 等非节点上下文可为 null）。 */
  nodeId?: string | null
  config: Record<string, unknown>
  onChangeConfig: (config: Record<string, unknown>) => void
  /** 当前运行事件（宿主按上下文过滤后给出），面板可订阅用于运行视图。 */
  events?: RuntimeEvent[]
  runState?: string | null
  /** 面板通过 `action` 请求受控动作（如 run_workflow / validate_workflow / open_dialog）。 */
  onAction?: BridgeActionHandler
  /** 面板通过 `interaction_decision` 直接提交人工决策（自定义决策面板）。 */
  onInteractionDecision?: BridgeInteractionDecisionHandler
}

/**
 * UI Registry & Bridge：扩展提供的 component 面板运行在无 same-origin 的 sandbox
 * iframe 里，只通过 postMessage 与宿主交换契约消息（`kemo.contracts/ui-bridge/v1`）。
 *
 * 消息形状与 `schemas/v1/ui.schema.json` 一致：每条消息都是
 * `{ protocol, type, ...字段 }`，不再套一层 payload。
 */
export function UiMountFrame({
  module,
  mount,
  nodeId,
  config,
  onChangeConfig,
  events = [],
  runState = null,
  onAction,
  onInteractionDecision,
}: UiMountFrameProps) {
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const readyRef = useRef(false)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [hint, setHint] = useState<string | null>(null)
  const [height, setHeight] = useState(220)
  const configRef = useRef(config)
  configRef.current = config
  const eventsRef = useRef(events)
  eventsRef.current = events
  const runStateRef = useRef(runState)
  runStateRef.current = runState
  const sentSeqRef = useRef<number>(-1)
  const actionRef = useRef(onAction)
  actionRef.current = onAction
  const decisionRef = useRef(onInteractionDecision)
  decisionRef.current = onInteractionDecision

  const entry = mount.entry ?? ''
  const owner = mount.resource_package ?? module.package
  const supported = ['read_config', 'write_config', 'read_ports', 'read_runtime', 'runtime_subscribe',
    'interaction_submit', 'open_dialog', 'run_node']
  const capabilities = mount.component
    ? supported.filter((key) => mount.capabilities?.includes(key))
    : supported
  const allowed = (key: string) => capabilities.includes(key)
  const visibleConfig = () => allowed('read_config') ? configRef.current : {}
  const iframeUrl =
    entry.startsWith('ui/') && owner
      ? `/api/packages/${encodeURIComponent(owner)}/ui/${entry.slice(3)}` + (mount.component ? `?v=${encodeURIComponent(mount.resource_version ?? "")}` : "")
      : null

  useEffect(() => {
    if (!iframeUrl) {
      setStatus('error')
      setHint('component 挂载缺少合法的 entry（应以 ui/ 开头）')
      return
    }
    readyRef.current = false
    sentSeqRef.current = -1
    setStatus('loading')
    setHint(null)

    const post = (message: Record<string, unknown>) => {
      frameRef.current?.contentWindow?.postMessage({ protocol: BRIDGE_PROTOCOL, ...message }, '*')
    }

    const sendInit = () => {
      post({
        type: 'init',
        context: {
          bridge_version: BRIDGE_PROTOCOL,
          node: {
            node_id: nodeId ?? module.ref,
            module_ref: module.ref,
            title: mount.title ?? module.display?.name ?? module.ref,
          },
          config: visibleConfig(),
          props: mount.props ?? {},
          ports: allowed('read_ports') ? { inputs: module.inputs, outputs: module.outputs } : undefined,
          capabilities,
          theme: { mode: 'light', tokens: themeTokens() },
          locale: 'zh-CN',
        },
      })
    }

    const sendState = () => {
      post({
        type: 'state',
        config: visibleConfig(),
        status: readyRef.current ? 'ready' : 'loading',
        runtime: allowed('read_runtime') ? { run_state: runStateRef.current, event_count: eventsRef.current.length } : undefined,
      })
    }

    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current
      if (!frame || event.source !== frame.contentWindow) return
      const data = event.data as { protocol?: string; type?: string } & Record<string, unknown>
      if (!data || data.protocol !== BRIDGE_PROTOCOL || typeof data.type !== 'string') return
      switch (data.type) {
        case 'ready': {
          if (readyRef.current) break
          readyRef.current = true
          setStatus('ready')
          sendState()
          if (!allowed('runtime_subscribe')) break
          for (const runtimeEvent of eventsRef.current.slice(-MAX_REPLAY_EVENTS)) {
            post({ type: 'event', events: [runtimeEvent] })
            sentSeqRef.current = Math.max(sentSeqRef.current, runtimeEvent.seq)
          }
          break
        }
        case 'config_patch': {
          if (!allowed('write_config')) break
          const patch = data.patch
          if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
            const next = data.replace === true
              ? (patch as Record<string, unknown>)
              : { ...configRef.current, ...(patch as Record<string, unknown>) }
            onChangeConfig(next)
          }
          break
        }
        case 'action': {
          const action = data.action
          const args = (data.args ?? {}) as Record<string, unknown>
          const requestId = typeof data.request_id === 'string' ? data.request_id : module.ref
          if (typeof action !== 'string' || action.length === 0) break
          const handler = actionRef.current
          const respond = (result: { ok: boolean; error?: string; result?: unknown }) => {
            post({
              type: 'action_result',
              request_id: requestId,
              action,
              ok: result.ok,
              ...(result.error ? { error: result.error } : {}),
              ...(result.result === undefined ? {} : { result: result.result }),
            })
          }
          if (mount.component && !(action === 'open_dialog' && allowed('open_dialog'))) {
            respond({ ok: false, error: '组件未获此动作授权' })
            break
          }
          if (!handler) {
            respond({ ok: false, error: '宿主未开放受控动作' })
            break
          }
          void handler(action, args, { package: module.package, nodeId: nodeId ?? null }).then(
            respond,
            (error: Error) => respond({ ok: false, error: error.message ?? '动作执行失败' }),
          )
          break
        }
        case 'interaction_decision': {
          if (!allowed('interaction_submit')) break
          const interactionId = typeof data.interaction_id === 'string' ? data.interaction_id : ''
          if (interactionId.startsWith('int_native_')) {
            post({ type: 'notify', level: 'error', message: '本机工具授权须由工作台确认' })
            break
          }
          const decision =
            data.decision && typeof data.decision === 'object' && !Array.isArray(data.decision)
              ? (data.decision as Record<string, unknown>)
              : null
          const handler = decisionRef.current
          if (!interactionId || !decision || !handler) {
            post({ type: 'notify', level: 'error', message: '缺少交互 ID 或决策内容' })
            break
          }
          void handler(
            { interaction_id: interactionId, decision },
            { package: module.package, nodeId: nodeId ?? null },
          ).then(
            (result) =>
              post({
                type: 'notify',
                level: result.ok ? 'info' : 'error',
                message: result.ok ? '决策已提交' : (result.error ?? '决策提交失败'),
              }),
            (error: Error) =>
              post({ type: 'notify', level: 'error', message: error.message ?? '决策提交失败' }),
          )
          break
        }
        case 'notify': {
          setHint(typeof data.message === 'string' ? data.message : null)
          break
        }
        case 'resize': {
          const next = data.height
          if (typeof next === 'number' && Number.isFinite(next)) {
            setHeight(Math.min(560, Math.max(80, Math.round(next))))
          }
          break
        }
        default:
          break
      }
    }

    window.addEventListener('message', onMessage)

    // iframe 的 load 可能在 effect 挂载前就完成：加载后再补发几次 init，直到对端 ready。
    const retry = window.setInterval(() => {
      if (readyRef.current) {
        window.clearInterval(retry)
        return
      }
      sendInit()
    }, 600)
    const frame = frameRef.current
    frame?.addEventListener('load', sendInit)
    return () => {
      window.clearInterval(retry)
      window.removeEventListener('message', onMessage)
      frame?.removeEventListener('load', sendInit)
      try {
        frame?.contentWindow?.postMessage({ protocol: BRIDGE_PROTOCOL, type: 'dispose' }, '*')
      } catch {
        // iframe 已卸载时忽略。
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iframeUrl, nodeId, module.ref, mount])

  // 宿主侧配置变化（如 JSON 编辑）同步给扩展面板。
  useEffect(() => {
    if (!readyRef.current || !allowed('read_config')) return
    frameRef.current?.contentWindow?.postMessage(
      { protocol: BRIDGE_PROTOCOL, type: 'config_changed', config },
      '*',
    )
  }, [config])

  // 运行状态与事件：仅增量推送尚未发送过的事件。
  useEffect(() => {
    if (!readyRef.current) return
    const frame = frameRef.current?.contentWindow
    if (!frame) return
    frame.postMessage(
      {
        protocol: BRIDGE_PROTOCOL,
        type: 'state',
        config: visibleConfig(),
        status: 'ready',
        runtime: allowed('read_runtime') ? { run_state: runState, event_count: events.length } : undefined,
      },
      '*',
    )
    if (!allowed('runtime_subscribe')) return
    for (const runtimeEvent of events) {
      if (runtimeEvent.seq <= sentSeqRef.current) continue
      frame.postMessage(
        { protocol: BRIDGE_PROTOCOL, type: 'event', events: [runtimeEvent] },
        '*',
      )
      sentSeqRef.current = runtimeEvent.seq
    }
  }, [events, runState])

  return (
    <div className="inspect-section" data-ui-mount={mount.mount}>
      <div className="inspect-label">
        {mount.title ?? '扩展面板'}
        <span className={`ui-bridge-state ui-bridge-${status}`}>
          {status === 'ready' ? '扩展 UI' : status === 'loading' ? '加载中…' : '不可用'}
        </span>
      </div>
      {hint && <div className="ui-bridge-hint">{hint}</div>}
      {iframeUrl ? (
        <iframe
          key={JSON.stringify([module.ref, nodeId, iframeUrl, mount.component])}
          ref={frameRef}
          className="ui-bridge-frame"
          title={mount.title ?? `${module.ref} 扩展面板`}
          src={iframeUrl}
          sandbox="allow-scripts"
          style={{ height }}
        />
      ) : null}
    </div>
  )
}
