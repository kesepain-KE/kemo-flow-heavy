import { useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react'
import {
  applyEdgeChanges, applyNodeChanges, Background, MarkerType, ReactFlow, SelectionMode, useReactFlow, useViewport,
  type Connection, type EdgeTypes, type NodeTypes, type ReactFlowInstance,
} from '@xyflow/react'
import type { ModuleInfo, PackageInfo } from '@kemo/client'
import type { Editor, StudioFlowNode, useEditors } from '../lib/editors'
import { newNodeId, newEdgeId } from '../lib/flow'
import { SectionDialog, Sections, type SectionDraft } from './Sections'
import { NodeCard } from './NodeCard'
import { KemoEdge } from './Edges'
import { ContextMenu } from './ContextMenu'
import type { Preferences } from './Workbench'
import { NodePicker } from './NodePicker'
import { Icon } from './Icon'

const arrow = { type: MarkerType.ArrowClosed, width: 24, height: 24, markerUnits: 'userSpaceOnUse', color: '#858b92' }
const nodeTypes = { kemoNode: NodeCard } as unknown as NodeTypes
const edgeTypes = { kemoEdge: KemoEdge } as unknown as EdgeTypes

type HistoryTools = { undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean }

function ZoomTools({ undo, redo, canUndo, canRedo }: HistoryTools) {
  const { zoomIn, zoomOut, fitView, zoomTo } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="canvas-tools nopan">
      <button title="撤销 (Ctrl+Z)" aria-label="撤销" disabled={!canUndo} onClick={undo}><Icon name="undo" /></button>
      <button title="重做 (Ctrl+Y / Ctrl+Shift+Z)" aria-label="重做" disabled={!canRedo} onClick={redo}><Icon name="redo" /></button>
      <i />
      <button title="缩小" aria-label="缩小" onClick={() => void zoomOut()}><Icon name="minus" /></button>
      <button title="重置缩放" className="zoom-value" onClick={() => void zoomTo(1)}>{Math.round(zoom * 100)}%</button>
      <button title="放大" aria-label="放大" onClick={() => void zoomIn()}><Icon name="plus" /></button>
      <button title="适配视图" aria-label="适配视图" onClick={() => void fitView({ padding: 0.2, duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180 })}><Icon name="fit" /></button>
    </div>
  )
}

type Menu = { x: number; y: number; ids: string[]; edge?: string; centered?: boolean }

