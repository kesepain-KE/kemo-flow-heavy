import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { version as projectVersion } from '../../../version.json'
import type { Connection, ReactFlowInstance } from '@xyflow/react'
import { applyInteractions, useEditors, renameEditor, tabName, watchRun, type StudioFlowNode, type Editor } from './lib/editors'
import { HostStatus } from './components/HostStatus'
import { ActivityBar, EditorTabs, Settings, usePreferences, type SideView } from './components/Workbench'
import { Icon, ModuleIcon } from './components/Icon'
import { Explorer, type FileAction } from './components/Explorer'
import { FlowCanvas } from './components/FlowCanvas'
import {
  ApiError,
  KemoClient,
  type ConfigInputDefinition,
  type ExtensionSnapshot,
  type ModelCatalog,
  type ModelInfo,
  type ModelProbeResult,
  type ModuleInfo,
  type PackageInfo,
  type ResourceEntry,
  type ResourceEdit,
  type Recovery,
  type RunRecord,
  type RuntimeEvent,
  type UiMount,
  type WorkflowDocument,
} from '@kemo/client'
import { FilePreview } from './components/FilePreview'
import type { ArtifactInfo } from './lib/assets'
import { fileKey, type PreviewTab } from './lib/preview'
import { Assets, Documents } from './components/Assets'
import { GraphSearch } from './components/GraphSearch'
import { GatewayFields } from './components/GatewayFields'
import { inlineGateway, needsGateway, useWorkbenchGateway } from './lib/gateway'
import { useLibrary } from './lib/library'
import { Palette } from './components/Palette'
import { Inspector } from './components/Inspector'
import { isScreen } from './components/TerminalScreen'
import { Console } from './components/Console'
import { PackagePanel } from './components/PackagePanel'
import { InteractionPanel } from './components/InteractionPanel'
import {
  UiMountFrame,
  type BridgeActionContext,
  type BridgeActionHandler,
  type BridgeInteractionDecision,
  type BridgeInteractionDecisionHandler,
} from './components/UiMountFrame'
import {
  makeNode, timerRef, counterRef, dataUpstream,
  deliveryConflicts,
  deliveryWarning,
  newEdgeId,
  nodesToDoc,
  portsCompatible,
  type StudioNodeData,
} from './lib/flow'

type Toast = { id: number; text: string; kind: 'info' | 'error' | 'ok' }

const terminalStates = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])

// 只记住当前浏览器标签观察的 ID，不保存事件、凭据或审批内容。
const observedRunKey = 'kemo.studio.observedRun'
function previousRun() {
  try { return sessionStorage.getItem(observedRunKey) } catch { return null }
}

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

