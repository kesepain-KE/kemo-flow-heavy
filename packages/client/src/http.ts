/**
 * 宿主 HTTP API 客户端。
 *
 * 默认走同源 `/api`（开发时由 Vite 代理到 Rust 宿主）；也可传入完整 base。
 */

import type {
  ApiErrorBody,
  BundleItem,
  ResourceEdit,
  ResourceEntry,
  AssetRecord,
  ExtensionSnapshot,
  PackageInstallResult,
  PackagePlan,
  PackageUpload,
  PackageUninstallResult,
  ModelCatalog,
  ModelProbeResult,
  NodeRunRecord,
  Recovery,
  RunRecord,
  RuntimeEvent,
  ValidationReport,
  WorkflowDocument,
  WorkflowInvocation,
} from './types'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface WebSession {
  stage: 'token' | 'user' | 'ready'
  token_enabled: boolean
  user_enabled: boolean
  username: string | null
  expires_ms: number | null
}

export type ArtifactTarget = { workflow_id: string; run_id: string } & (
  { kind: 'file'; seq: number } | { kind: 'run' }
)

export interface ClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
}

type RunConnection = { base_url: string; api_key: string }
interface RunOptions {
  revision: number
  gateway?: RunConnection
  gateway_keys?: Record<string, RunConnection>
}

interface RequestOptions {
  idempotencyKey?: string
  signal?: AbortSignal
  body?: unknown
  method?: string
}

