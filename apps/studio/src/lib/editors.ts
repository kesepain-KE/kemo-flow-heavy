import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import type { Edge, Node, Viewport } from '@xyflow/react'
import type { InteractionSchema, ModuleInfo, WorkflowDocument, RuntimeEvent, RunRecord } from '@kemo/client'
import { docToEdges, docToNodes, type StudioNodeData } from './flow'

export type StudioFlowNode = Node<StudioNodeData>

type PendingInteraction = { interactionId: string; schema: InteractionSchema; busy?: boolean }

// 每个标签按事件顺序维护待处理项；清空控制台不影响交互，后到的请求也不抢占当前表单。
export function applyInteractions(pending: PendingInteraction[], events: RuntimeEvent[]) {
  for (const event of events) {
    if (event.type !== 'node.interaction_requested' && event.type !== 'node.interaction_resolved') continue
    const { interaction_id: id, schema } = event.payload as { interaction_id?: string; schema?: InteractionSchema }
    if (!id) continue
    if (event.type === 'node.interaction_resolved') {
      pending = pending.filter(item => item.interactionId !== id)
    } else if (schema && !pending.some(item => item.interactionId === id)) {
      pending = [...pending, { interactionId: id, schema }]
    }
  }
  return pending
}

type Draft = {
  nodes: StudioFlowNode[]
  edges: Edge[]
  details: Pick<WorkflowDocument, 'name' | 'description' | 'shared_config'>
}
type Frame = Draft & { cursor: symbol }
const frame = ({ nodes, edges, details, cursor }: Editor): Frame => ({ nodes, edges, details, cursor })

function editor(key: number, workflow: WorkflowDocument | null, modules: Map<string, ModuleInfo>) {
  const cursor = Symbol()
  return {
    key, workflow,
    details: {
      name: workflow?.name ?? '未命名工作流',
      description: workflow?.description,
      shared_config: workflow?.shared_config,
    } as Draft['details'],
    cursor, saved: cursor, group: undefined as symbol | undefined,
    past: [] as Frame[], future: [] as Frame[], restores: 0,
    nodes: (workflow ? docToNodes(workflow, modules) : []) as StudioFlowNode[],
    edges: (workflow ? docToEdges(workflow) : []) as Edge[],
    dirty: false, saving: false,
    // 不进入 Draft、撤销栈、工作流或浏览器存储。
    gatewayKeys: new Map<string, { base_url: string; api_key: string }>(),
    runId: null as string | null,
    runState: null as string | null,
    disconnected: false,
    events: [] as RuntimeEvent[], cleared: 0,
    artifactSeq: 0,
    interactions: [] as PendingInteraction[],
    // 非渲染状态也必须隔离：画布位置不能在标签之间共用。
    session: {
      viewport: undefined as Viewport | undefined,
      saving: false,
    },
  }
}
export type Editor = ReturnType<typeof editor>
export const tabName = (tab: Editor) => tab.details.name || '未命名工作流'

type RunTarget = Pick<RunRecord, 'run_id' | 'state'>

export function watchRun(item: Editor, run: RunTarget): Editor {
  if (item.runId === run.run_id) return item
  return {
    ...item, runId: run.run_id, runState: run.state, disconnected: false, events: [], cleared: 0, interactions: [], artifactSeq: 0,
    nodes: item.nodes.map(node => ({ ...node, data: { ...node.data, state: undefined } })),
  }
}

// 文件树重命名已持久化，不应在撤销画布操作时带回旧文件名。
export function renameEditor(item: Editor, name: string, revision: number): Editor {
  if (!item.workflow) return item
  const rename = (f: Frame) => ({ ...f, details: { ...f.details, name } })
  return { ...item, workflow: { ...item.workflow, name, revision }, details: { ...item.details, name },
    past: item.past.map(rename), future: item.future.map(rename) }
}