// 每个打开的运行独立轮询。切换标签时只重建画布，不重启轮询或丢失人工交互事件。
function RunMonitor({ tab, client, updateTab, notify, refreshAttention }: {
  refreshAttention: () => void
  tab: Editor
  client: KemoClient
  updateTab: ReturnType<typeof useEditors>['updateTab']
  notify: (text: string, kind: Toast['kind']) => void
}) {
  const { runId, key } = tab
  const initiallyFinished = useRef(terminalStates.has(tab.runState ?? ''))
  useEffect(() => {
    if (!runId) return
    let stopped = false
    let timer = 0
    let lastSeq = 0
    const tick = async () => {
      try {
        const run = await client.getRun(runId)
        if (stopped) return
        if (!initiallyFinished.current && run.state === 'interrupted' && run.recovery?.child_id) {
          const next = await client.latestContinuation(run)
          if (stopped) return
          updateTab(key, item => item.runId === runId ? watchRun(item, next) : item)
          refreshAttention()
          notify('宿主已重启，已接回后续运行', 'info')
          return
        }
        const done = terminalStates.has(run.state)
        // 先读状态，再追平所有事件页。中途断线不提交游标，也不弹出后续已解决的审批。
        const added: RuntimeEvent[] = []
        let cursor = lastSeq
        for (;;) {
          const page = await client.getRunEvents(runId, cursor, 2000)
          if (stopped) return
          added.push(...page.events)
          cursor = page.last_seq
          if (!page.has_more) break
        }
        lastSeq = cursor
        updateTab(key, item => {
          if (item.runId !== runId) return item
          return { ...item, runState: run.state, disconnected: false,
            artifactSeq: added.filter(event => event.type === 'node.artifact').at(-1)?.seq ?? item.artifactSeq,
            events: added.length ? [...item.events, ...added] : item.events,
            interactions: done ? [] : applyInteractions(item.interactions, added) }
        })
        if (done) {
          if (run.state === 'interrupted') refreshAttention()
          if (!initiallyFinished.current) {
            if (run.state === 'failed') notify('运行失败：' + (run.error?.message ?? '未知错误'), 'error')
            if (run.state === 'succeeded') notify('运行成功', 'ok')
          }
          return
        }
      } catch {
        if (!stopped) updateTab(key, item => item.runId === runId ? { ...item, disconnected: true } : item)
      }
      if (!stopped) timer = window.setTimeout(() => void tick(), 700)
    }
    void tick()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [client, key, notify, refreshAttention, runId, updateTab])
  return null
}

function Workspace({ client, account, onLogout }: {
  client: KemoClient
  account: string | null
  onLogout: () => Promise<void>
}) {
  const flow = useRef<ReactFlowInstance<StudioFlowNode> | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)

  const [snapshot, setSnapshot] = useState<ExtensionSnapshot | null>(null)
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | null>(null)
  const [loadingExtensions, setLoadingExtensions] = useState(true)
  const [health, setHealth] = useState<Awaited<ReturnType<KemoClient['health']>> | null>(null)
  const [resources, setResources] = useState<ResourceEntry[]>([])
  const listRequest = useRef(0)
  const searchFiles = useRef<() => void>(null)
  const [legacy, setLegacy] = useState(false)
  const [pending, setPending] = useState<{ id: string; action: FileAction } | null>(null)
  const [editingTree, setEditingTree] = useState(false)
  const [side, setSide] = useState<SideView>('files')
  const [assetRevision, setAssetRevision] = useState(0)
  const [assetsVisited, setAssetsVisited] = useState(false)
  const [sideOpen, setSideOpen] = useState(() => window.innerWidth > 740)
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth >= 1000)
  const [consoleOpen, setConsoleOpen] = useState(true)
  const preferences = usePreferences()
  const [settings, setSettings] = useState<'general' | 'gateway' | 'keys' | null>(null)
  const nativeExport = !!health?.native_export && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
  const [creating, setCreating] = useState(false)
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 999px)')
    const compact = window.matchMedia('(max-width: 740px)')
    const adapt = () => {
      setInspectorOpen(!narrow.matches)
      setSideOpen(!compact.matches)
    }
    narrow.addEventListener('change', adapt)
    compact.addEventListener('change', adapt)
    return () => {
      narrow.removeEventListener('change', adapt)
      compact.removeEventListener('change', adapt)
    }
  }, [])
  const openRequest = useRef(0)
  const initialized = useRef(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [attention, setAttention] = useState<Recovery[]>([])
  const refreshAttention = useCallback(() => {
    void client.listActiveRuns().then(data => setAttention(data.attention ?? [])).catch(() => {})
  }, [client])
  const [runHistory, setRunHistory] = useState<RunRecord[] | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [globalPanelsOpen, setGlobalPanelsOpen] = useState(false)
  const [pagesOpen, setPagesOpen] = useState(false)
  const [packagesOpen, setPackagesOpen] = useState(false)
  const [pageIndex, setPageIndex] = useState(0)
  const [bridgeDialog, setBridgeDialog] = useState<{ module: ModuleInfo; mount: UiMount; nodeId: string | null } | null>(null)
  const toastSeq = useRef(0)

  // 旧图和历史快照仍需解析完整契约；所有新增入口只使用可编排目录。
  const library = useLibrary(snapshot)
  const { catalog } = library
  const modules = useMemo(() => {
    const map = new Map<string, ModuleInfo>()
    for (const module of snapshot?.modules ?? []) {
      map.set(module.ref, module)
    }
    return map
  }, [snapshot])

  const { tabs, tab, activate, open, close, update, updateTab, setWorkflow, setNodes, setEdges,
    edit, undo, redo } = useEditors(modules)
  const [previews, setPreviews] = useState<PreviewTab[]>([])
  const [previewTools, setPreviewTools] = useState<HTMLDivElement | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const preview = previews.find(file => fileKey(file) === previewId)
  const openFiles = (files: ArtifactInfo[]) => {
    if (!files.length) return
    openRequest.current++
    setPreviews(current => {
      const next = new Map(current.map(tab => [fileKey(tab), tab]))
      for (const file of files) {
        const key = fileKey(file)
        if (!next.has(key)) next.set(key, { ...file, view: { scroll: 0, time: 0 } })
      }
      return [...next.values()]
    })
    setPreviewId(fileKey(files[0]))
  }
  const closePreview = (file: ArtifactInfo) => {
    const id = fileKey(file)
    const index = previews.findIndex(item => fileKey(item) === id)
    const rest = previews.filter(item => fileKey(item) !== id)
    setPreviews(rest)
    if (id === previewId) setPreviewId(rest.length ? fileKey(rest[index] ?? rest[index - 1]) : null)
  }
  const inputGroup = useRef<symbol | undefined>(undefined)
  const { workflow, details, nodes, edges, runId, runState, events, session, saving } = tab
  const interaction = tab.interactions[0]
  const running = !!runState && !terminalStates.has(runState)
  const scheduledId = workflow?.nodes.some(n => n.module === timerRef && n.config?.enabled === true) ? workflow.id : undefined
  const [timerStatus, setTimerStatus] = useState('')
  useEffect(() => {
    setTimerStatus('')
    if (!scheduledId) return
    let stopped = false
    let timeout = 0
    let observed: string | null | undefined
    async function poll(id: string) {
      try {
        const { timer } = await client.workflowTimer(id)
        if (stopped) return
        setTimerStatus(timer ? [timer.next_at ? '下次 · ' + new Date(timer.next_at).toLocaleString('zh-CN', { hour12: false }) : '计划已结束', timer.notice].filter(Boolean).join(' · ') : '计划已停用')
        const latest = timer?.last_run
        if (latest && latest !== observed) {
          const run = await client.getRun(latest)
          if (stopped) return
          const initial = observed === undefined
          update(item => {
            if (item.workflow?.id !== id || item.saving || item.runId === latest ||
                (item.runState && !terminalStates.has(item.runState)) ||
                (initial && item.runId && terminalStates.has(run.state))) return item
            return watchRun(item, run)
          })
        }
        observed = latest ?? null
      } catch { if (!stopped) setTimerStatus('暂时无法读取定时计划') }
      if (!stopped) timeout = window.setTimeout(() => void poll(id), 4000)
    }
    void poll(scheduledId)
    return () => { stopped = true; clearTimeout(timeout) }
  }, [scheduledId, workflow?.revision, client, update])
  useEffect(() => {
    if (!workflow) return
    try {
      if (running && runId) sessionStorage.setItem(observedRunKey, runId)
      else sessionStorage.removeItem(observedRunKey)
    } catch {
      // 禁用存储时仍可从宿主发现活动任务。
    }
  }, [workflow, running, runId])
  const conflicts = useMemo(() => deliveryConflicts(nodes, edges), [nodes, edges])
  useEffect(() => {
    setBridgeDialog(null)
    setPagesOpen(false)
    setGlobalPanelsOpen(false)
    setHistoryOpen(false)
    setRunHistory(null)
  }, [tab.key, snapshot])

  const gatewayMode = modelCatalog?.gateway?.mode
  const acceptsKeys = gatewayMode === 'development' && modelCatalog?.gateway?.supports_run_keys === true
  const hostOrigin = String(modelCatalog?.gateway?.policy?.canonical_origin ?? 'http://127.0.0.1:8531')
  const gateway = useWorkbenchGateway(hostOrigin)
  const inspectorModels = useMemo<ModelInfo[]>(() => {
    if (gatewayMode === 'development' && gateway.catalog) return gateway.catalog
    if (modelCatalog && (modelCatalog.models.length > 0 || gatewayMode === 'enforced')) return modelCatalog.models
    return snapshot?.models ?? []
  }, [modelCatalog, snapshot, gatewayMode, gateway.catalog])

  const pushToast = useCallback((text: string, kind: Toast['kind'] = 'info') => {
    toastSeq.current += 1
    const toast: Toast = { id: toastSeq.current, text, kind }
    setToasts((current) => [...current, toast])
    window.setTimeout(() => {
      setToasts((current) => current.filter((item) => item.id !== toast.id))
    }, 4200)
  }, [])

  async function uninstall(pkg: PackageInfo) {
    if (loadingExtensions || pkg.source !== 'user') return false
    const names = snapshot?.modules.filter(m => m.package === pkg.id).map(m => m.display.name) ?? []
    if (!window.confirm('卸载整个组件包「' + pkg.display.name + '」（' + pkg.id + '）？' +
      (names.length ? '\n包含模块：' + names.join('、') : '') +
      '\n包内所有组件将一并卸载，依赖它的工作流将无法运行。')) return false
    setLoadingExtensions(true)
    try {
      const result = await client.uninstallPackage(pkg.id)
      setSnapshot(result.extensions)
      pushToast('已卸载 ' + pkg.display.name, 'ok')
      return true
    } finally { setLoadingExtensions(false) }
  }

  const loadExtensions = useCallback(async () => {
    setLoadingExtensions(true)
    try {
      setHealth(await client.health())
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

  const activateTab = useCallback((item: Editor) => {
    openRequest.current++
    setPreviewId(null)
    activate(item.key)
    if (window.innerWidth <= 740) setSideOpen(false)
  }, [activate])

  const loadWorkflow = useCallback(async (id: string, action?: FileAction, initial = false) => {
    if (!snapshot) return
    if (window.innerWidth <= 740) setSideOpen(false)
    const existing = tabs.find(item => item.workflow?.id === id)
    if (existing) {
      activateTab(existing)
      if (action) setPending({ id, action })
      return
    }
    const request = ++openRequest.current
    try {
      const eligible = new Set(initial ? resources.filter(row => !row.folder && !row.trash_root).map(row => row.id) : [id])
      const remembered = initial ? previousRun() : null
      const active = await client.listActiveRuns().catch(error => {
        if (request === openRequest.current) pushToast(error instanceof ApiError && error.status === 404
          ? '旧版宿主不支持自动接回，请从历史打开运行' : '读取活动运行失败，请从历史确认状态', 'error')
        return { runs: [], attention: [] }
      })
      if (request !== openRequest.current) return
      setAttention(active.attention ?? [])
      const matches = active.runs.filter(run => eligible.has(run.workflow_id))
      let target = matches.find(run => run.run_id === remembered)
      if (remembered && !target) {
        // 刷新期间刚好结束的运行仍展示结果，不将旧进程遗留的挂起记录当作活任务。
        const last = await client.getRun(remembered).catch(() => null)
        if (last && eligible.has(last.workflow_id) && terminalStates.has(last.state)) target = await client.latestContinuation(last)
      }
      target ??= matches[0]
      const interrupted = active.attention?.find(row => eligible.has(row.workflow_id))
      if (!target && interrupted) target = await client.getRun(interrupted.parent_id)
      if (request !== openRequest.current) return
      const doc = await client.getWorkflow(target?.workflow_id ?? id)
      if (request === openRequest.current) {
        setPreviewId(null)
        open(doc, target)
        if (action) setPending({ id, action })
      }
    } catch (error) {
      if (request === openRequest.current) pushToast(`读取工作流失败：${(error as Error).message}`, 'error')
    }
  }, [activateTab, client, open, pushToast, resources, snapshot, tabs])

  const refreshWorkflows = useCallback(async () => {
    const request = ++listRequest.current
    try {
      // 旧宿主也可能即时加载新版静态页；仅在资源路由不存在时退回原有列表。
      let oldHost = false
      const list = await client.listResources().catch(async error => {
        if (!(error instanceof ApiError && error.status === 404)) throw error
        oldHost = true
        const old = await client.listWorkflows()
        return old.map(row => ({
          ...row, folder: false, parent_id: null, deleted_at: null, trash_root: null,
          node_count: 0, edge_count: 0, created_at: '', updated_at: row.updated_at ?? '',
        }))
      })
      if (request === listRequest.current) {
        setLegacy(oldHost)
        setResources(list)
      }
      return list
    } catch (error) {
      if (request === listRequest.current) pushToast(`读取资源失败：${(error as Error).message}`, 'error')
      return []
    }
  }, [client, pushToast])

  // 首次加载：注册包 + 工作流列表
  useEffect(() => {
    let cancelled = false
    void (async () => {
      setLoadingExtensions(true)
      try {
        const health = await client.health()
        if (!cancelled) setHealth(health)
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
      if (!cancelled) await refreshWorkflows()
    })()
    return () => {
      cancelled = true
    }
  }, [client, pushToast, refreshWorkflows])

  // 首屏优先接回原任务，其次是宿主最新的活动任务，最后才是最近修改的工作流。
  useEffect(() => {
    if (initialized.current || !snapshot || !resources.length) return
    initialized.current = true
    const first = resources.find(r => !r.folder && !r.trash_root)
    if (first && !workflow && !tab.dirty && !openRequest.current) void loadWorkflow(first.id, undefined, true)
  }, [loadWorkflow, snapshot, tab.dirty, workflow, resources])

  const newWorkflow = async (parent: string | null = null, name = '未命名工作流') => {
    if (creating) return
    setCreating(true)
    const request = ++openRequest.current
    try {
      const { workflow: doc } = await client.createWorkflow(name, undefined, parent)
      void refreshWorkflows()
      if (request === openRequest.current) { setPreviewId(null); open(doc) }
    } catch (error) {
      pushToast(`新建工作流失败：${(error as Error).message}`, 'error')
    } finally {
      setCreating(false)
    }
  }

  const closeTab = (item: Editor) => {
    if (item.saving) {
      pushToast('正在保存，请稍后关闭标签页')
      return
    }
    const background = item.runState && !terminalStates.has(item.runState)
    if (item.dirty || background) {
      const note = (item.dirty ? '未保存的修改将被放弃。' : '') + (background ? '任务仍将在后台运行，重新打开工作流即可查看。' : '')
      if (!window.confirm(`${note}关闭「${tabName(item)}」标签页？`)) return
    }
    openRequest.current++
    if (!preview && previews.length && editorTabs.length === 1) setPreviewId(fileKey(previews[0]))
    close(item.key)
  }

  const editResources = async (command: ResourceEdit) => {
    const deleting = command.action === 'trash' || command.action === 'purge'
    const affected = deleting ? tabs.filter(t => t.workflow && command.expected.includes(t.workflow.id)) : []
    if (affected.some(t => t.dirty || t.saving || t.session.saving || (t.runState && !terminalStates.has(t.runState)))) {
      throw new Error('选中项目含未保存、保存中或运行中的工作流，请先处理后再删除')
    }
    const renamed = command.action === 'rename' ? tabs.find(t => t.workflow?.id === command.id) : undefined
    if (renamed && (renamed.saving || renamed.dirty || renamed.session.saving)) throw new Error('请先保存工作流，再重命名')
    setEditingTree(true)
    if (deleting || renamed) openRequest.current++
    try {
      const ids = await client.editResources(command)
      for (const item of affected) close(item.key)
      const latest = await refreshWorkflows()
      if (renamed && command.action === 'rename') {
        const row = latest.find(r => r.id === command.id)
        updateTab(renamed.key, item => renameEditor(item, command.name, row?.revision ?? (item.workflow?.revision ?? 0) + 1))
      }
      return ids
    } finally {
      setEditingTree(false)
    }
  }

  const save = useCallback(async (quiet = false): Promise<WorkflowDocument | null> => {
    if (session.saving || saving || running) return null
    if (!details.name.trim()) {
      pushToast('请填写工作流名称', 'error')
      return null
    }
    session.saving = true
    update(item => ({ ...item, saving: true, group: undefined }))
    try {
      let base = workflow
      if (!base) {
        const created = await client.createWorkflow(details.name)
        base = created.workflow
        setWorkflow(base)
        void refreshWorkflows()
      }
      const result = await client.updateWorkflow(nodesToDoc({ ...base, ...details }, nodes, edges))
      const doc = result.workflow
      // 保存期间仍允许编辑，较新的草稿不能被旧请求覆盖或标记为已保存。
      update(item => ({ ...item, workflow: doc, saved: tab.cursor, dirty: item.cursor !== tab.cursor }))
      void refreshWorkflows()
      if (!quiet) pushToast(`已保存 · ${doc.name} · r${result.revision}`, 'ok')
      return doc
    } catch (error) {
      pushToast(`保存失败：${(error as Error).message}`, 'error')
      return null
    } finally {
      session.saving = false
      update(item => ({ ...item, saving: false }))
    }
  }, [client, edges, nodes, pushToast, refreshWorkflows, running, saving, session, setWorkflow, tab.cursor, details, update, workflow])

  const validate = useCallback(async () => {
    const saved = await save(true)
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

  // 事件 → 节点状态
  useEffect(() => {
    const updates = new Map<string, string>()
    for (const event of events) {
      if (event.type === 'run.created') {
        const { resumed_nodes, skipped_nodes } = event.payload
        if (Array.isArray(resumed_nodes)) for (const id of resumed_nodes) updates.set(id, 'succeeded')
        if (Array.isArray(skipped_nodes)) for (const id of skipped_nodes) updates.set(id, 'skipped')
      }
      if (!event.node_id) continue
      if (event.type === 'node.started') updates.set(event.node_id, 'running')
      if (event.type === 'node.state_changed') {
        const to = (event.payload as { to?: string }).to
        if (to) updates.set(event.node_id, to)
      }
    }
    if (updates.size === 0 && !terminalStates.has(runState ?? '')) return
    setNodes((current) =>
      current.map((node) => {
        let state = updates.get(node.id) ?? node.data.state
        if (state && runState && terminalStates.has(runState) &&
          ['running', 'waiting_interaction', 'retrying', 'cancelling', 'suspended'].includes(state)) {
          state = runState === 'cancelled' ? 'cancelled' : 'interrupted'
        }
        if (!state || node.data.state === state) return node
        return { ...node, data: { ...node.data, state } }
      }),
    )
  }, [events, runState, setNodes])

  const submitting = useRef(new Set<number>())
  const startRun = useCallback(async (manual = true) => {
    const warning = conflicts.values().next().value
    if (warning) return pushToast(warning, 'error')
    setHistoryOpen(false)
    if (submitting.current.has(tab.key)) return
    submitting.current.add(tab.key)
    try {
      const saved = await save(true)
      if (!saved) return
      update(item => ({ ...item, saving: true }))
      const global = manual && acceptsKeys && (needsGateway(tab) ||
        (gateway.key && tab.nodes.some(n => n.data.module.ref.startsWith('kemo.builtin.kemo-gateway/'))))
      const credentials = manual && acceptsKeys && (global || tab.gatewayKeys.size)
        ? { revision: saved.revision, gateway_keys: Object.fromEntries(tab.gatewayKeys),
          gateway: global ? gateway.connection() : undefined } : undefined
      const key = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
      const submit = () => client.createRun(saved.id, credentials ?? { revision: saved.revision }, key)
      const created = await submit().catch(error => {
        // 仅对传输故障重试一次，保存版本、请求体和提交身份保持不变。
        if (!(error instanceof TypeError)) throw error
        return submit()
      })
      update(item => watchRun(item, { run_id: created.run_id, state: 'created' }))
    } catch (error) {
      const message = error instanceof ApiError ? error.message : (error as Error).message
      pushToast(error instanceof TypeError ? '提交结果未知，请先检查运行历史，不要重复提交' : `运行失败：${message}`, 'error')
    } finally {
      submitting.current.delete(tab.key)
      update(item => ({ ...item, saving: false }))
    }
  }, [client, acceptsKeys, tab, conflicts, gateway.key, gateway.connection, pushToast, save, update])

  const cancelRun = useCallback(async () => {
    if (!runId) return
    try {
      await client.cancelRun(runId)
      pushToast('已请求停止', 'info')
    } catch (error) {
      pushToast(`停止失败：${(error as Error).message}`, 'error')
    }
  }, [client, pushToast, runId])

  const respond = useCallback(async (id: string, decision: Record<string, unknown>) => {
    if (!runId) throw new Error('当前没有进行中的运行')
    const markBusy = (busy: boolean) => update(item => item.runId !== runId ? item : {
      ...item, interactions: item.interactions.map(entry => entry.interactionId === id ? { ...entry, busy } : entry),
    })
    markBusy(true)
    try {
      await client.respondInteraction(runId, id, decision)
      update(item => item.runId !== runId ? item : {
        ...item, interactions: item.interactions.filter(entry => entry.interactionId !== id),
      })
    } catch (error) {
      markBusy(false)
      throw error
    }
  }, [client, runId, update])

  const submitInteraction = useCallback(
    async (decision: Record<string, unknown>) => {
      if (!interaction) return
      try {
        await respond(interaction.interactionId, decision)
        pushToast('已提交决策', 'ok')
      } catch (error) {
        pushToast(`提交决策失败：${(error as Error).message}`, 'error')
      }
    },
    [interaction, pushToast, respond],
  )

  const toggleRunHistory = useCallback((force = false) => {
    setConsoleOpen(true)
    setHistoryOpen(value => force || !value)
  }, [])

  useEffect(() => {
    if (!historyOpen) return
    let cancelled = false
    setRunHistory(null)
    if (!workflow) {
      setRunHistory([])
      return
    }
    void client.listRuns(workflow.id).then(data => {
      if (!cancelled) setRunHistory(data.runs)
    }).catch(error => {
      if (cancelled) return
      setHistoryOpen(false)
      pushToast('读取运行历史失败：' + (error as Error).message, 'error')
    })
    return () => { cancelled = true }
  }, [client, historyOpen, pushToast, workflow?.id])

  // 等目标标签激活再调用编辑器命令，避免把右键操作发给原来的活动文档。
  useEffect(() => {
    if (!pending) return
    setPending(null)
    if (pending.id !== workflow?.id) return
    if (pending.action === 'history') void toggleRunHistory(true)
    else if (running || saving) pushToast('工作流正在运行或保存，请稍后再试')
    else if (pending.action === 'run') void startRun()
    else void validate()
  }, [pending, workflow?.id, running, saving, pushToast, toggleRunHistory, startRun, validate])

  const openHistoricalRun = useCallback(
    async (id: string) => {
      try {
        const run = await client.getRun(id)
        update(item => item.workflow?.id === run.workflow_id ? { ...watchRun(item, run), cleared: 0 } : item)
        setHistoryOpen(false)
      } catch (error) {
        pushToast(`读取运行失败：${(error as Error).message}`, 'error')
      }
    },
    [client, pushToast, update],
  )

  const resumeRun = useCallback(
    async (parentId: string) => {
      try {
        const parent = await client.getRun(parentId)
        if (parent.workflow_id !== workflow?.id) return
        if (parent.recovery?.child_id) {
          await openHistoricalRun((await client.latestContinuation(parent)).run_id)
          refreshAttention()
          return
        }
        if (parent.state === 'interrupted' && !window.confirm(
          (parent.recovery?.reason ?? '宿主曾异常退出') + '。未完成节点将重新执行，可能重复调用外部工具或写入文件。确认继续？',
        )) return
        const credentials = acceptsKeys && parent && (gateway.key || needsGateway(tab))
          ? { revision: parent.workflow_revision, gateway: gateway.connection() } : undefined
        const created = await client.resumeRun(parentId, credentials)
        await openHistoricalRun(created.run_id)
        refreshAttention()
        pushToast(`已从检查点恢复 · ${created.run_id}`, 'ok')
      } catch (error) {
        const message = error instanceof ApiError ? error.message : (error as Error).message
        pushToast(`恢复失败：${message}`, 'error')
      }
    },
    [client, openHistoricalRun, pushToast, refreshAttention, workflow?.id, acceptsKeys, gateway.key, gateway.connection, tab],
  )

  const inspectRecovery = async (id: string) => {
    const request = ++openRequest.current
    try {
      const run = await client.latestContinuation(await client.getRun(id))
      const existing = tabs.find(item => item.workflow?.id === run.workflow_id)
      const doc = existing ? null : await client.getWorkflow(run.workflow_id)
      if (request !== openRequest.current) return
      if (existing) {
        activateTab(existing)
        updateTab(existing.key, item => watchRun(item, run))
      } else if (doc) { setPreviewId(null); open(doc, run) }
      refreshAttention()
    } catch (error) {
      pushToast('读取中断记录失败：' + (error as Error).message, 'error')
    }
  }

  const addModule = useCallback(
    (input: string | string[], point?: { x: number; y: number }) => {
      const refs = typeof input === 'string' ? [input] : [...new Set(input)]
      if (!refs.length) return
      const batch: ModuleInfo[] = []
      for (const ref of refs) {
        const module = catalog.find(item => item.ref === ref)
        if (!module) return pushToast('模块不可添加：' + ref, 'error')
        batch.push(module)
      }
      const rect = canvasRef.current?.getBoundingClientRect()
      const center = rect && flow.current
        ? flow.current.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
        : { x: 260, y: 200 }
      if (window.innerWidth <= 740) setSideOpen(false)
      setPreviewId(null)
      setInspectorOpen(true)
      const offset = (nodes.length % 6) * 26
      const cols = Math.ceil(Math.sqrt(batch.length))
      const rows = Math.ceil(batch.length / cols)
      const start = point ?? { x: center.x - 108 + offset - (cols - 1) * 136, y: center.y - 70 + offset - (rows - 1) * 105 }
      const added = batch.map((module, i) => {
        const x = start.x + (i % cols) * 272, y = start.y + Math.floor(i / cols) * 210
        const node = makeNode(module, preferences.values.snap
          ? { x: Math.round(x / 20) * 20, y: Math.round(y / 20) * 20 } : { x, y })
        return { id: node.id, type: 'kemoNode', selected: true, position: node.position,
          data: { label: node.label ?? module.display.name, module, config: node.config } }
      })
      edit(current => ({ nodes: [...current.nodes.map(n => n.selected ? { ...n, selected: false } : n), ...added],
        edges: current.edges.map(e => e.selected ? { ...e, selected: false } : e) }))
    },
    [edit, catalog, nodes.length, preferences.values.snap, pushToast],
  )

  const onConnect = useCallback(
    (connection: Connection) => {
      const sourceNode = nodes.find((node) => node.id === connection.source)
      const targetNode = nodes.find((node) => node.id === connection.target)
      if (!sourceNode || !targetNode) return

      const connect = (kind: 'data' | 'control' | 'config', port: string, target: string) => {
        const edge = { id: newEdgeId(), source: sourceNode.id, target: targetNode.id,
          sourceHandle: port, targetHandle: target, type: 'kemoEdge', data: { port, kind, label: '' } }
        edit(current => ({ edges: [...current.edges, edge] }))
      }

      // 控制边：路由节点发出信号，门控任意节点的 control 入口。
      if (connection.targetHandle === 'control') {
        const sourceModule = sourceNode.data.module
        const control = (sourceModule.control ?? {}) as { emits?: string[] }
        const emitted = Array.isArray(control.emits) ? control.emits : []
        const signal = connection.sourceHandle ?? ''
        if (sourceModule.ref === counterRef && /^route:[ABC]$/.test(signal)) {
          const label = signal.slice(-1)
          const loop = dataUpstream(edges, targetNode.id, sourceNode.id)
          if (sourceNode === targetNode || (loop && label === 'C')) return pushToast('C 是最终出口，不能回环；请选择其他节点', 'error')
          const existing = edges.filter(e => e.source === sourceNode.id && e.sourceHandle === signal)
          if (existing.some(e => e.data?.loop || loop || e.target === targetNode.id)) return pushToast('这个分支已连接，回环只能指定一个目标', 'error')
          const edge = { id: newEdgeId(), source: sourceNode.id, target: targetNode.id,
            sourceHandle: signal, targetHandle: 'control', type: 'kemoEdge',
            data: { port: 'route', kind: 'control', label, ...(loop ? { loop: 20 } : {}) } }
          edit(current => ({ edges: [...current.edges, edge] }))
          return
        }
        if (!emitted.includes(signal)) {
          pushToast('控制边只能从节点声明的控制信号出发', 'error')
          return
        }
        connect('control', signal, 'control')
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
        connect('config', configPort.id, configInput.id)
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
      const warning = deliveryWarning(sourceNode.data, sourcePort.id)
      if (warning) return pushToast(warning, 'error')
      const compatible = portsCompatible(sourcePort, targetPort)
      if (!compatible.ok) {
        pushToast(`无法连接：${compatible.reason ?? '端口不兼容'}`, 'error')
        return
      }
      connect('data', sourcePort.id, targetPort.id)
    },
    [edges, edit, nodes, pushToast],
  )

  const onDrop = (event: DragEvent) => {
    event.preventDefault()
    const ref = event.dataTransfer.getData('application/kemo-module')
    if (!ref || !flow.current) return
    const point = flow.current.screenToFlowPosition({ x: event.clientX, y: event.clientY })
    const batch = event.dataTransfer.getData('application/kemo-modules')
    const position = { x: point.x - 108, y: point.y - 40 }
    if (!batch) return addModule(ref, position)
    try {
      const refs: unknown = JSON.parse(batch)
      if (Array.isArray(refs) && refs.length <= catalog.length && refs.every(x => typeof x === 'string')) addModule(refs, position)
    } catch { pushToast('无法读取拖入的模块', 'error') }
  }

  const selected = nodes.filter(node => node.selected)
  const selectedNode = selected.length === 1 ? selected[0] : null
  const selection = selectedNode?.id
  const selectedData = selectedNode?.data
  const providerId = edges.find(edge => edge.target === selection && edge.targetHandle === 'model')?.source
  const provider = nodes.find(node => node.id === providerId)
  const focusNode = (node: StudioFlowNode) => {
    setNodes(current => current.map(n => ({ ...n, selected: n.id === node.id })))
    setEdges(current => current.map(e => ({ ...e, selected: false })))
    const view = flow.current
    const canvas = canvasRef.current?.getBoundingClientRect()
    if (!view || !canvas) return
    const top = view.flowToScreenPosition(node.position)
    const bottom = view.flowToScreenPosition({
      x: node.position.x + (node.measured?.width ?? 0), y: node.position.y + (node.measured?.height ?? 0),
    })
    if (top.x < canvas.left || top.y < canvas.top || bottom.x > canvas.right || bottom.y > canvas.bottom) {
      void view.fitView({ nodes: [node], maxZoom: 1.1, duration: 180 })
    }
  }
  const editNode = () => {
    setInspectorOpen(true)
    if (window.innerWidth <= 740) setSideOpen(false)
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('#node-label')?.select())
  }

  const updateNode = useCallback((id: string, patch: Partial<StudioNodeData>) => {
    edit(current => ({
      nodes: current.nodes.map(node => node.id === id ? { ...node, data: { ...node.data, ...patch } } : node),
    }), inputGroup.current)
  }, [edit])

  // 配置模块（无 implementation 的静态配置节点）在工作流内按模块引用聚合共享配置。
  const configProviders = useMemo(
    () =>
      nodes
        .filter((node) => !node.data.module.implementation)
        .map((node) => ({ nodeId: node.id, ref: node.data.module.ref, label: node.data.label })),
    [nodes],
  )

  const updateSharedConfig = useCallback((ref: string, value: Record<string, unknown>) => {
    edit(({ details }) => ({
      details: { ...details, shared_config: { ...details.shared_config, [ref]: value } },
    }), inputGroup.current)
  }, [edit])

  // Bridge：选中节点的运行事件（含 run 级事件），用于扩展面板订阅运行视图。
  const bridgeEvents = useMemo(() => {
    const selectedId = selectedNode?.id
    return events
      .filter((event) => !isScreen(event) && (event.node_id == null || event.node_id === selectedId))
      .slice(-60)
  }, [events, selectedNode?.id])

  // 独立页面 / 弹窗 / 全局面板订阅整条运行的最近事件，便于自定义面板自行识别交互。
  const allBridgeEvents = useMemo(() => events.filter(event => !isScreen(event)).slice(-80), [events])

  // 全局面板：工作流内任意模块声明的 global_panel 挂载点，通过设置中的模块工具打开。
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

  // 独立页面：工作流内模块声明的 page 挂载点，通过设置中的模块工具打开。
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
    updateNode(nodeId, { config })
  }, [updateNode])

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
        await startRun(false)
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

  const handleProbeModel = useCallback(
    (baseUrl: string, key: string): Promise<ModelProbeResult> => client.probeModel(
      gatewayMode === 'development'
        ? { adapter: 'kemo.builtin.kemo-gateway/kemo-gateway', base_url: baseUrl, api_key: key || undefined }
        : {},
    ), [client, gatewayMode],
  )

  // 扩展面板直接提交人工交互决策（自定义决策面板）。
  const handleBridgeInteractionDecision = useCallback<BridgeInteractionDecisionHandler>(
    async (message: BridgeInteractionDecision) => {
      if (!runId) return { ok: false, error: '当前没有进行中的运行' }
      try {
        await respond(message.interaction_id, message.decision)
        pushToast('扩展面板已提交决策', 'ok')
        return { ok: true }
      } catch (error) {
        return { ok: false, error: `提交决策失败：${(error as Error).message}` }
      }
    },
    [pushToast, runId, respond],
  )

  const showSide = (view: SideView, focus = false) => {
    if (view === 'assets') setAssetsVisited(true)
    setSide(view)
    if (window.innerWidth <= 740) setInspectorOpen(false)
    setSideOpen(true)
    if (focus) requestAnimationFrame(() => {
      if (view === 'files') searchFiles.current?.()
      else document.querySelector<HTMLInputElement>('#module-search')?.select()
    })
  }
  const toggleConsole = () => {
    setHistoryOpen(false)
    setConsoleOpen(value => !value)
  }
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (editingTree) return
      if (event.key === 'Escape' && !document.querySelector('dialog[open], [role="dialog"]')) setHistoryOpen(false)
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || event.repeat ||
        document.querySelector('dialog[open], [role="dialog"]')) return
      const key = event.key.toLowerCase()
      if (preview && ['z', 'y', 's', 'f'].includes(key)) {
        if (key === 's') {
          event.preventDefault()
          document.querySelector<HTMLAnchorElement>('.preview-download')?.click()
        }
        return
      }
      if (key === 'z' || (key === 'y' && !event.shiftKey)) {
        const target = event.target
        if (event.defaultPrevented || (target instanceof HTMLElement &&
          (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"], [role="menu"], .explorer, .assets')))) return
        if (key === 'y' || event.shiftKey) redo()
        else undo()
      } else if (event.shiftKey && key === 'e') showSide('files')
      else if (event.shiftKey && key === 'm') showSide('modules')
      else if (event.shiftKey) return
      else if (key === 's') void save()
      else if (key === 'f') document.querySelector<HTMLInputElement>('#graph-search')?.select()
      else if (key === 'p') showSide('files', true)
      else if (key === 'b') setSideOpen(value => !value)
      else if (key === 'j') { setPreviewId(null); toggleConsole() }
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [save, editingTree, undo, redo, preview])

  const entries = useMemo(() => resources.map(file => {
    const draft = tabs.find(t => t.dirty && t.workflow?.id === file.id)
    return draft?.workflow ? { ...file, name: draft.details.name } : file
  }), [resources, tabs])
  const migration = selection && !running && !saving ? inlineGateway(tab, selection, gatewayMode === 'enforced' ? hostOrigin : gateway.origin) : null
  const pendingRecovery = attention.filter(row => resources.some(r => r.id === row.workflow_id && !r.trash_root))
  const interrupted = pendingRecovery.find(row => row.parent_id === runId)
  const artifactVersion = assetRevision + ':' + tabs.map(item => item.runId + ':' + item.runState + ':' + item.artifactSeq).join('|')
  const editorTabs = tabs.filter(item => item.workflow || item.dirty || item.future.length)
  return (
    <div inert={editingTree}
      onFocusCapture={event => {
        inputGroup.current = event.target.matches('textarea, input:not([type=checkbox]):not([type=radio])') ? Symbol() : undefined
      }}
      onBlurCapture={() => { inputGroup.current = undefined }}
      className={`app${sideOpen ? '' : ' side-hidden'}${inspectorOpen && !preview ? '' : ' inspector-hidden'}${preview ? ' previewing' : ''}`}>
      {tabs.map(item => item.runId && <RunMonitor key={item.key + ':' + item.runId} tab={item} client={client} updateTab={updateTab} notify={pushToast} refreshAttention={refreshAttention} />)}
      <header className="header">
        <div className="brand" title={`KEMO-FLOW-HEAVY v${snapshot?.framework_version ?? projectVersion} · phase ${health?.phase ?? '—'}`}>
          <img src="/kemo-flow-heavy.ico" alt="" width="27" height="27" />
          <span className="brand-mark">Kemo <strong>Flow</strong></span><span className="brand-edition">Heavy</span>
        </div>
        {runId && <div className="current-run">
          <button className="tab-badge" title={runId} aria-label="复制运行 ID" onClick={async () => {
            try { await navigator.clipboard.writeText(runId); pushToast('已复制运行 ID', 'ok') }
            catch { pushToast('无法访问剪贴板', 'error') }
          }}>{runId}</button>
          {runState && <span className={'status-pill ' + runState}>{runState}</span>}
        </div>}
        {pendingRecovery.length > 0 && <select className="recovery-list" aria-label="待确认的中断任务"
          value="" onChange={e => void inspectRecovery(e.target.value)}>
          <option value="" disabled>待确认 · {pendingRecovery.length}</option>
          {pendingRecovery.map(row => <option key={row.parent_id} value={row.parent_id}>
            {resources.find(r => r.id === row.workflow_id)?.name} · {row.parent_id.slice(-8)} · {row.reason}
          </option>)}
        </select>}
        {preview ? <div className="preview-bar" ref={setPreviewTools} /> : <GraphSearch key={tab.key} nodes={nodes} edges={edges} locate={match => {
          const edge = 'edge' in match ? edges.find(e => e.id === match.edge) : undefined
          const targets = nodes.filter(n => 'node' in match ? n.id === match.node : n.id === edge?.source || n.id === edge?.target)
          update(item => ({ ...item,
            nodes: item.nodes.map(n => ({ ...n, selected: 'node' in match && n.id === match.node })),
            edges: item.edges.map(e => ({ ...e, selected: e.id === edge?.id })),
          }))
          void flow.current?.fitView({ nodes: targets, maxZoom: 1.15, padding: 0.28,
            duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160 })
        }} />}
        <div className="header-actions">
          {!preview && <>
            <button className="btn" onClick={() => void validate()} disabled={running || saving} title="校验工作流">
              <Icon name="validate" /><span>校验</span>
            </button>
            <button className="btn" onClick={() => void save()} disabled={running || saving} title="保存 (Ctrl+S)">
              <Icon name="save" /><span>保存</span>
            </button>
          </>}
          {running ? (
            <button className="btn danger" onClick={() => void cancelRun()}><Icon name="stop" />停止运行</button>
          ) : !preview && (
            <button className="btn accent" onClick={() => void startRun()} disabled={saving || nodes.length === 0}>
              <Icon name="play" size={15} />运行
            </button>
          )}
          <span className={snapshot && !tab.disconnected ? 'connection online' : 'connection'}>
            {tab.disconnected ? '重新连接中' : loadingExtensions ? '连接中' : snapshot ? '已连接' : '未连接'}
          </span>
          <div className="layout-tools">
            <button className="tool" title="切换侧边栏 (Ctrl+B)" aria-label="切换侧边栏" aria-pressed={sideOpen} onClick={() => setSideOpen(!sideOpen)}><Icon name="panelLeft" size={18} /></button>
            {!preview && <button className="tool" title="切换检查器" aria-label="切换检查器" aria-pressed={inspectorOpen} onClick={() => {
              if (!inspectorOpen && window.innerWidth <= 740) setSideOpen(false)
              setInspectorOpen(!inspectorOpen)
            }}><Icon name="panelRight" size={18} /></button>}
          </div>
        </div>
      </header>

      <ActivityBar view={sideOpen ? side : null}
        onView={view => side === view && sideOpen ? setSideOpen(false) : showSide(view)}
        onSettings={() => setSettings('general')} />
      <div className="sidebar" data-view={side}>
        {assetsVisited && <Assets onChanged={() => setAssetRevision(n => n + 1)} onPreview={openFiles} onOpen={loadWorkflow} notify={pushToast} entries={entries} active={workflow?.id} client={client} refresh={artifactVersion} />}
        <Explorer searchRef={searchFiles} legacy={legacy} entries={entries} client={client} activeId={workflow?.id} onOpen={loadWorkflow}
          onRefresh={refreshWorkflows} onCreate={newWorkflow} onEdit={editResources}
          busy={loadingExtensions || creating || editingTree} notify={pushToast}
          drafts={tabs.flatMap(t => t.dirty && t.workflow ? [t.workflow.id] : [])} />
        <Palette packages={snapshot?.packages ?? []} library={library}
          onUninstall={pkg => void uninstall(pkg).catch(error => pushToast('卸载失败：' + error.message, 'error'))}
          loading={loadingExtensions} onImport={() => setPackagesOpen(true)} onAdd={addModule} onReload={() => void loadExtensions()} />
      </div>

      <div className="editor">
        <EditorTabs tabs={editorTabs} active={previewId ?? tab.key}
          previews={previews} onPreview={file => openFiles([file])} onClosePreview={closePreview} onActivate={activateTab} onClose={closeTab}
          onCreate={() => void newWorkflow()} disabled={creating || loadingExtensions} />
        {preview && <FilePreview key={fileKey(preview)} file={preview} tools={previewTools} />}
        <main className="canvas" inert={!!preview} ref={canvasRef} onDragOver={event => event.preventDefault()} onDrop={onDrop}
          onContextMenu={event => event.preventDefault()}>
          <FlowCanvas inactive={!!preview} key={tab.key} conflicts={conflicts} onInspect={() => setInspectorOpen(true)} onHelp={() => setSettings('keys')} tab={tab} instance={flow} onConnect={onConnect} onEdit={editNode}
            update={update} edit={edit} undo={undo} redo={redo} preferences={preferences.values}
            modules={catalog} packages={snapshot?.packages ?? []} onAdd={addModule}
            onModules={() => showSide('modules', true)} onFiles={() => showSide('files', true)} />
        </main>

        {interrupted && <div className="recovery-note" role="status">
          <span>运行中断 · {interrupted.reason}</span>
          <button className="btn" onClick={() => void resumeRun(interrupted.parent_id)}>从检查点恢复</button>
        </div>}
        <Console onPreview={openFiles} key={tab.key} open={consoleOpen} onToggle={toggleConsole}
          events={events} runId={runId} runState={runState}
          runs={runHistory} historyOpen={historyOpen}
          onToggleHistory={() => void toggleRunHistory()}
          onSelectRun={(id) => void openHistoricalRun(id)}
          onResumeRun={(id) => void resumeRun(id)}
          client={client} cleared={tab.cleared} onClear={() => update(item => ({ ...item, cleared: item.events.length }))}
          module={selectedData?.module ?? null}
          nodeId={selection} config={selectedData?.config ?? {}}
          onChangeConfig={(config) => selection && updateNodeConfig(selection, config)}
          onBridgeAction={handleBridgeAction} onBridgeInteractionDecision={handleBridgeInteractionDecision}
        />
      </div>

      <Inspector key={tab.key + ':' + tab.restores + ':' + (selection ?? '')}
        openGateway={() => setSettings('gateway')}
        nodeTools={selectedData?.module.ref === timerRef ?
          <><div className="timer-status" role="status"><Icon name="clock" />{tab.dirty ? '保存后更新计划' : timerStatus || '尚未启用'}</div>
            {acceptsKeys && needsGateway(tab) && <p className="hint">定时运行不读取浏览器临时密钥。请先在宿主配置网关。</p>}</> :
          (selectedData?.module.module_type === 'output' || selectedData?.module.ref === 'kemo.builtin.kemo-gateway/gateway_agent') && workflow ?
          <Documents onPreview={openFiles} client={client} workflow={workflow.id} node={selection} native={nativeExport} refresh={artifactVersion} /> :
          migration && <button className="btn migrate-gateway" onClick={() => {
            edit(() => migration)
            pushToast('已将模型复制到各节点，可撤销。请在工作台设置中确认网关。')
            setSettings('gateway')
          }}>改用工作台网关</button>}
        overview={<>
          {workflow && <div className="inspect-section">
            <div className="inspect-label">工作流属性</div>
            <div className="field">
              <label htmlFor="workflow-title">名称</label>
              <input id="workflow-title" type="text" value={details.name}
                onChange={event => {
                  const name = event.target.value
                  edit(({ details }) => ({ details: { ...details, name } }), inputGroup.current)
                }} />
            </div>
            <div className="field">
              <label htmlFor="workflow-description">描述</label>
              <textarea id="workflow-description" placeholder="添加工作流描述…" value={details.description ?? ''}
                onChange={event => {
                  const description = event.target.value
                  edit(({ details }) => ({ details: { ...details, description } }), inputGroup.current)
                }} />
            </div>
          </div>}
          <div className="inspect-section outline">
            <div className="inspect-label">节点大纲 · {nodes.length}</div>
            {nodes.map(node => <button className="outline-item" key={node.id} onClick={() => focusNode(node)}><ModuleIcon type={node.data.module.module_type} /><span>{node.data.label}</span><small>{node.data.module.module_type}</small></button>)}
            {!nodes.length && <div className="inspector-empty">暂无节点</div>}
          </div>
        </>}
        onClose={() => setInspectorOpen(false)}
        module={selectedData?.module ?? null}
        nodeId={selectedNode?.id ?? null}
        label={selectedData?.label ?? ''}
        config={selectedData?.config ?? {}}
        sharedConfig={details.shared_config ?? {}}
        providers={configProviders}
        models={inspectorModels}
        gatewayMode={gatewayMode}
        acceptsKeys={acceptsKeys}
        origin={hostOrigin}
        provider={provider && { label: provider.data.label, open: () => focusNode(provider) }}
        sessionKey={acceptsKeys && selection ? tab.gatewayKeys.get(selection)?.api_key ?? '' : ''}
        onSessionKey={key => {
          if (!selection || !acceptsKeys) return
          update(item => {
            const gatewayKeys = new Map(item.gatewayKeys)
            const url = item.nodes.find(n => n.id === selection)?.data.config.base_url
            if (key && typeof url === 'string') gatewayKeys.set(selection, { base_url: url, api_key: key })
            else gatewayKeys.delete(selection)
            return { ...item, gatewayKeys }
          })
        }}
        onChangeLabel={(label) => selection && updateNode(selection, { label })}
        onChangeConfig={(config) => selection && updateNodeConfig(selection, config)}
        onChangeSharedConfig={updateSharedConfig}
        onProbeModel={handleProbeModel}
        onDelete={() => { if (selection) void flow.current?.deleteElements({ nodes: [{ id: selection }] }) }}
        bridgeEvents={bridgeEvents}
        runState={runState}
        onBridgeAction={handleBridgeAction}
        onBridgeInteractionDecision={handleBridgeInteractionDecision}
      />

      <footer className="statusbar">
        <span>{catalog.length} 个模块</span>
        <span className="status-spacer" />
        {preview ? <span>只读预览</span> : <>
        {selected.length > 0 && <span>已选 {selected.length} 个节点</span>}
        <span><Icon name="node" size={14} />{nodes.length} 节点</span>
        <span><Icon name="link" size={14} />{edges.length} 连线</span>
        {workflow && <span>r{workflow.revision}</span>}
        <span>{saving ? '保存中…' : tab.dirty ? '未保存' : workflow ? '已保存' : '就绪'}</span>
        </>}
      </footer>
      {settings && <Settings status={<HostStatus client={client} />} preferences={preferences} initial={settings}
        account={account} logout={async () => {
          if (tabs.some(item => item.dirty || item.saving) && !window.confirm('退出会丢弃未保存的修改。后台任务不会停止，确认退出？')) return
          try { await onLogout() } catch { window.alert('退出失败，请检查连接后重试') }
        }}
        gateway={<GatewayFields moduleRef="workbench" config={{ base_url: gateway.origin }}
          setField={(_, value) => gateway.changeAddress(String(value ?? ''))} origin={hostOrigin}
          gatewayMode={gatewayMode} acceptsKeys={acceptsKeys} sessionKey={gateway.key} onSessionKey={gateway.changeKey}
          onProbeModel={handleProbeModel} onCatalog={gateway.setCatalog} models={inspectorModels} />}
        onClose={() => setSettings(null)}
        openPage={pageMounts.length ? () => { setSettings(null); setPageIndex(0); setPagesOpen(true) } : undefined}
        openPanel={globalPanels.length ? () => { setSettings(null); setGlobalPanelsOpen(true) } : undefined} />}

      {interaction ? (
        <InteractionPanel
          key={runId + ':' + interaction.interactionId}
          schema={interaction.schema}
          busy={interaction.busy}
          onSubmit={(decision) => void submitInteraction(decision)}
          onCancel={() => void cancelRun()}
        />
      ) : null}

      {packagesOpen ? (
        <PackagePanel onUninstall={uninstall}
          installed={snapshot?.packages.filter(pkg => pkg.source === 'user') ?? []}
          client={client}
          onClose={() => setPackagesOpen(false)}
          onChanged={(next) => setSnapshot(next)}
          onToast={(text, kind) => pushToast(text, kind)}
        />
      ) : null}

      {globalPanelsOpen ? (
        <div className="bridge-panel-backdrop" role="dialog" aria-label="扩展面板" onClick={() => setGlobalPanelsOpen(false)}>
          <div className="bridge-panel" onClick={(event) => event.stopPropagation()}>
            <div className="bridge-panel-head">
              <span className="panel-title">模块面板</span>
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
              <span className="panel-title">模块页面</span>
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

      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div className={`toast ${toast.kind}`} key={toast.id}>
            {toast.text}
          </div>
        ))}
      </div>
    </div>
  )
}

export default Workspace
