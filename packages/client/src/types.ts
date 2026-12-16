/**
 * KEMO-FLOW-HEAVY 前端契约类型。
 *
 * 这些类型镜像 Rust `kemo-contracts` 与宿主 HTTP API 的线上结构；
 * 前端不重新发明语义，只消费注册包与运行事件。
 */

export type DataType =
  | 'text'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'object'
  | 'file'
  | 'image'
  | 'video'
  | 'audio'
  | 'custom'

export type Dimension = 'single' | 'list'

/** 不可变资产引用（媒体端口线上值）。 */
export interface AssetRef {
  asset_id: string
  mime_type?: string
  size_bytes?: number
  file_name?: string
  metadata?: Record<string, unknown>
}

/** 资产库记录元数据（宿主 HTTP API）。 */
export interface AssetRecord {
  asset_id: string
  sha256: string
  mime_type: string
  file_name?: string | null
  size_bytes: number
  source: string
  created_at: string
}

export interface PortDefinition {
  id: string
  label?: string
  data_type: DataType
  dimension?: Dimension
  required?: boolean
  default?: unknown
  custom_type?: string
}

export interface UiMount {
  mount: string
  kind: 'declarative' | 'component' | string
  title?: string
  schema?: Record<string, unknown>
  entry?: string
  component?: string
  resource_package?: string
  resource_version?: string
  capabilities?: string[] | null
  props?: Record<string, unknown>
  priority?: number
}

export interface ModuleLimits {
  timeout_seconds?: number
  max_output_bytes?: number
}

export interface ConfigInputDefinition {
  id: string
  label?: string
  module_type: string
  required?: boolean
  multiple?: boolean
}

export interface ModuleInfo {
  ref: string
  package: string
  version: string
  display: PackageInfo['display']
  module_type: string
  inputs: PortDefinition[]
  outputs: PortDefinition[]
  config_inputs?: ConfigInputDefinition[] | null
  control?: Record<string, unknown> | null
  interaction?: Record<string, unknown> | null
  implementation?: Record<string, unknown> | null
  limits?: ModuleLimits | null
  ui?: UiMount[] | null
}

export interface PackageInfo {
  id: string
  version: string
  display: {
    name: string
    description?: string
    icon?: string
    category?: string
    tags?: string[]
  }
  root: string
  source: 'dev' | 'user' | 'builtin' | string
  trust: string
  warnings: string[]
  contributions?: Array<{ kind: string; id: string; display?: { name: string } }>
}

export interface PackageUpload {
  files: { path: string; base64: string }[]
}

export interface PackagePlan {
  install: { package_id: string; name: string; version: string; permissions: string[]; sha256: string }[]
  satisfied: string[]
  optional: string[]
}

export interface ExtensionSnapshot {
  ui_components: {
    ref: string; package: string; version: string; entry: string; bridge: string
    mounts: string[]; capabilities: string[] | null; props_schema: Record<string, unknown> | null
  }[]
  framework_version: string
  packages: PackageInfo[]
  modules: ModuleInfo[]
  executors: Array<{
    ref: string
    package: string
    version: string
    languages: string[]
    transport: string
    protocol: string
    entry: string
    source: string
  }>
  /** 已注册模型声明（Phase 3 本地模型服务；由 manifest 的 model 贡献提供）。 */
  models?: ModelInfo[] | null
  /** 已注册 API 适配器（manifest 的 api_adapter 贡献提供）。 */
  api_adapters?: ApiAdapterInfo[] | null
  errors: Array<{ manifest: string; message: string }>
  warnings: string[]
}

/** 模型能力状态（镜像 manifest.schema.json#/$defs/CapabilityStatus）。 */
export type CapabilityStatus = 'supported' | 'unsupported' | 'unknown'

/** 已注册模型声明（开发模式来自注册包 model 贡献；独占模式来自 KEMO Gateway 实时目录）。 */
export interface ModelInfo {
  /** 独占模式：网关目录中的公开模型 ID（Kemo Protocol 2.0 `data[].id`）。 */
  id?: string
  /** 独占模式：网关供应商 ID（`provider_id`）。 */
  provider_id?: string
  /** 独占模式：能力任务（llm / embedding / rerank）。 */
  task?: string
  ref?: string
  package?: string
  version?: string
  source?: string
  display?: { name: string; description?: string; icon?: string; category?: string }
  provider?: string
  model?: string
  modalities?: { input: string[]; output: string[] }
  context_window?: number | null
  max_output_tokens?: number | null
  capabilities?: Partial<Record<'structured_output' | 'tool_calling' | 'reasoning' | 'streaming', CapabilityStatus>> | null
  params_schema?: Record<string, unknown> | null
  secret_refs?: Array<{ id: string; required?: boolean }> | null
  ui?: UiMount[] | null
}

/** 已注册 API 适配器（协议翻译完全位于注册包内）。 */
export interface ApiAdapterInfo {
  ref: string
  package: string
  version: string
  source: string
  display: { name: string; description?: string; icon?: string; category?: string }
  protocol: string
  execution: Record<string, unknown>
  config_schema?: Record<string, unknown> | null
  ui?: UiMount[] | null
}

/** `GET /api/models` 的返回体。 */
export interface ModelCatalog {
  models: ModelInfo[]
  api_adapters: ApiAdapterInfo[]
  protocol?: string
  protocol_version?: string
  source?: string
  reachable?: boolean
  count?: number
  /** 独占模式元信息（KEMO Gateway 实时目录与宿主策略摘要）。 */
  gateway?: {
    mode: 'enforced' | 'development'
    protocol: string
    protocol_version: string
    package: string
    official_package_verified: boolean
    supports_run_keys?: boolean
    catalog?: Record<string, unknown>
    catalog_metrics?: Record<string, unknown>
    policy?: Record<string, unknown>
  } | null
}

