import type { ModuleInfo, PortDefinition, WorkflowDocument, WorkflowEdge, WorkflowNode } from '@kemo/client'

export const timerRef = 'kemo.builtin.text-tools/timer'
export const counterRef = 'kemo.builtin.text-tools/loop_counter'
export const joinRef = 'kemo.builtin.text-tools/all_of'
export type Section = { id: string; name: string }

export function dataUpstream(edges: { source: string; target: string; data?: { kind?: unknown } }[], from: string, to: string) {
  const seen = new Set<string>()
  const queue = [from]
  while (queue.length) {
    const id = queue.pop()!
    if (id === to) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const edge of edges) if (edge.source === id && (!edge.data?.kind || edge.data.kind === 'data')) queue.push(edge.target)
  }
  return false
}

export interface StudioNodeData extends Record<string, unknown> {
  label: string
  module: ModuleInfo
  config: Record<string, unknown>
  state?: string
  section?: Section
}

export function deliveryMode(config: Record<string, unknown>) {
  return config.tools === false ? 'text' : String(config.delivery ?? (config.output_file ? 'named' : 'text'))
}

export function deliveryWarning(data: StudioNodeData, port?: string | null): string | undefined {
  if (data.module.ref !== 'kemo.builtin.kemo-gateway/gateway_agent' ||
      !data.module.outputs?.some(output => output.id === 'files')) return
  const mode = deliveryMode(data.config)
  if (port === 'file' && mode !== 'named') return '交付文件需选择「指定文件」'
  if (port === 'files' && mode !== 'auto') return '交付文件组需选择「自动收集」'
}

export function deliveryConflicts(nodes: { id: string; data: StudioNodeData }[],
  edges: { id: string; source: string; sourceHandle?: string | null }[]) {
  const byId = new Map(nodes.map(node => [node.id, node.data]))
  const conflicts = new Map<string, string>()
  for (const edge of edges) {
    const data = byId.get(edge.source)
    if (!data) continue
    const warning = deliveryWarning(data, edge.sourceHandle)
    if (warning) conflicts.set(edge.id, data.label + '：' + warning + '，或移除此连线')
  }
  return conflicts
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
      return '#0899b9'
    default:
      return '#52525b'
  }
}

export function moduleKindLabel(module: ModuleInfo): string {
  const type = module.module_type
  return type === 'input' ? 'INPUT' : type === 'output' ? 'OUTPUT' : type.toUpperCase()
}

export function agentOptions(module: ModuleInfo) {
  const choices = module.implementation?.runtime_choices
  if (!choices || typeof choices !== 'object') return
  const fallback = module.implementation?.runtime
  const entries = Object.entries(choices)
  const first = entries.find(([, ref]) => ref === fallback)?.[0]
  if (!first) return
  return { first, names: [first, ...entries.map(([name]) => name).filter(name => name !== first)] }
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
  const options = agentOptions(module)
  if (options) config.agent = options.first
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
  const sections = new Map<string, Section>()
  const groups = document.metadata?.studio_groups
  if (Array.isArray(groups)) for (const group of groups) {
    if (typeof group?.id !== 'string' || typeof group.name !== 'string' || !Array.isArray(group.nodes)) continue
    for (const id of group.nodes) sections.set(id, { id: group.id, name: group.name })
  }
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
        section: sections.get(node.id),
      } satisfies StudioNodeData,
    }
  })
}

export function docToEdges(document: WorkflowDocument) {
  const counters = new Set(document.nodes.filter(node => node.module === counterRef).map(node => node.id))
  return document.edges.map((edge) => ({
    id: edge.id,
    source: edge.source_node,
    target: edge.target_node,
    sourceHandle: counters.has(edge.source_node) && edge.source_port === 'route' && edge.label
      ? 'route:' + edge.label : edge.source_port ?? null,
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
    data?: { kind?: string; label?: string; loop?: number; port?: string }
  }>,
): WorkflowDocument {
  const groups = new Map<string, Section & { nodes: string[] }>()
  for (const node of nodes) {
    const section = node.data.section
    if (!section) continue
    if (!groups.has(section.id)) groups.set(section.id, { ...section, nodes: [] })
    groups.get(section.id)!.nodes.push(node.id)
  }
  const metadata = { ...base.metadata }
  if (groups.size) metadata.studio_groups = [...groups.values()]
  else delete metadata.studio_groups
  return {
    ...base,
    ...(base.metadata || groups.size ? { metadata } : {}),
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
        source_port: kind === 'control' && edge.data?.port === 'route' ? 'route' : edge.sourceHandle ?? undefined,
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