async function request<T>(base: string, path: string, options: RequestOptions, fetchImpl: typeof fetch): Promise<T> {
  const response = await fetchImpl(`${base}${path}`, {
    method: options.method ?? 'GET',
    signal: options.signal,
    headers: { 'content-type': 'application/json', ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  let payload: unknown = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }
  if (!response.ok) {
    const body = (payload ?? {}) as ApiErrorBody
    throw new ApiError(
      response.status,
      body.error?.code ?? 'http_error',
      body.error?.message ?? `请求失败（HTTP ${response.status}）`,
      body.error?.details,
    )
  }
  return payload as T
}

export class KemoClient {
  private readonly base: string
  private readonly fetchImpl: typeof fetch

  constructor(options: ClientOptions = {}) {
    this.base = (options.baseUrl ?? '/api').replace(/\/$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private req<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return request<T>(this.base, path, options, this.fetchImpl)
  }

  session() {
    return this.req<WebSession>('/auth/status')
  }

  verifyToken(token: string) {
    return this.req<WebSession>('/auth/token', { method: 'POST', body: { token } })
  }

  login(username: string, password: string) {
    return this.req<WebSession>('/auth/login', { method: 'POST', body: { username, password } })
  }

  logout() {
    return this.req<WebSession>('/auth/logout', { method: 'POST', body: {} })
  }

  health() {
    return this.req<{ ok: boolean; product: string; framework: string; phase: number; runtime: string; native_export?: boolean }>('/health')
  }

  systemStatus(signal?: AbortSignal) {
    return this.req<{
      ready: boolean; maintenance: boolean; database_writable: boolean; directories_present: boolean
      active: number; max_active: number; queued: number; max_queued: number; waiting: number
      outcome_unknown: number; deferred: number; asset_bytes: number; quota_bytes: number
      review: { run_id: string; operation_id: string; node_id: string; updated_at: string }[]
    }>('/system/status', { signal })
  }

  maintenance(enabled: boolean) {
    return this.req<{ maintenance: boolean }>('/system/maintenance', { method: 'POST', body: { enabled } })
  }

  async extensions(): Promise<ExtensionSnapshot> {
    const data = await this.req<{ extensions: ExtensionSnapshot }>('/extensions')
    return data.extensions
  }

  async reloadExtensions(): Promise<void> {
    await this.req<unknown>('/extensions/reload', { method: 'POST', body: {} })
  }

  /** 已注册模型与 API 适配器（Phase 3 本地模型服务，来自注册包声明）。 */
  getModels(): Promise<ModelCatalog> {
    return this.req<ModelCatalog>('/models')
  }

  /** 通过已注册 API 适配器探测端点可达性并列出模型。 */
  probeModel(body: {
    adapter?: string
    base_url?: string
    model?: string
    api_key?: string
    provider_config?: Record<string, unknown>
    timeout_seconds?: number
  }): Promise<ModelProbeResult> {
    return this.req<ModelProbeResult>('/models/probe', { method: 'POST', body })
  }

  planPackages(packages: PackageUpload[]): Promise<PackagePlan> {
    return this.req('/packages/plan', { method: 'POST', body: { packages } })
  }

  installPackages(packages: PackageUpload[], confirmation: PackagePlan['install']): Promise<PackageInstallResult> {
    return this.req('/packages/install', { method: 'POST', body: { packages, confirmation } })
  }

  uninstallPackage(packageId: string): Promise<PackageUninstallResult> {
    return this.req('/packages/uninstall', { method: 'POST', body: { package_id: packageId } })
  }

  async listResources(): Promise<ResourceEntry[]> {
    const data = await this.req<{ resources: ResourceEntry[] }>('/resources')
    if (!Array.isArray(data.resources)) throw new ApiError(404, 'resources_missing', '当前宿主不支持资源管理器，请重启新版宿主')
    return data.resources
  }

  async editResources(edit: ResourceEdit) {
    const data = await this.req<{ ids: string[] }>('/resources', { method: 'POST', body: edit })
    return data.ids
  }

  exportResources(ids: string[]) {
    return this.req<{ format: 'kemo.resources/v1'; items: BundleItem[] }>('/resources/export', { method: 'POST', body: { ids } })
  }

  async listWorkflows(): Promise<Array<{ id: string; name: string; revision: number; updated_at?: string | null }>> {
    const data = await this.req<{ workflows: Array<{ id: string; name: string; revision: number; updated_at?: string | null }> }>('/workflows')
    return data.workflows
  }

  async getWorkflow(id: string): Promise<WorkflowDocument> {
    const data = await this.req<{ workflow: WorkflowDocument }>(`/workflows/${encodeURIComponent(id)}`)
    return data.workflow
  }

  async createWorkflow(name: string, description?: string, parent?: string | null): Promise<{ workflow: WorkflowDocument; revision: number }> {
    return this.req(`/workflows`, { method: 'POST', body: { name, description, parent } })
  }

  async updateWorkflow(document: WorkflowDocument): Promise<{ workflow: WorkflowDocument; revision: number }> {
    return this.req(`/workflows/${encodeURIComponent(document.id)}`, { method: 'PUT', body: document })
  }

  async deleteWorkflow(id: string): Promise<void> {
    await this.req(`/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' })
  }

  validateWorkflow(id: string) {
    return this.req<ValidationReport>(`/workflows/${encodeURIComponent(id)}/validate`, { method: 'POST', body: {} })
  }

  workflowTimer(workflowId: string) {
    return this.req<{ timer: { next_at: number | null; last_run: string | null; notice: string | null } | null }>(
      '/workflows/' + encodeURIComponent(workflowId) + '/timer')
  }

  workflowArtifacts(workflowId: string, offset: number, nodeId?: string, trashed = false) {
    const query = new URLSearchParams({ offset: String(offset) })
    if (nodeId) query.set('node_id', nodeId)
    if (trashed) query.set('trashed', 'true')
    return this.req<{ events: RuntimeEvent[]; has_more: boolean; trashed?: boolean }>('/workflows/' + encodeURIComponent(workflowId) + '/artifacts?' + query)
  }

  setArtifactTrash(items: ArtifactTarget[], trashed: boolean) {
    return this.req<{ changed: number }>('/artifacts/trash', {
      method: 'POST', body: { items, trashed },
    })
  }

  saveArtifact(event: RuntimeEvent, directory: string) {
    return this.req<{ saved: boolean }>('/artifacts/save', {
      method: 'POST', body: { run_id: event.run_id, seq: event.seq, directory },
    })
  }

  createRun(workflowId: string, options?: RunOptions, idempotencyKey?: string) {
    return this.req<{ run_id: string; workflow_id: string; events_url: string; status: string }>(
      `/workflows/${encodeURIComponent(workflowId)}/runs`,
      { method: 'POST', body: options ?? {}, idempotencyKey },
    )
  }

  /**
   * 程序化调用：创建工作流运行并同步等待结束（终态 / `waiting_interaction` / 超时）。
   *
   * 适合 CLI、脚本与外部系统集成；不依赖事件流轮询。返回节点状态与 `events_url`，
   * `waiting_interaction` 为 true 时运行仍挂起，可提交决策或取消。
   */
  invokeWorkflow(workflowId: string, options: { timeoutMs?: number; idempotencyKey?: string } = {}): Promise<WorkflowInvocation> {
    return this.req<WorkflowInvocation>(`/workflows/${encodeURIComponent(workflowId)}/invoke`, {
      method: 'POST',
      idempotencyKey: options.idempotencyKey,
      body: { timeout_ms: options.timeoutMs },
    })
  }

  listRuns(workflowId?: string) {
    return this.req<{ runs: RunRecord[] }>(workflowId ? `/runs?workflow_id=${encodeURIComponent(workflowId)}` : '/runs')
  }

  listActiveRuns() {
    return this.req<{ runs: Omit<RunRecord, 'error'>[]; attention?: Recovery[] }>('/runs/active')
  }

  getRun(runId: string) {
    return this.req<RunRecord>(`/runs/${encodeURIComponent(runId)}`)
  }

  async latestContinuation(run: RunRecord) {
    const seen = new Set<string>()
    while (run.recovery?.child_id && !seen.has(run.run_id)) {
      seen.add(run.run_id)
      const next = await this.getRun(run.recovery.child_id)
      if (next.workflow_id !== run.workflow_id) throw new Error('检查点工作流不匹配')
      run = next
    }
    return run
  }

  getRunNodes(runId: string) {
    return this.req<{ nodes: NodeRunRecord[] }>(`/runs/${encodeURIComponent(runId)}/nodes`)
  }

  async getRunEvents(runId: string, sinceSeq = 0, limit = 500): Promise<{ events: RuntimeEvent[]; last_seq: number; has_more: boolean }> {
    return this.req(`/runs/${encodeURIComponent(runId)}/events?since_seq=${sinceSeq}&limit=${limit}`)
  }

  cancelRun(runId: string) {
    return this.req<{ cancelled: boolean }>(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: {} })
  }

  async resumeRun(runId: string, options?: RunOptions): Promise<{ run_id: string; parent_run_id: string; workflow_id: string; trigger: string; status: string }> {
    return this.req(`/runs/${encodeURIComponent(runId)}/resume`, { method: 'POST', body: options ?? {} })
  }

  async respondInteraction(runId: string, interactionId: string, decision: Record<string, unknown>): Promise<void> {
    await this.req<unknown>(
      `/runs/${encodeURIComponent(runId)}/interactions/${encodeURIComponent(interactionId)}`,
      { method: 'POST', body: { decision } },
    )
  }

  listAssets(limit = 100) {
    return this.req<{ assets: AssetRecord[] }>(`/assets?limit=${limit}`)
  }

  getAsset(assetId: string) {
    return this.req<{ asset: AssetRecord }>(`/assets/${encodeURIComponent(assetId)}`)
  }

  /** 资产内容 URL（可直接用于 img/audio/video 的 src）。 */
  assetUrl(assetId: string, options: { mimeType?: string; fileName?: string; download?: boolean; event?: Pick<RuntimeEvent, 'run_id' | 'seq'> } = {}): string {
    const query = new URLSearchParams()
    if (options.event) {
      query.set('run_id', options.event.run_id)
      query.set('seq', String(options.event.seq))
    }
    if (options.mimeType) query.set('mime', options.mimeType)
    if (options.fileName) query.set('file_name', options.fileName)
    if (options.download) query.set('download', 'true')
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return `${this.base}/assets/${encodeURIComponent(assetId)}/content${suffix}`
  }

  /** 上传原始字节到资产库（注册包 Bridge 面板与 Studio 共用）。 */
  async uploadAsset(
    data: Uint8Array | ArrayBuffer | Blob,
    options: { fileName?: string; mimeType?: string; source?: string } = {},
  ): Promise<{ asset: AssetRecord }> {
    const query = new URLSearchParams()
    if (options.fileName) query.set('file_name', options.fileName)
    if (options.source) query.set('source', options.source)
    const suffix = query.toString() ? `?${query.toString()}` : ''
    const { fetchImpl } = this
    const response = await fetchImpl(`${this.base}/assets${suffix}`, {
      method: 'POST',
      headers: options.mimeType ? { 'content-type': options.mimeType } : undefined,
      body: data as BodyInit,
    })
    const text = await response.text()
    let payload: unknown = null
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = text
      }
    }
    if (!response.ok) {
      const body = (payload ?? {}) as ApiErrorBody
      throw new ApiError(
        response.status,
        body.error?.code ?? 'http_error',
        body.error?.message ?? `上传失败（HTTP ${response.status}）`,
        body.error?.details,
      )
    }
    return payload as { asset: AssetRecord }
  }
}