function restore(item: Editor, direction: 'past' | 'future', modules: Map<string, ModuleInfo>): Editor {
  const next = item[direction].at(-1)
  if (!next) return item
  const opposite = direction === 'past' ? 'future' : 'past'
  const current = new Map(item.nodes.map(node => [node.id, node]))
  const nodes = next.nodes.map(node => {
    const live = current.get(node.id)
    const module = modules.get(node.data.module.ref) ?? { ...node.data.module, ui: [] }
    return { ...node, selected: live?.selected ?? false, dragging: false,
      data: { ...node.data, module, state: live?.data.state } }
  })
  const selected = new Set(item.edges.filter(edge => edge.selected).map(edge => edge.id))
  return {
    ...item, ...next, nodes, edges: next.edges.map(edge => ({ ...edge, selected: selected.has(edge.id) })),
    [direction]: item[direction].slice(0, -1), [opposite]: [...item[opposite], frame(item)],
    group: undefined, restores: item.restores + 1, dirty: next.cursor !== item.saved,
  }
}

export function useEditors(modules: Map<string, ModuleInfo>) {
  const seq = useRef(0)
  const [state, setState] = useState(() => ({ tabs: [editor(0, null, modules)], active: 0 }))
  const { tabs, active } = state
  const tab = tabs.find(item => item.key === active)!
  const hasChanges = tabs.some(item => item.dirty)
  useEffect(() => {
    if (!hasChanges) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [hasChanges])

  useEffect(() => {
    setState(current => ({
      ...current,
      tabs: current.tabs.map(item => ({
        ...item,
        nodes: item.nodes.map(node => {
          const module = modules.get(node.data.module.ref) ?? { ...node.data.module, ui: [] }
          return { ...node, data: { ...node.data, module } }
        }),
      })),
    }))
  }, [modules])

  const activate = useCallback((key: number) => {
    setState(current => current.tabs.some(item => item.key === key) ? { ...current, active: key } : current)
  }, [])
  const open = useCallback((doc: WorkflowDocument, run?: RunTarget) => {
    const blank = editor(++seq.current, doc, modules)
    const next = run ? watchRun(blank, run) : blank
    setState(current => {
      const existing = current.tabs.find(item => item.workflow?.id === doc.id)
      if (existing) return { ...current, active: existing.key }
      const keep = current.tabs.filter(item => item.workflow || item.dirty || item.saving || item.future.length)
      return { tabs: [...keep, next], active: next.key }
    })
  }, [modules])
  const close = useCallback((key: number) => {
    const blank = editor(++seq.current, null, modules)
    setState(current => {
      const index = current.tabs.findIndex(item => item.key === key)
      if (index === -1) return current
      const rest = current.tabs.filter(item => item.key !== key)
      if (!rest.length) return { tabs: [blank], active: blank.key }
      return { tabs: rest, active: current.active === key ? (rest[index] ?? rest[index - 1]).key : current.active }
    })
  }, [modules])

  const updateTab = useCallback((key: number, apply: (item: Editor) => Editor) => {
    setState(current => ({
      ...current, tabs: current.tabs.map(item => {
        if (item.key !== key) return item
        const next = apply(item)
        if (next.nodes === item.nodes || !next.gatewayKeys.size) return next
        const valid = new Map([...next.gatewayKeys].filter(([id, key]) =>
          next.nodes.some(node => node.id === id && node.data.config.base_url === key.base_url)))
        return valid.size === next.gatewayKeys.size ? next : { ...next, gatewayKeys: valid }
      }),
    }))
  }, [])

  // 回调绑定创建它的标签，而非请求返回时的活动标签。关闭后迟到的响应直接失效。
  const actions = useMemo(() => {
    const update = (apply: (item: Editor) => Editor) => updateTab(active, apply)
    function setter<K extends keyof Editor>(key: K) {
      return (value: SetStateAction<Editor[K]>) => update(item => ({
        ...item, [key]: typeof value === 'function' ? value(item[key]) : value,
      }))
    }
    return {
      update, setWorkflow: setter('workflow'), setNodes: setter('nodes'), setEdges: setter('edges'),
      // 文档改变才入栈；选区、视口、事件和运行状态只走 update。一次拖动或连续输入共用一帧。
      edit: (apply: (draft: Draft) => Partial<Draft>, group?: symbol) => {
        const cursor = Symbol()
        update(item => {
          const patch = apply(item)
          if (!Object.keys(patch).length) return item
          const past = group && item.group === group ? item.past : [...item.past.slice(-99), frame(item)]
          return { ...item, ...patch, past, future: [], group, cursor, dirty: true }
        })
      },
      undo: () => update(item => restore(item, 'past', modules)),
      redo: () => update(item => restore(item, 'future', modules)),
    }
  }, [active, updateTab, modules])
  return { tabs, tab, activate, open, close, updateTab, ...actions }
}