export function FlowCanvas({ inactive, tab, conflicts, instance, onConnect, onEdit, onInspect, update, edit, undo, redo, onModules, onFiles,
  onAdd, modules, packages, preferences, onHelp }: {
  inactive: boolean
  onInspect: () => void
  onHelp: () => void
  preferences: Preferences
  modules: ModuleInfo[]
  packages: PackageInfo[]
  onAdd: (ref: string, position?: { x: number; y: number }) => void
  edit: ReturnType<typeof useEditors>['edit']
  undo: () => void
  redo: () => void
  tab: Editor
  conflicts: Map<string, string>
  instance: RefObject<ReactFlowInstance<StudioFlowNode> | null>
  onConnect: (connection: Connection) => void
  onEdit: () => void
  update: ReturnType<typeof useEditors>['update']
  onModules: () => void
  onFiles: () => void
}) {
  const [menu, setMenu] = useState<Menu | null>(null)
  const [draft, setDraft] = useState<SectionDraft | null>(null)
  const setSection = (ids: string[], name?: string) => {
    const section = name ? { name, id: draft?.section?.id ?? newNodeId() } : undefined
    const members = new Set(ids)
    edit(current => ({ nodes: current.nodes.map(node => members.has(node.id)
      ? { ...node, selected: false, data: { ...node.data, section } } : node) }))
    setDraft(null)
  }
  const rightClick = useRef<{ x: number; y: number } | null>(null)
  const dragGroup = useRef<symbol | undefined>(undefined)
  const startDrag = () => { dragGroup.current = Symbol() }
  const { nodes, edges, session } = tab
  const visibleEdges = useMemo(() => {
    const byId = new Map(nodes.map(node => [node.id, node]))
    const loopLanes = new Map<string, number>()
    return edges.map(edge => {
      const warning = conflicts.get(edge.id)
      const control = edge.data?.kind === 'control'
      if (!control && !warning && !edge.selected && edge.data?.kind !== 'config') return edge
      const source = byId.get(edge.source), target = byId.get(edge.target)
      const lane = edge.data?.loop ? loopLanes.get(edge.source) ?? 0 : 0
      if (edge.data?.loop) loopLanes.set(edge.source, lane + 1)
      const bounds = control && source && target ? {
        lane,
        sourceBottom: source.position.y + (source.measured?.height ?? 100),
        targetLeft: target.position.x,
        targetRight: target.position.x + (target.measured?.width ?? 216),
      } : undefined
      const color = edge.selected ? '#4d7cfe' : warning ? '#8a3d36' : control ? '#b45309' : '#6b7280'
      return { ...edge, markerEnd: { ...arrow, color }, data: { ...edge.data, warning, bounds } }
    })
  }, [nodes, edges, conflicts])
  const showMenu = (event: MouseEvent | globalThis.MouseEvent, targets: StudioFlowNode[]) => {
    event.preventDefault()
    if (!targets.length) return
    const ids = targets.map(node => node.id)
    update(current => ({
      ...current,
      nodes: current.nodes.map(node => ({ ...node, selected: ids.includes(node.id) })),
      edges: current.edges.map(edge => ({ ...edge, selected: false })),
    }))
    setMenu({ ids, x: event.clientX, y: event.clientY })
  }
  const attached = menu?.ids.length ? edges.filter(edge => menu.ids.includes(edge.source) || menu.ids.includes(edge.target)) : []
  const disconnect = (ids: string[]) => void instance.current?.deleteElements({ edges: ids.map(id => ({ id })) })
  const duplicate = (ids: string[]) => {
    const originals = nodes.filter(node => ids.includes(node.id))
    const sections = new Map(originals.flatMap(n => n.data.section ? [[n.data.section.id, newNodeId()] as const] : []))
    const copies = originals.map(node => ({
      id: newNodeId(), type: node.type, selected: true,
      position: { x: node.position.x + 36, y: node.position.y + 60 },
      data: { ...node.data, state: undefined, config: structuredClone(node.data.config),
        section: node.data.section && { ...node.data.section, id: sections.get(node.data.section.id)! } },
    }))
    const mapped = new Map(originals.map((node, i) => [node.id, copies[i].id]))
    const links = edges.filter(edge => mapped.has(edge.source) && mapped.has(edge.target)).map(edge => ({
      ...edge, id: newEdgeId(), source: mapped.get(edge.source)!, target: mapped.get(edge.target)!, selected: false,
    }))
    edit(current => ({
      nodes: [...current.nodes.map(node => ({ ...node, selected: false })), ...copies],
      edges: [...current.edges, ...links],
    }))
  }
  return (
    <>
      <ReactFlow<StudioFlowNode>
        nodes={nodes} edges={visibleEdges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        onPointerDownCapture={e => {
          rightClick.current = e.button === 2 && e.target instanceof Element && e.target.classList.contains('react-flow__pane')
            ? { x: e.clientX, y: e.clientY } : null
        }}
        onPointerMoveCapture={e => {
          const start = rightClick.current
          if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) rightClick.current = null
        }}
        onPointerCancel={() => { rightClick.current = null }}
        onPointerUpCapture={e => {
          const start = rightClick.current
          rightClick.current = null
          if (e.button === 2 && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 5) {
            setMenu({ ids: [], x: e.clientX, y: e.clientY })
          }
        }}
        onInit={flow => { instance.current = flow }}
        onNodesChange={changes => {
          const rest = changes.filter(change => change.type !== 'remove')
          if (!rest.length) return
          if (rest.some(change => change.type === 'position' && change.position)) {
            const dragging = rest.some(c => c.type === 'position' && c.dragging === true)
            const group = dragGroup.current
            if (!dragging) dragGroup.current = undefined
            if (group && !dragging && rest.every(c => c.type === 'position' && c.dragging === false)) {
              update(current => ({ ...current, nodes: applyNodeChanges(rest, current.nodes) }))
              return
            }
            edit(current => {
              const next = applyNodeChanges(rest, current.nodes)
              const moved = next.some((node, i) => node.position.x !== current.nodes[i].position.x ||
                node.position.y !== current.nodes[i].position.y)
              return moved ? { nodes: next } : {}
            }, group)
          } else update(current => ({ ...current, nodes: applyNodeChanges(rest, current.nodes) }))
        }}
        onNodeDragStart={startDrag} onSelectionDragStart={startDrag}
        onEdgesChange={changes => {
          const rest = changes.filter(change => change.type !== 'remove')
          if (rest.length) update(current => ({ ...current, edges: applyEdgeChanges(rest, current.edges) }))
        }}
        // React Flow 分开发出节点和边的 remove，等完整删除集合到齐后只提交一次。
        onDelete={removed => {
          const ids = new Set(removed.nodes.map(node => node.id))
          const links = new Set(removed.edges.map(edge => edge.id))
          edit(current => ({
            nodes: current.nodes.filter(node => !ids.has(node.id)),
            edges: current.edges.filter(edge => !links.has(edge.id) && !ids.has(edge.source) && !ids.has(edge.target)),
          }))
        }}
        snapToGrid={preferences.snap} snapGrid={[20, 20]}
        onConnect={onConnect}
        selectionOnDrag selectionMode={SelectionMode.Partial} panOnDrag={[1, 2]}
        deleteKeyCode={inactive ? null : ['Backspace', 'Delete']}
        onBeforeDelete={async () => !inactive && !document.querySelector('dialog[open], [role="dialog"], .app[inert]')}
        onNodeClick={onInspect}
        onNodeDoubleClick={onEdit}
        onContextMenuCapture={event => {
          if (!(event.target instanceof Element)) return
          const target = event.target.closest<HTMLElement>('[data-edge-id], .react-flow__edge')
          const id = target?.dataset.edgeId ?? target?.dataset.id
          if (!id) return
          event.preventDefault()
          event.stopPropagation()
          update(item => ({ ...item, nodes: item.nodes.map(n => ({ ...n, selected: false })),
            edges: item.edges.map(e => ({ ...e, selected: e.id === id })) }))
          setMenu({ x: event.clientX, y: event.clientY, ids: [], edge: id })
        }}
        onPaneClick={() => setMenu(null)}
        onPaneContextMenu={event => event.preventDefault()}
        onNodeContextMenu={(event, node) => showMenu(event, node.selected ? nodes.filter(n => n.selected) : [node])}
        onSelectionContextMenu={showMenu}
        onMoveStart={() => setMenu(null)}
        onMoveEnd={(_, viewport) => { session.viewport = viewport }}
        defaultViewport={session.viewport}
        fitView={!session.viewport && nodes.length > 0}
        fitViewOptions={{ padding: 0.22, maxZoom: 1.15 }}
        defaultEdgeOptions={{ markerEnd: arrow }}
        proOptions={{ hideAttribution: true }} minZoom={0.2} maxZoom={2}
      >
        {preferences.grid && <Background gap={20} size={1.1} color="#D8DEE6" />}
        <Sections nodes={nodes} edit={edit} rename={setDraft} remove={setSection} snap={preferences.snap} />
        <ZoomTools undo={undo} redo={redo} canUndo={!!tab.past.length} canRedo={!!tab.future.length} />
      </ReactFlow>
      {draft && <SectionDialog draft={draft} close={() => setDraft(null)} save={name => setSection(draft.ids, name)} />}
      {preferences.hints && <button className="canvas-help" title="快捷键与操作" aria-label="快捷键与操作" onClick={onHelp}>
        <Icon name="help" size={18} />
      </button>}
      {!nodes.length && (
        <div className="canvas-empty">
          <div className="empty-flow"><Icon name="node" size={24} /><i /><Icon name="modules" size={26} /><i /><Icon name="play" size={20} /></div>
          <h2>{tab.workflow ? '添加第一个节点' : '开始搭建工作流'}</h2>
          <p>右键空白处添加节点，或从模块库拖入。</p>
          <div><button className="btn accent" onClick={event => {
            const rect = event.currentTarget.closest('.canvas-empty')!.getBoundingClientRect()
            setMenu({ ids: [], x: rect.left + rect.width / 2 - 160, y: rect.top + Math.max(6, rect.height / 2 - 200), centered: true })
          }}><Icon name="plus" />添加节点</button>
            <button className="btn" onClick={onFiles}><Icon name="files" />打开工作流</button></div>
        </div>
      )}
      {menu?.edge && <ContextMenu x={menu.x} y={menu.y} className="edge-menu" label="连线操作" onClose={() => setMenu(null)}
        items={[{ label: '删除连线', icon: 'trash', key: 'Del', danger: true, run: () => disconnect([menu.edge!]) }]} />}
      {menu && !menu.edge && !menu.ids.length && <NodePicker key={menu.x + ':' + menu.y} x={menu.x} y={menu.y}
        modules={modules} packages={packages} onClose={() => setMenu(null)} onModules={onModules}
        onAdd={ref => {
          if (menu.centered) return onAdd(ref)
          const point = instance.current?.screenToFlowPosition({ x: menu.x, y: menu.y })
          if (point) onAdd(ref, point)
        }} />}
      {menu && menu.ids.length > 0 && <ContextMenu x={menu.x} y={menu.y} className="node-menu" label="节点操作" onClose={() => setMenu(null)}
        caption={menu.ids.length > 1 ? `已选中 ${menu.ids.length} 个节点` : undefined}
        items={[
          ...(menu.ids.length === 1 ? [{ label: '编辑节点', icon: 'edit' as const, run: onEdit }] : []),
          { label: '复制节点', icon: 'copy', run: () => duplicate(menu.ids) }, null,
          { label: '创建分区', icon: 'section', run: () => setDraft({ ids: menu.ids }) },
          ...(nodes.some(n => menu.ids.includes(n.id) && n.data.section)
            ? [{ label: '移出分区', icon: 'output' as const, run: () => setSection(menu.ids) }] : []),
          ...(attached.length ? [{ label: '断开连线', icon: 'disconnect' as const,
            children: [
              ...attached.map(edge => {
                const name = (id: string) => nodes.find(n => n.id === id)?.data.label ?? id
                return { label: name(edge.source) + ' → ' + name(edge.target) + ' · ' + edge.targetHandle,
                  run: () => disconnect([edge.id]) }
              }),
              ...(attached.length > 1 ? [null, { label: '全部断开', danger: true, run: () => disconnect(attached.map(edge => edge.id)) }] : []),
            ] }] : []),
          { label: '删除节点', icon: 'trash', key: 'Del', danger: true,
            run: () => void instance.current?.deleteElements({ nodes: menu.ids.map(id => ({ id })) }) },
        ]} />}
    </>
  )
}
