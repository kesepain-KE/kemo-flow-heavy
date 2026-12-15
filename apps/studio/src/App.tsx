import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  type Connection,
  type Edge,
  type EdgeChange,
  type EdgeTypes,
  type Node,
  type NodeChange,
  type NodeTypes,
  useReactFlow,
} from '@xyflow/react'
import {
  ApiError,
  KemoClient,
  type ConfigInputDefinition,
  type ExtensionSnapshot,
  type InteractionSchema,
  type ModelCatalog,
  type ModelInfo,
  type ModelProbeResult,
  type ModuleInfo,
  type RunRecord,
  type RuntimeEvent,
  type UiMount,
  type WorkflowDocument,
} from '@kemo/client'
import { Palette } from './components/Palette'
import { Inspector } from './components/Inspector'
import { Console } from './components/Console'
import { MarketPanel } from './components/MarketPanel'
import { NodeCard } from './components/NodeCard'
import { KemoEdge } from './components/Edges'
import { InteractionPanel } from './components/InteractionPanel'
import {
  UiMountFrame,
  type BridgeActionContext,
  type BridgeActionHandler,
  type BridgeInteractionDecision,
  type BridgeInteractionDecisionHandler,
} from './components/UiMountFrame'
import {
  defaultConfig,
  docToEdges,
  docToNodes,
  makeNode,
  newEdgeId,
  nodesToDoc,
  portsCompatible,
  type StudioNodeData,
} from './lib/flow'

type StudioFlowNode = Node<StudioNodeData>
type Toast = { id: number; text: string; kind: 'info' | 'error' | 'ok' }

const nodeTypes = { kemoNode: NodeCard } as unknown as NodeTypes
const edgeTypes = { kemoEdge: KemoEdge } as unknown as EdgeTypes

const terminalStates = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])

function pickLocalFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    if (accept) {
      input.accept = accept
    }
    input.style.display = 'none'
    let settled = false
    const finish = (file: File | null) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true })
    input.addEventListener('cancel', () => finish(null), { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

function Workspace() {
  const client = useMemo(() => new KemoClient(), [])
  const flow = useReactFlow()
  const canvasRef = useRef<HTMLDivElement | null>(null)

  const [snapshot, setSnapshot] = useState<ExtensionSnapshot | null>(null)
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | null>(null)
  const [loadingExtensions, setLoadingExtensions] = useState(true)
  const [frameworkPhase, setFrameworkPhase] = useState<number | null>(null)
  const [workflows, setWorkflows] = useState<Array<{ id: string; name: string; revision: number }>>([])
  const [workflow, setWorkflow] = useState<WorkflowDocument | null>(null)
  const [dirty, setDirty] = useState(false)
  const [nodes, setNodes] = useState<StudioFlowNode[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [selection, setSelection] = useState<string | null>(null)
  const [runId, setRunId] = useState<string | null>(null)
  const [runState, setRunState] = useState<string | null>(null)
  const [events, setEvents] = useState<RuntimeEvent[]>([])
  const [toasts, setToasts] = useState<Toast[]>([])
  const [interaction, setInteraction] = useState<{ runId: string; interactionId: string; schema: InteractionSchema } | null>(null)
  const [interactionBusy, setInteractionBusy] = useState(false)
  const [runHistory, setRunHistory] = useState<RunRecord[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [globalPanelsOpen, setGlobalPanelsOpen] = useState(false)
  const [pagesOpen, setPagesOpen] = useState(false)
  const [marketOpen, setMarketOpen] = useState(false)
  const [pageIndex, setPageIndex] = useState(0)
  const [bridgeDialog, setBridgeDialog] = useState<{ module: ModuleInfo; mount: UiMount; nodeId: string | null } | null>(null)
  const resolvedInteractions = useRef<Set<string>>(new Set())
  const lastSeqRef = useRef(0)
  const notifiedRunRef = useRef('')
  const toastSeq = useRef(0)

  const modules = useMemo(() => {
    const map = new Map<string, ModuleInfo>()
    for (const module of snapshot?.modules ?? []) {
      map.set(module.ref, module)
    }
    return map
  }, [snapshot])

  useEffect(() => {
    if (!snapshot) return
    setBridgeDialog(null)
    setNodes((current) => current.map((node) => {
      const module = modules.get(node.data.module.ref) ?? { ...node.data.module, ui: [] }
      return { ...node, data: { ...node.data, module } }
    }))
  }, [modules, snapshot])

  const gatewayMode = modelCatalog?.gateway?.mode === 'enforced'
  const inspectorModels = useMemo<ModelInfo[]>(() => {
    if (modelCatalog && modelCatalog.models.length > 0) return modelCatalog.models
    return snapshot?.models ?? []
  }, [modelCatalog, snapshot])

  const pushToast = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    toastSeq.current += 1
    const toast: Toast = { id: toastSeq.current, text, kind }
    setToasts((current) => [...current, toast])
    window.setTimeout(() => {
      setToasts((current) => current.filter((item) => item.id !== toast.id))
    }, 4200)
  }, [])

  const loadExtensions = useCallback(async () => {
    setLoadingExtensions(true)
    try {
      const health = await client.health()
      setFrameworkPhase(health.phase)
      await client.reloadExtensions()
      const next = await client.extensions()
      setSnapshot(next)
      try {
        setModelCatalog(await client.getModels())
      } catch {
        // 模型目录读取失败不阻断编辑；Inspector 回退到注册包模型。
        setModelCatalog(null)
      }
      if (next.errors.length > 0) {
        pushToast(`注册包加载警告：${next.errors[0].message}`, 'error')
      }
    } catch (error) {
      pushToast(`无法读取注册包：${(error as Error).message}`, 'error')
    } finally {
      setLoadingExtensions(false)
    }
  }, [client, pushToast])

  const loadWorkflow = useCallback(
    async (id: string) => {
      if (!snapshot) return
      try {
        const document = await client.getWorkflow(id)
        const moduleMap = new Map<string, ModuleInfo>()
        for (const module of snapshot.modules) moduleMap.set(module.ref, module)
        setWorkflow(document)
        try {
          setNodes(docToNodes(document, moduleMap))
        } catch (error) {
          pushToast((error as Error).message, 'error')
          setNodes([])
        }
        setEdges(docToEdges(document))
        setSelection(null)
        setDirty(false)
        setRunId(null)
        setRunState(null)
        setEvents([])
        setInteraction(null)
        resolvedInteractions.current.clear()
        lastSeqRef.current = 0
        notifiedRunRef.current = ''
        window.setTimeout(() => flow.fitView({ padding: 0.2, duration: 200 }), 60)
      } catch (error) {
        pushToast(`读取工作流失败：${(error as Error).message}`, 'error')
      }
    },
    [client, flow, pushToast, snapshot],
  )

  // 首次加载：注册包 + 工作流列表
  useEffect(() => {
    let cancelled = false
    void (async () => {
      setLoadingExtensions(true)
      try {
        const health = await client.health()
        if (!cancelled) setFrameworkPhase(health.phase)
        const next = await client.extensions()
        if (!cancelled) setSnapshot(next)
        try {
          const catalog = await client.getModels()
          if (!cancelled) setModelCatalog(catalog)
        } catch {
          if (!cancelled) setModelCatalog(null)
        }
      } catch (error) {
        if (!cancelled) pushToast(`无法读取注册包：${(error as Error).message}`, 'error')
      } finally {
        if (!cancelled) setLoadingExtensions(false)
      }
      try {
        const list = await client.listWorkflows()
        if (!cancelled) setWorkflows(list)
      } catch (error) {
        if (!cancelled) pushToast(`读取工作流失败：${(error as Error).message}`, 'error')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [client, pushToast])

  // 注册包就绪后载入第一条工作流
  useEffect(() => {
    if (!snapshot || workflow || workflows.length === 0) return
    void loadWorkflow(workflows[0].id)
  }, [loadWorkflow, snapshot, workflow, workflows])

  const ensureWorkflow = useCallback(async (): Promise<WorkflowDocument | null> => {
    if (workflow) return workflow
    try {
      const created = await client.createWorkflow('未命名工作流')
      setWorkflow(created.workflow)
      setWorkflows((current) => [...current, { id: created.workflow.id, name: created.workflow.name, revision: created.revision }])
      return created.workflow
    } catch (error) {
      pushToast(`新建工作流失败：${(error as Error).message}`, 'error')
      return null
    }
  }, [client, pushToast, workflow])

  const refreshWorkflows = useCallback(async () => {
    try {
      const list = await client.listWorkflows()
      setWorkflows(list)
      return list
    } catch (error) {
      pushToast(`读取工作流列表失败：${(error as Error).message}`, 'error')
      return []
    }
  }, [client, pushToast])

  const discardChanges = useCallback((): boolean => {
    if (!dirty) return true
    return window.confirm('当前工作流有未保存修改，放弃修改并继续？')
  }, [dirty])

  const newWorkflow = useCallback(async () => {
    if (!discardChanges()) return
    try {
      const created = await client.createWorkflow('未命名工作流')
      pushToast('已新建工作流', 'ok')
      const list = await refreshWorkflows()
      const target = list.find((item) => item.id === created.workflow.id)
      await loadWorkflow(target?.id ?? created.workflow.id)
    } catch (error) {
      pushToast(`新建工作流失败：${(error as Error).message}`, 'error')
    }
  }, [client, discardChanges, loadWorkflow, pushToast, refreshWorkflows])

  const removeWorkflow = useCallback(async () => {
    if (!workflow) return
    if (!window.confirm(`删除工作流「${workflow.name}」？该操作不可撤销。`)) return
    try {
      await client.deleteWorkflow(workflow.id)
      pushToast('已删除工作流', 'ok')
      const list = await refreshWorkflows()
      setWorkflow(null)
      setNodes([])
      setEdges([])
      setSelection(null)
      setDirty(false)
      setRunId(null)
      setRunState(null)
      setEvents([])
      setInteraction(null)
      resolvedInteractions.current.clear()
      lastSeqRef.current = 0
      if (list.length > 0) await loadWorkflow(list[0].id)
    } catch (error) {
      pushToast(`删除工作流失败：${(error as Error).message}`, 'error')
    }
  }, [client, loadWorkflow, pushToast, refreshWorkflows, workflow])

  const save = useCallback(async (): Promise<WorkflowDocument | null> => {
    const base = await ensureWorkflow()
    if (!base) return null
    const document = nodesToDoc(base, nodes, edges)
    try {
      const result = await client.updateWorkflow(document)
      setWorkflow(result.workflow)
      setDirty(false)
      setWorkflows((current) => {
        const next = current.filter((item) => item.id !== result.workflow.id)
        next.push({ id: result.workflow.id, name: result.workflow.name, revision: result.revision })
        return next
      })
      pushToast(`已保存 · revision ${result.revision}`, 'ok')
      return result.workflow
    } catch (error) {
      const message = error instanceof ApiError ? error.message : (error as Error).message
      pushToast(`保存失败：${message}`, 'error')
      return null
    }
  }, [client, edges, ensureWorkflow, nodes, pushToast])

  const validate = useCallback(async () => {
    const saved = await save()
    if (!saved) return
    try {
      const report = await client.validateWorkflow(saved.id)
      if (report.valid) {
        pushToast(`校验通过 · ${report.node_count ?? nodes.length} 节点 / ${report.edge_count ?? edges.length} 连线`, 'ok')
      } else {
        pushToast(`校验失败：${report.problems[0] ?? '未知问题'}`, 'error')
      }
    } catch (error) {
      pushToast(`校验失败：${(error as Error).message}`, 'error')
    }
  }, [client, edges.length, nodes.length, pushToast, save])

  const pollRun = useCallback(
    async (id: string): Promise<string | null> => {
      const pullEvents = async (): Promise<number> => {
        const data = await client.getRunEvents(id, lastSeqRef.current)
        if (data.events.length > 0) {
          lastSeqRef.current = data.last_seq
          setEvents((current) => {
            const seen = new Set(current.map((event) => event.seq))
            return [...current, ...data.events.filter((event) => !seen.has(event.seq))]
          })
        }
        return data.events.length
      }
      try {
        await pullEvents()
        const run = await client.getRun(id)
        setRunState(run.state)
        if (terminalStates.has(run.state)) {
          // 终态与最后一批事件可能在不同请求间交错：读到终态后再补拉一次，
          // 保证运行结束前产生的事件（尤其远程/常驻执行器的日志与产物事件）不丢。
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const pulled = await pullEvents()
            if (pulled === 0) break
          }
          const key = `${id}:${run.state}`
          if (notifiedRunRef.current !== key) {
            notifiedRunRef.current = key
            if (run.state === 'failed') {
              pushToast(`运行失败：${run.error?.message ?? '未知错误'}`, 'error')
            } else if (run.state === 'succeeded') {
              pushToast('运行成功', 'ok')
            }
          }
        }
        return run.state
      } catch {
        // 轮询期间宿主重启等瞬时失败忽略，下一轮继续
        return null
      }
    },
    [client, pushToast],
  )

  useEffect(() => {
    if (!runId) return
    let stopped = false
    let timer = 0
    const tick = async () => {
      if (stopped) return
      // 单次轮询内完成事件与状态读取：状态与事件同源，避免「状态读到 running、
      // 紧接着的独立查询读到终态」时把终态丢掉（运行极快或常驻执行器复用进程时窗口很小）。
      const state = await pollRun(runId)
      if (stopped) return
      if (state && terminalStates.has(state)) return
      // 上一次请求结束后再安排下一次，慢请求不会重叠。
      timer = window.setTimeout(() => void tick(), 700)
    }
    void tick()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [pollRun, runId])

  // 事件 → 节点状态
  useEffect(() => {
    const updates = new Map<string, string>()
    for (const event of events) {
      if (event.type === 'node.state_changed' && event.node_id) {
        const to = (event.payload as { to?: string }).to
        if (to) updates.set(event.node_id, to)
      }
    }
    if (updates.size === 0) return
    setNodes((current) =>
      current.map((node) => {
        const state = updates.get(node.id)
        if (!state || node.data.state === state) return node
        return { ...node, data: { ...node.data, state } }
      }),
    )
  }, [events])

  // 事件 → 人工交互面板
  useEffect(() => {
    if (!runId) return
    for (const event of events) {
      if (event.type === 'node.interaction_resolved') {
        const payload = event.payload as { interaction_id?: string }
        if (payload.interaction_id) {
          resolvedInteractions.current.add(payload.interaction_id)
          setInteraction((current) =>
            current && current.interactionId === payload.interaction_id ? null : current,
          )
        }
      }
      if (event.type === 'node.interaction_requested') {
        const payload = event.payload as { interaction_id?: string; schema?: InteractionSchema }
        if (!payload.interaction_id || !payload.schema || resolvedInteractions.current.has(payload.interaction_id)) {
          continue
        }
        setInteraction({
          runId: event.run_id,
          interactionId: payload.interaction_id,
          schema: payload.schema,
        })
      }
    }
  }, [events, runId])

  const startRun = useCallback(async () => {
    const saved = await save()
    if (!saved) return
    try {
      setEvents([])
      setInteraction(null)
      resolvedInteractions.current.clear()
      lastSeqRef.current = 0
      notifiedRunRef.current = ''
      const created = await client.createRun(saved.id)
      setRunId(created.run_id)
      setRunState('running')
      pushToast(`运行已启动 · ${created.run_id}`, 'info')
    } catch (error) {
      const message = error instanceof ApiError ? error.message : (error as Error).message
      pushToast(`运行失败：${message}`, 'error')
    }
  }, [client, pushToast, save])

  const cancelRun = useCallback(async () => {
    if (!runId) return
    try {
      await client.cancelRun(runId)
      pushToast('已请求取消', 'info')
    } catch (error) {
      pushToast(`取消失败：${(error as Error).message}`, 'error')
    }
  }, [client, pushToast, runId])

  const submitInteraction = useCallback(
    async (decision: Record<string, unknown>) => {
      if (!interaction) return
      setInteractionBusy(true)
      try {
        await client.respondInteraction(interaction.runId, interaction.interactionId, decision)
        resolvedInteractions.current.add(interaction.interactionId)
        setInteraction(null)
        pushToast('已提交决策', 'ok')
      } catch (error) {
        pushToast(`提交决策失败：${(error as Error).message}`, 'error')
      } finally {
        setInteractionBusy(false)
      }
    },
    [client, interaction, pushToast],
  )

  const toggleRunHistory = useCallback(async () => {
    if (historyOpen) {
      setHistoryOpen(false)
      return
    }
    try {
      const data = await client.listRuns()
      setRunHistory(data.runs)
      setHistoryOpen(true)
    } catch (error) {
      pushToast(`读取运行历史失败：${(error as Error).message}`, 'error')
    }
  }, [client, historyOpen, pushToast])

  const openHistoricalRun = useCallback(
    async (id: string) => {
      try {
        const page = await client.getRunEvents(id, 0, 1000)
        const run = await client.getRun(id)
        setEvents(page.events)
        lastSeqRef.current = page.last_seq
        setRunId(id)
        setRunState(run.state)
        setInteraction(null)
        resolvedInteractions.current.clear()
        notifiedRunRef.current = `${id}:${run.state}`
        setHistoryOpen(false)
      } catch (error) {
        pushToast(`读取运行失败：${(error as Error).message}`, 'error')
      }
    },
    [client, pushToast],
  )

  const resumeRun = useCallback(
    async (parentId: string) => {
      try {
        const created = await client.resumeRun(parentId)
        setRunState('running')
        await openHistoricalRun(created.run_id)
        pushToast(`已从检查点恢复 · ${created.run_id}`, 'ok')
      } catch (error) {
        const message = error instanceof ApiError ? error.message : (error as Error).message
        pushToast(`恢复失败：${message}`, 'error')
      }
    },
    [client, openHistoricalRun, pushToast],
  )

  const addModule = useCallback(
    (moduleRef: string) => {
      const module = modules.get(moduleRef)
      if (!module) {
        pushToast(`模块未注册：${moduleRef}`, 'error')
        return
      }
      const rect = canvasRef.current?.getBoundingClientRect()
      const center = rect
        ? flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
        : { x: 260, y: 200 }
      const offset = nodes.length * 26
      const node = makeNode(module, { x: center.x - 108 + offset, y: center.y - 70 + offset })
      setNodes((current) => [
        ...current,
        { id: node.id, type: 'kemoNode', position: node.position, data: { label: node.label ?? module.display.name, module, config: node.config } },
      ])
      setDirty(true)
    },
    [flow, modules, nodes.length, pushToast],
  )

  const onConnect = useCallback(
    (connection: Connection) => {
      const sourceNode = nodes.find((node) => node.id === connection.source)
      const targetNode = nodes.find((node) => node.id === connection.target)
      if (!sourceNode || !targetNode) return

      // 控制边：路由节点发出信号，门控任意节点的 control 入口。
      if (connection.targetHandle === 'control') {
        const sourceModule = sourceNode.data.module
        const control = (sourceModule.control ?? {}) as { emits?: string[] }
        const emitted = Array.isArray(control.emits) ? control.emits : []
        const signal = connection.sourceHandle ?? ''
        if (!emitted.includes(signal)) {
          pushToast('控制边只能从节点声明的控制信号出发', 'error')
          return
        }
        setEdges((current) => [
          ...current,
          {
            id: newEdgeId(),
            source: sourceNode.id,
            target: targetNode.id,
            sourceHandle: signal,
            targetHandle: 'control',
            type: 'kemoEdge',
            data: { port: signal, kind: 'control', label: '' },
          },
        ])
        setDirty(true)
        return
      }

      const sourceModule = sourceNode.data.module
      const targetModule = targetNode.data.module

      // 配置边：无 implementation 的配置模块（prompt/api_config/custom_config）向消费方的 config input 提供配置。
      const configInputs = (targetModule.config_inputs ?? []) as ConfigInputDefinition[]
      const configInput = configInputs.find((input) => input.id === connection.targetHandle)
      if (configInput) {
        if (sourceModule.implementation) {
          pushToast('配置边只能从配置模块出发', 'error')
          return
        }
        if (sourceModule.module_type !== configInput.module_type) {
          pushToast(
            `配置类型不匹配：${sourceModule.module_type} 不能绑定到 ${configInput.module_type}`,
            'error',
          )
          return
        }
        const configPort = (sourceModule.outputs ?? []).find(
          (port) => port.id === connection.sourceHandle,
        )
        if (!configPort) {
          pushToast('请在配置模块右侧选择配置输出端口', 'error')
          return
        }
        if (!configInput.multiple) {
          const bound = edges.some(
            (edge) =>
              edge.target === targetNode.id &&
              edge.targetHandle === configInput.id &&
              (edge.data as { kind?: string } | undefined)?.kind === 'config',
          )
          if (bound) {
            pushToast(`配置输入 ${configInput.id} 只允许一个绑定`, 'error')
            return
          }
        }
        setEdges((current) => [
          ...current,
          {
            id: newEdgeId(),
            source: sourceNode.id,
            target: targetNode.id,
            sourceHandle: configPort.id,
            targetHandle: configInput.id,
            type: 'kemoEdge',
            data: { port: configPort.id, kind: 'config', label: '' },
          },
        ])
        setDirty(true)
        return
      }

      const sourcePort = (sourceModule.outputs ?? []).find((port) => port.id === connection.sourceHandle)
      const targetPort = (targetModule.inputs ?? []).find((port) => port.id === connection.targetHandle)
      if (!sourcePort || !targetPort) {
        pushToast('端口不匹配：请从输出端口拖到输入端口', 'error')
        return
      }
      if (!targetModule.implementation) {
        pushToast('配置模块不参与数据流，只能提供配置边', 'error')
        return
      }
      const compatible = portsCompatible(sourcePort, targetPort)
      if (!compatible.ok) {
        pushToast(`无法连接：${compatible.reason ?? '端口不兼容'}`, 'error')
        return
      }
      setEdges((current) => [
        ...current,
        {
          id: newEdgeId(),
          source: sourceNode.id,
          target: targetNode.id,
          sourceHandle: sourcePort.id,
          targetHandle: targetPort.id,
          type: 'kemoEdge',
          data: { port: sourcePort.id, kind: 'data', label: '' },
        },
      ])
      setDirty(true)
    },
    [nodes, pushToast],
  )

  const onDrop = useCallback(
    (event: DragEvent) => {
      event.preventDefault()
      const moduleRef = event.dataTransfer.getData('application/kemo-module')
      if (!moduleRef) return
      const module = modules.get(moduleRef)
      if (!module) return
      const position = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      const node = makeNode(module, { x: position.x - 108, y: position.y - 40 })
      setNodes((current) => [
        ...current,
        { id: node.id, type: 'kemoNode', position: node.position, data: { label: node.label ?? module.display.name, module, config: node.config ?? defaultConfig(module) } },
      ])
      setDirty(true)
    },
    [flow, modules],
  )

  const onNodesDelete = useCallback((deleted: Node[]) => {
    const ids = new Set(deleted.map((node) => node.id))
    setEdges((current) => current.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target)))
    setSelection((current) => (current && ids.has(current) ? null : current))
    setDirty(true)
  }, [])

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    setNodes((current) => applyNodeChanges(changes, current) as StudioFlowNode[])
  }, [])

  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    setEdges((current) => applyEdgeChanges(changes, current))
    if (changes.some((change) => change.type === 'remove')) {
      setDirty(true)
    }
  }, [])

  const selectedNode = nodes.find((node) => node.id === selection) ?? null
  const selectedData = selectedNode?.data ?? null
  const running = runState === 'running' || runState === 'cancelling' || runState === 'created'

  const updateSelected = useCallback(
    (updater: (data: StudioNodeData) => StudioNodeData) => {
      if (!selection) return
      setNodes((current) =>
        current.map((node) => (node.id === selection ? { ...node, data: updater(node.data) } : node)),
      )
      setDirty(true)
    },
    [selection],
  )

  const deleteSelected = useCallback(() => {
    if (!selection) return
    const target = nodes.find((node) => node.id === selection)
    if (target) onNodesDelete([target])
    setNodes((current) => current.filter((node) => node.id !== selection))
    setSelection(null)
  }, [nodes, onNodesDelete, selection])

  // 配置模块（无 implementation 的静态配置节点）在工作流内按模块引用聚合共享配置。
  const configProviders = useMemo(
    () =>
      nodes
        .filter((node) => !node.data.module.implementation)
        .map((node) => ({ nodeId: node.id, ref: node.data.module.ref, label: node.data.label })),
    [nodes],
  )

  const updateSharedConfig = useCallback((ref: string, value: Record<string, unknown>) => {
    setWorkflow((current) =>
      current
        ? { ...current, shared_config: { ...(current.shared_config ?? {}), [ref]: value } }
        : current,
    )
    setDirty(true)
  }, [])

  // Bridge：选中节点的运行事件（含 run 级事件），用于扩展面板订阅运行视图。
  const bridgeEvents = useMemo(() => {
    const selectedId = selectedNode?.id
    return events
      .filter((event) => event.node_id == null || event.node_id === selectedId)
      .slice(-60)
  }, [events, selectedNode?.id])

  // 独立页面 / 弹窗 / 全局面板订阅整条运行的最近事件，便于自定义面板自行识别交互。
  const allBridgeEvents = useMemo(() => events.slice(-80), [events])

  // 全局面板：工作流内任意模块声明的 global_panel 挂载点，通过顶栏「扩展面板」打开。
  const globalPanels = useMemo(
    () =>
      nodes.flatMap((node) =>
        (node.data.module.ui ?? [])
          .filter(
            (mount) =>
              mount.mount === 'global_panel' &&
              mount.kind === 'component' &&
              typeof mount.entry === 'string' &&
              mount.entry.length > 0,
          )
          .map((mount, index) => ({ node, mount, key: `${node.id}-${mount.entry}-${index}` })),
      ),
    [nodes],
  )

  // 独立页面：工作流内模块声明的 page 挂载点，通过顶栏「扩展页面」打开。
  const pageMounts = useMemo(
    () =>
      nodes.flatMap((node) =>
        (node.data.module.ui ?? [])
          .filter(
            (mount) =>
              mount.mount === 'page' &&
              mount.kind === 'component' &&
              typeof mount.entry === 'string' &&
              mount.entry.length > 0,
          )
          .map((mount, index) => ({ node, mount, key: `${node.id}-page-${index}` })),
      ),
    [nodes],
  )

  const updateNodeConfig = useCallback((nodeId: string, config: Record<string, unknown>) => {
    setNodes((current) =>
      current.map((node) => (node.id === nodeId ? { ...node, data: { ...node.data, config } } : node)),
    )
    setDirty(true)
  }, [])

  // 定位注册包声明的 dialog 挂载点（优先按标题匹配），供 `open_dialog` 动作使用。
  const findDialogMount = useCallback(
    (packageId: string, wantedTitle?: string) => {
      const candidates: Array<{ module: ModuleInfo; mount: UiMount }> = []
      const seen = new Set<string>()
      const addModule = (module: ModuleInfo) => {
        if (module.package !== packageId || seen.has(module.ref)) return
        seen.add(module.ref)
        for (const mount of module.ui ?? []) {
          if (mount.mount === 'dialog' && mount.kind === 'component' && typeof mount.entry === 'string' && mount.entry.length > 0) {
            candidates.push({ module, mount })
          }
        }
      }
      for (const node of nodes) addModule(node.data.module)
      for (const module of snapshot?.modules ?? []) addModule(module)
      if (wantedTitle) {
        const matched = candidates.find(({ mount }) => mount.title === wantedTitle)
        if (matched) return matched
      }
      return candidates[0] ?? null
    },
    [nodes, snapshot],
  )

  // 扩展面板通过 `action` 请求的受控动作白名单。
  const handleBridgeAction = useCallback<BridgeActionHandler>(
    async (action, args, context: BridgeActionContext) => {
      if (action === 'run_workflow') {
        await startRun()
        return { ok: true }
      }
      if (action === 'validate_workflow') {
        await validate()
        return { ok: true }
      }
      if (action === 'open_dialog') {
        const wanted = typeof args.dialog === 'string' ? args.dialog : undefined
        const found = findDialogMount(context.package, wanted)
        if (!found) return { ok: false, error: `注册包未声明 dialog 挂载点：${context.package}` }
        setBridgeDialog({ module: found.module, mount: found.mount, nodeId: context.nodeId })
        return { ok: true }
      }
      if (action === 'request_asset_upload') {
        if (!context.nodeId) return { ok: false, error: '该动作需要节点上下文' }
        const file = await pickLocalFile(typeof args.accept === 'string' ? args.accept : '')
        if (!file) return { ok: false, error: '已取消选择文件' }
        try {
          const { asset } = await client.uploadAsset(file, {
            fileName: file.name,
            mimeType: file.type || undefined,
            source: 'studio-upload',
          })
          updateNodeConfig(context.nodeId, {
            asset_id: asset.asset_id,
            mime_type: asset.mime_type,
            size_bytes: asset.size_bytes,
            file_name: asset.file_name ?? file.name,
          })
          pushToast(`已上传资产 ${asset.file_name ?? file.name}`, 'ok')
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : '上传失败' }
        }
      }
      if (action === 'list_models') {
        try {
          const catalog = await client.getModels()
          return { ok: true, result: catalog }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : '读取模型列表失败' }
        }
      }
      if (action === 'probe_model') {
        try {
          const result = await client.probeModel({
            adapter: typeof args.adapter === 'string' ? args.adapter : undefined,
            base_url: typeof args.base_url === 'string' ? args.base_url : undefined,
            model: typeof args.model === 'string' ? args.model : undefined,
            api_key: typeof args.api_key === 'string' ? args.api_key : undefined,
            timeout_seconds: typeof args.timeout_seconds === 'number' ? args.timeout_seconds : undefined,
          })
          return { ok: true, result }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : '模型探活失败' }
        }
      }
      return { ok: false, error: `宿主未开放动作：${action}` }
    },
    [client, findDialogMount, pushToast, startRun, updateNodeConfig, validate],
  )

  // 检查器里的「检测连接」：通过注册包提供的 API 适配器探活模型端点。
  const handleProbeModel = useCallback(
    async (config: Record<string, unknown>): Promise<ModelProbeResult> => {
      try {
        return await client.probeModel({
          base_url: typeof config.base_url === 'string' ? config.base_url : undefined,
          model: typeof config.model === 'string' ? config.model : undefined,
          api_key: typeof config.check_api_key === 'string' ? config.check_api_key : undefined,
        })
      } catch (error) {
        return {
          ok: false,
          error: { code: 'probe_failed', message: error instanceof Error ? error.message : '模型探活失败' },
        }
      }
    },
    [client],
  )

  // 扩展面板直接提交人工交互决策（自定义决策面板）。
  const handleBridgeInteractionDecision = useCallback<BridgeInteractionDecisionHandler>(
    async (message: BridgeInteractionDecision) => {
      if (!runId) return { ok: false, error: '当前没有进行中的运行' }
      try {
        await client.respondInteraction(runId, message.interaction_id, message.decision)
        resolvedInteractions.current.add(message.interaction_id)
        setInteraction(null)
        pushToast('扩展面板已提交决策', 'ok')
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `提交决策失败：${(error as Error).message}` }
      }
    },
    [client, pushToast, runId],
  )

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <span className="brand-mark">
            KEMO<span>·</span>FLOW<span>·</span>HEAVY
          </span>
          <span className="brand-version">v{snapshot?.framework_version ?? '0.1.0'} · phase {frameworkPhase ?? '—'}</span>
        </div>

        <div className="workflow-picker">
          <select
            aria-label="选择工作流"
            value={workflow?.id ?? ''}
            disabled={!!running}
            onChange={(event) => {
              if (!event.target.value || event.target.value === workflow?.id) return
              if (!discardChanges()) {
                event.target.value = workflow?.id ?? ''
                return
              }
              void loadWorkflow(event.target.value)
            }}
          >
            {workflows.length === 0 ? <option value="">（无工作流）</option> : null}
            {workflows.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · r{item.revision}
              </option>
            ))}
          </select>
          <button className="btn btn-compact" aria-label="新建工作流" onClick={() => void newWorkflow()} disabled={!!running || loadingExtensions}>
            新建
          </button>
          <button
            className="btn btn-compact"
            aria-label="删除当前工作流"
            onClick={() => void removeWorkflow()}
            disabled={!!running || loadingExtensions || !workflow}
          >
            删除
          </button>
          <span className="workflow-name">
            {workflow?.description
              ? workflow.description
              : `${workflow?.name ?? '未加载工作流'} · ${nodes.length} 节点`}
          </span>
          {dirty ? <span className="dirty-dot" title="有未保存修改" /> : null}
        </div>

        <div className="header-actions">
          {pageMounts.length > 0 ? (
            <button
              className="btn"
              aria-label="扩展页面"
              onClick={() => {
                setPageIndex(0)
                setPagesOpen(true)
              }}
            >
              扩展页面
            </button>
          ) : null}
          {globalPanels.length > 0 ? (
            <button className="btn" aria-label="扩展面板" onClick={() => setGlobalPanelsOpen(true)}>
              扩展面板
            </button>
          ) : null}
          <button className="btn" aria-label="扩展市场" onClick={() => setMarketOpen(true)}>
            市场
          </button>
          <button className="btn" onClick={() => void validate()} disabled={!!running}>
            校验
          </button>
          <button className="btn" onClick={() => void save()} disabled={!!running}>
            保存
          </button>
          {running ? (
            <button className="btn danger" onClick={() => void cancelRun()}>
              取消运行
            </button>
          ) : (
            <button className="btn accent" onClick={() => void startRun()} disabled={nodes.length === 0}>
              运行
            </button>
          )}
          {runState ? <span className={`status-pill ${runState}`}>{runState}</span> : null}
        </div>
      </header>

      <Palette
        packages={snapshot?.packages ?? []}
        modules={snapshot?.modules ?? []}
        loading={loadingExtensions}
        onAdd={addModule}
        onReload={() => void loadExtensions()}
      />

      <main className="canvas" ref={canvasRef} onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodesDelete={onNodesDelete}
          onConnect={onConnect}
          onNodeClick={(_, node) => setSelection(node.id)}
          onPaneClick={() => setSelection(null)}
          defaultEdgeOptions={{
            markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18, color: '#8a8a80' },
            style: { stroke: '#b9b9b1', strokeWidth: 1.5 },
          }}
          proOptions={{ hideAttribution: true }}
          minZoom={0.3}
          maxZoom={1.8}
          fitView
          fitViewOptions={{ padding: 0.25 }}
        >
          <Background gap={22} size={1} color="#e3e3dc" />
          <Controls showInteractive={false} />
        </ReactFlow>

        <div className="canvas-overlay">
          <div className="canvas-tools">
            <button className="btn" onClick={() => flow.fitView({ padding: 0.2, duration: 220 })}>
              适配视图
            </button>
          </div>
        </div>

        {nodes.length === 0 ? (
          <div className="canvas-empty">
            <h2>从注册包开始搭一条管线</h2>
            <p>
              左侧模块来自 `extensions/` 下的注册包；拖入画布，连接端口，填写配置，保存后即可由 Rust
              内核执行。当前已发现 {snapshot?.modules.length ?? 0} 个模块。
            </p>
          </div>
        ) : null}
      </main>

      <Inspector
        module={selectedData?.module ?? null}
        nodeId={selectedNode?.id ?? null}
        label={selectedData?.label ?? ''}
        config={selectedData?.config ?? {}}
        sharedConfig={(workflow?.shared_config ?? {}) as Record<string, Record<string, unknown>>}
        providers={configProviders}
        models={inspectorModels}
        gatewayMode={gatewayMode}
        onChangeLabel={(label) => updateSelected((data) => ({ ...data, label }))}
        onChangeConfig={(config) => updateSelected((data) => ({ ...data, config }))}
        onChangeSharedConfig={updateSharedConfig}
        onProbeModel={handleProbeModel}
        onDelete={deleteSelected}
        bridgeEvents={bridgeEvents}
        runState={runState}
        onBridgeAction={handleBridgeAction}
        onBridgeInteractionDecision={handleBridgeInteractionDecision}
      />

      <Console
        events={events}
        runId={runId}
        runState={runState}
        runs={runHistory}
        historyOpen={historyOpen}
        onToggleHistory={() => void toggleRunHistory()}
        onSelectRun={(id) => void openHistoricalRun(id)}
        onResumeRun={(id) => void resumeRun(id)}
        onClear={() => setEvents([])}
        module={selectedData?.module ?? null}
        nodeId={selectedNode?.id ?? null}
        config={selectedData?.config ?? {}}
        onChangeConfig={(config) => updateSelected((data) => ({ ...data, config }))}
        onBridgeAction={handleBridgeAction}
        onBridgeInteractionDecision={handleBridgeInteractionDecision}
      />

      {interaction ? (
        <InteractionPanel
          schema={interaction.schema}
          busy={interactionBusy}
          onSubmit={(decision) => void submitInteraction(decision)}
          onCancel={() => {
            setInteraction(null)
            void cancelRun()
          }}
        />
      ) : null}

      {marketOpen ? (
        <MarketPanel
          client={client}
          onClose={() => setMarketOpen(false)}
          onChanged={(next) => setSnapshot(next)}
          onToast={(text, kind) => pushToast(text, kind)}
        />
      ) : null}

      {globalPanelsOpen ? (
        <div className="bridge-panel-backdrop" role="dialog" aria-label="扩展面板" onClick={() => setGlobalPanelsOpen(false)}>
          <div className="bridge-panel" onClick={(event) => event.stopPropagation()}>
            <div className="bridge-panel-head">
              <span className="panel-title">扩展面板 · global_panel</span>
              <button className="btn btn-compact" onClick={() => setGlobalPanelsOpen(false)}>
                关闭
              </button>
            </div>
            <div className="bridge-panel-body">
              {globalPanels.map(({ node, mount, key }) => (
                <UiMountFrame
                  key={key}
                  module={node.data.module}
                  mount={mount}
                  nodeId={node.id}
                  config={node.data.config}
                  onChangeConfig={(config) => updateNodeConfig(node.id, config)}
                  events={allBridgeEvents}
                  runState={runState}
                  onAction={handleBridgeAction}
                  onInteractionDecision={handleBridgeInteractionDecision}
                />
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {pagesOpen && pageMounts.length > 0 ? (
        <div className="bridge-page-backdrop" role="dialog" aria-label="扩展页面" onClick={() => setPagesOpen(false)}>
          <div className="bridge-page" onClick={(event) => event.stopPropagation()}>
            <div className="bridge-page-head">
              <span className="panel-title">扩展页面 · page</span>
              <button className="btn btn-compact" onClick={() => setPagesOpen(false)}>
                关闭
              </button>
            </div>
            {pageMounts.length > 1 ? (
              <div className="bridge-page-tabs">
                {pageMounts.map(({ mount, key }, index) => (
                  <button
                    key={key}
                    className={`bridge-page-tab ${index === pageIndex ? 'active' : ''}`}
                    onClick={() => setPageIndex(index)}
                  >
                    {mount.title ?? `页面 ${index + 1}`}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="bridge-page-body">
              {(() => {
                const active = pageMounts[Math.min(pageIndex, pageMounts.length - 1)]
                if (!active) return null
                return (
                  <UiMountFrame
                    module={active.node.data.module}
                    mount={active.mount}
                    nodeId={active.node.id}
                    config={active.node.data.config}
                    onChangeConfig={(config) => updateNodeConfig(active.node.id, config)}
                    events={allBridgeEvents}
                    runState={runState}
                    onAction={handleBridgeAction}
                    onInteractionDecision={handleBridgeInteractionDecision}
                  />
                )
              })()}
            </div>
          </div>
        </div>
      ) : null}

      {bridgeDialog ? (
        <div className="bridge-dialog-backdrop" role="dialog" aria-label="扩展弹窗" onClick={() => setBridgeDialog(null)}>
          <div className="bridge-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="bridge-dialog-head">
              <span className="panel-title">扩展弹窗 · {bridgeDialog.mount.title ?? 'dialog'}</span>
              <button className="btn btn-compact" onClick={() => setBridgeDialog(null)}>
                关闭
              </button>
            </div>
            <div className="bridge-dialog-body">
              {(() => {
                const dialogNode = bridgeDialog.nodeId
                  ? (nodes.find((node) => node.id === bridgeDialog.nodeId) ?? null)
                  : null
                return (
                  <UiMountFrame
                    module={bridgeDialog.module}
                    mount={bridgeDialog.mount}
                    nodeId={dialogNode?.id ?? bridgeDialog.nodeId}
                    config={dialogNode?.data.config ?? {}}
                    onChangeConfig={(config) => {
                      if (dialogNode) updateNodeConfig(dialogNode.id, config)
                    }}
                    events={allBridgeEvents}
                    runState={runState}
                    onAction={handleBridgeAction}
                    onInteractionDecision={handleBridgeInteractionDecision}
                  />
                )
              })()}
            </div>
          </div>
        </div>
      ) : null}

      <div className="toasts">
        {toasts.map((toast) => (
          <div className={`toast ${toast.kind}`} key={toast.id}>
            {toast.text}
          </div>
        ))}
      </div>
    </div>
  )
}

export default function App() {
  return (
    <ReactFlowProvider>
      <Workspace />
    </ReactFlowProvider>
  )
}
