/**
 * 宿主 HTTP API 客户端。
 *
 * 默认走同源 `/api`（开发时由 Vite 代理到 Rust 宿主）；也可传入完整 base。
 */

import type {
  ApiErrorBody,
  AssetRecord,
  ExtensionSnapshot,
  MarketInstallResult,
  MarketPlan,
  MarketListing,
  MarketUninstallResult,
  ModelCatalog,
  ModelProbeResult,
  NodeRunRecord,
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

export interface ClientOptions {
  baseUrl?: string
  fetchImpl?: typeof fetch
}

interface RequestOptions {
  body?: unknown
  method?: string
}

async function request<T>(base: string, path: string, options: RequestOptions, fetchImpl: typeof fetch): Promise<T> {
  const response = await fetchImpl(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/json' },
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

  health() {
    return this.req<{ ok: boolean; product: string; framework: string; phase: number; runtime: string }>('/health')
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

  /** 扩展市场：列出市场条目与安装状态。 */
  listMarket(): Promise<MarketListing> {
    return this.req<MarketListing>('/market')
  }

  /** 扩展市场：安装市场条目（复制到用户扩展目录并重载注册中心）。 */
  planMarketEntry(entryId: string): Promise<MarketPlan> {
    return this.req<MarketPlan>('/market/plan', { method: 'POST', body: { entry_id: entryId } })
  }

  installMarketEntry(entryId: string, confirmation?: MarketPlan['install']): Promise<MarketInstallResult> {
    return this.req<MarketInstallResult>('/market/install', { method: 'POST', body: { entry_id: entryId, confirmation } })
  }

  /** 扩展市场：卸载用户安装包（内置/开发包会被宿主拒绝）。 */
  uninstallMarketPackage(packageId: string): Promise<MarketUninstallResult> {
    return this.req<MarketUninstallResult>('/market/uninstall', { method: 'POST', body: { package_id: packageId } })
  }

  async listWorkflows(): Promise<Array<{ id: string; name: string; revision: number; updated_at?: string | null }>> {
    const data = await this.req<{ workflows: Array<{ id: string; name: string; revision: number; updated_at?: string | null }> }>('/workflows')
    return data.workflows
  }

  async getWorkflow(id: string): Promise<WorkflowDocument> {
    const data = await this.req<{ workflow: WorkflowDocument }>(`/workflows/${encodeURIComponent(id)}`)
    return data.workflow
  }

  async createWorkflow(name: string, description?: string): Promise<{ workflow: WorkflowDocument; revision: number }> {
    return this.req(`/workflows`, { method: 'POST', body: { name, description } })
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

  createRun(workflowId: string) {
    return this.req<{ run_id: string; workflow_id: string; events_url: string; status: string }>(
      `/workflows/${encodeURIComponent(workflowId)}/runs`,
      { method: 'POST', body: {} },
    )
  }

  /**
   * 程序化调用：创建工作流运行并同步等待结束（终态 / `waiting_interaction` / 超时）。
   *
   * 适合 CLI、脚本与外部系统集成；不依赖事件流轮询。返回节点状态与 `events_url`，
   * `waiting_interaction` 为 true 时运行仍挂起，可提交决策或取消。
   */
  invokeWorkflow(workflowId: string, options: { timeoutMs?: number } = {}): Promise<WorkflowInvocation> {
    return this.req<WorkflowInvocation>(`/workflows/${encodeURIComponent(workflowId)}/invoke`, {
      method: 'POST',
      body: { timeout_ms: options.timeoutMs },
    })
  }

  listRuns() {
    return this.req<{ runs: RunRecord[] }>('/runs')
  }

  getRun(runId: string) {
    return this.req<RunRecord>(`/runs/${encodeURIComponent(runId)}`)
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

  async resumeRun(runId: string): Promise<{ run_id: string; parent_run_id: string; workflow_id: string; trigger: string; status: string }> {
    return this.req(`/runs/${encodeURIComponent(runId)}/resume`, { method: 'POST', body: {} })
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
  assetUrl(assetId: string, options: { mimeType?: string; fileName?: string; download?: boolean } = {}): string {
    const query = new URLSearchParams()
    if (options.mimeType) query.set('mime', options.mimeType)
    if (options.fileName) query.set('file_name', options.fileName)
    if (options.download) query.set('download', '1')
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
    const response = await this.fetchImpl(`${this.base}/assets${suffix}`, {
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