/** `POST /api/models/probe` 的返回体。 */
export interface ModelProbeResult {
  ok: boolean
  protocol?: string
  protocol_version?: string
  source?: string
  adapter?: { ref: string; package: string; version: string; protocol: string } | null
  latency_ms?: number
  result?: Record<string, unknown> | null
  error?: { code: string; message: string; retryable?: boolean } | null
  logs?: Array<{ level?: string; message?: string }>
}

export interface WorkflowNode {
  id: string
  type: 'module'
  label?: string
  position: { x: number; y: number }
  config: Record<string, unknown>
  module?: string
}

export interface WorkflowEdge {
  id: string
  source_node: string
  source_port?: string
  target_node: string
  target_port: string
  kind?: 'data' | 'control' | 'config'
  label?: string
  loop?: { max_iterations?: number }
}

export interface WorkflowDocument {
  schema_version: number
  id: string
  name: string
  description?: string
  revision: number
  created_at?: string | null
  updated_at?: string | null
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  metadata: Record<string, unknown>
  /** 工作流级共享配置：键为配置模块引用（QualifiedRef），值为该模块的共享字段对象。 */
  shared_config?: Record<string, Record<string, unknown>>
}

export interface WorkflowSummary {
  id: string
  name: string
  revision: number
  updated_at?: string | null
  node_count?: number
}

export interface ResourceEntry {
  id: string
  name: string
  folder: boolean
  parent_id: string | null
  trash_root: string | null
  deleted_at: string | null
  created_at: string
  updated_at: string
  revision: number
  node_count: number
  edge_count: number
}

export type BundleItem = { parent: number | null } & (
  | { kind: 'folder'; name: string }
  | { kind: 'workflow'; document: WorkflowDocument }
)
export type ResourceEdit =
  | { action: 'folder'; name: string; parent: string | null }
  | { action: 'rename'; id: string; name: string }
  | { action: 'move' | 'copy' | 'restore_to'; ids: string[]; parent: string | null }
  | { action: 'import'; items: BundleItem[]; parent: string | null }
  | { action: 'trash' | 'purge'; ids: string[]; expected: string[] }
  | { action: 'restore'; ids: string[] }

export type RunState =
  | 'created'
  | 'running'
  | 'waiting_interaction'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'cancelling'
  | 'cancelled'
  | 'interrupted'

export interface Recovery {
  parent_id: string
  workflow_id: string
  child_id: string | null
  reason: string | null
}

export interface RunRecord {
  recovery?: Recovery | null
  run_id: string
  workflow_id: string
  workflow_revision: number
  state: RunState
  created_at: string
  updated_at: string
  error: { code: string; message: string; retryable?: boolean } | null
}

export interface RuntimeEvent {
  protocol: string
  run_id: string
  seq: number
  event_id: string
  ts: string
  node_id?: string | null
  execution_id?: string | null
  type: string
  payload: Record<string, unknown>
}

export interface NodeRunRecord {
  run_id: string
  node_id: string
  execution_id?: string | null
  attempt?: number
  state: string
  inputs?: Record<string, unknown> | null
  outputs?: Record<string, unknown> | null
  error?: { code: string; message: string } | null
  started_at?: string | null
  finished_at?: string | null
}

export interface ValidationReport {
  valid: boolean
  problems: string[]
  warnings: string[]
  node_count?: number
  edge_count?: number
}

/** 程序化调用（POST /api/workflows/{id}/invoke）的同步结果。 */
export interface WorkflowInvocation {
  run_id: string
  workflow_id: string
  workflow_revision?: number
  state: string
  /** 等待超时仍在运行（或挂起交互）时为 true；此时可继续轮询 events_url。 */
  timed_out: boolean
  /** 运行已挂起为 waiting_interaction，等待外部提交决策。 */
  waiting_interaction: boolean
  duration_ms: number
  error?: { code: string; message: string } | null
  events_url: string
  /** `waiting_interaction` 时最近一次交互请求（可直接提交决策）。 */
  interaction?: {
    interaction_id?: string | null
    schema?: InteractionSchema | null
    node_id?: string | null
  } | null
  nodes: NodeRunRecord[]
}

export interface ApiErrorBody {
  error?: { code?: string; message?: string; details?: unknown }
}

/** 交互字段（镜像 schemas/v1/ui.schema.json#/$defs/InteractionField 的渲染子集）。 */
export interface InteractionOption {
  value: string
  label?: string
  description?: string
}

export interface InteractionField {
  id: string
  label: string
  description?: string
  type: 'single_choice' | 'multi_choice' | 'approve_reject' | 'slider' | 'number' | 'text' | 'form'
  options?: InteractionOption[]
  approve_label?: string
  reject_label?: string
  multiline?: boolean
  max_length?: number
  minimum?: number
  maximum?: number
  step?: number
  default?: unknown
  schema?: Record<string, unknown>
}

/** 人工交互请求（runtime event `node.interaction_requested` 的 payload.schema）。 */
export interface InteractionSchema {
  title: string
  description?: string
  fields: InteractionField[]
  submit_label?: string
  allow_cancel?: boolean
  comment?: { enabled?: boolean; placeholder?: string; max_length?: number }
}

export interface InteractionEnvelope {
  interaction_id: string
  schema: InteractionSchema
  timeout_seconds?: number
  default_decision?: Record<string, unknown>
}

export interface PackageInstallResult {
  installed: boolean
  package_id: string
  version: string
  root: string
  plan: PackagePlan
  extensions: ExtensionSnapshot
}

export interface PackageUninstallResult {
  uninstalled: boolean
  package_id: string
  removed_path: string
  recovery_path: string
  extensions: ExtensionSnapshot
}
