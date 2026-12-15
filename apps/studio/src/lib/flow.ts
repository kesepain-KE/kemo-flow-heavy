import type { ModuleInfo, PortDefinition, WorkflowDocument, WorkflowEdge, WorkflowNode } from '@kemo/client'

export interface StudioNodeData extends Record<string, unknown> {
  label: string
  module: ModuleInfo
  config: Record<string, unknown>
  state?: string
}

export function portColor(port: PortDefinition): string {
  switch (port.data_type) {
    case 'text':
      return '#2563eb'
    case 'number':
    case 'integer':
      return '#0f766e'
    case 'boolean':
      return '#7c3aed'
    case 'object':
      return '#52525b'
    case 'file':
    case 'image':
    case 'video':
    case 'audio':
      return '#e8590c'
    default:
      return '#52525b'
  }
}

export function moduleKindLabel(module: ModuleInfo): string {
  const type = module.module_type
  return type === 'input' ? 'INPUT' : type === 'output' ? 'OUTPUT' : type.toUpperCase()
}

export function moduleGlyph(module: ModuleInfo): string {
  const type = module.module_type
  if (type === 'input') return 'IN'
  if (type === 'output') return 'OUT'
  if (type === 'agent') return 'AG'
  if (type === 'script') return 'JS'
  if (type === 'decision') return '?'
  return type.slice(0, 2).toUpperCase()
}

export function defaultConfig(module: ModuleInfo): Record<string, unknown> {
  const config: Record<string, unknown> = {}
  for (const mount of module.ui ?? []) {
    const schema = mount.schema as { properties?: Record<string, { default?: unknown }> } | undefined
    for (const [key, property] of Object.entries(schema?.properties ?? {})) {
      if (property.default !== undefined) {
        config[key] = property.default
      }
    }
  }
  return config
}

let nodeSeq = 0
let edgeSeq = 0

export function newNodeId(): string {
  nodeSeq += 1
  return `n_${Date.now().toString(36)}_${nodeSeq}`
}

export function newEdgeId(): string {
  edgeSeq += 1
  return `e_${Date.now().toString(36)}_${edgeSeq}`
}

export function makeNode(module: ModuleInfo, position: { x: number; y: number }): WorkflowNode {
  return {
    id: newNodeId(),
    type: 'module',
    label: module.display.name,
    position,
    config: defaultConfig(module),
    module: module.ref,
  }
}

export function docToNodes(document: WorkflowDocument, modules: Map<string, ModuleInfo>) {
  return document.nodes.map((node) => {
    const module = node.module ? modules.get(node.module) : undefined
    if (!module) {
      throw new Error(`工作流节点 ${node.id} 引用了未注册模块 ${node.module ?? '(空)'}`)
    }
    return {
      id: node.id,
      type: 'kemoNode',
      position: node.position,
      data: {
        label: node.label ?? module.display.name,
        module,
        config: node.config ?? {},
      } satisfies StudioNodeData,
    }
  })
}

export function docToEdges(document: WorkflowDocument) {
  return document.edges.map((edge) => ({
    id: edge.id,
    source: edge.source_node,
    target: edge.target_node,
    sourceHandle: edge.source_port ?? null,
    targetHandle: edge.target_port,
    type: 'kemoEdge',
    data: {
      port: edge.source_port ?? '',
      kind: edge.kind ?? 'data',
      label: edge.label ?? '',
      loop: edge.loop?.max_iterations,
    },
  }))
}

export function nodesToDoc(
  base: WorkflowDocument,
  nodes: Array<{ id: string; position: { x: number; y: number }; data: StudioNodeData }>,
  edges: Array<{
    id: string
    source: string
    target: string
    sourceHandle?: string | null
    targetHandle?: string | null
    data?: { kind?: string; label?: string; loop?: number }
  }>,
): WorkflowDocument {
  return {
    ...base,
    nodes: nodes.map((node) => ({
      id: node.id,
      type: 'module' as const,
      label: node.data.label,
      position: node.position,
      config: node.data.config,
      module: node.data.module.ref,
    })),
    edges: edges.map<WorkflowEdge>((edge) => {
      const kind =
        edge.data?.kind === 'control' ? 'control' : edge.data?.kind === 'config' ? 'config' : 'data'
      const label = edge.data?.label ? edge.data.label : undefined
      return {
        id: edge.id,
        source_node: edge.source,
        source_port: edge.sourceHandle ?? undefined,
        target_node: edge.target,
        target_port: edge.targetHandle ?? '',
        kind,
        ...(kind === 'control' && label ? { label } : {}),
        ...(kind === 'control' && edge.data?.loop
          ? { loop: { max_iterations: edge.data.loop } }
          : {}),
      }
    }),
  }
}

export function portsCompatible(source: PortDefinition, target: PortDefinition): { ok: boolean; reason?: string } {
  const sourceDimension = source.dimension ?? 'single'
  const targetDimension = target.dimension ?? 'single'
  if (sourceDimension !== targetDimension) {
    return { ok: false, reason: `维度不兼容：${sourceDimension} → ${targetDimension}` }
  }
  if (source.data_type === target.data_type) {
    return { ok: true }
  }
  const wildcard = ['object', 'custom']
  if (wildcard.includes(source.data_type) || wildcard.includes(target.data_type)) {
    return { ok: true }
  }
  return { ok: false, reason: `类型不兼容：${source.data_type} → ${target.data_type}` }
}

export function describePort(port: PortDefinition): string {
  return `${port.id}:${port.data_type}${(port.dimension ?? 'single') === 'list' ? '[]' : ''}`
}

export function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}
