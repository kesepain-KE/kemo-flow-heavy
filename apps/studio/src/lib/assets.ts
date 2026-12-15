import type { RuntimeEvent } from '@kemo/client'

/** 从 node.artifact 事件解析资产引用。 */
export interface ArtifactInfo {
  assetId: string
  mimeType?: string
  fileName?: string
  sizeBytes?: number
  portId?: string
}

export function artifactFromEvent(event: RuntimeEvent): ArtifactInfo | null {
  if (event.type !== 'node.artifact') {
    return null
  }
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const assetId =
    typeof payload.asset_id === 'string'
      ? payload.asset_id
      : typeof payload.artifact_id === 'string'
        ? payload.artifact_id
        : null
  if (!assetId) {
    return null
  }
  return {
    assetId,
    mimeType: typeof payload.mime_type === 'string' ? payload.mime_type : undefined,
    fileName: typeof payload.file_name === 'string' ? payload.file_name : undefined,
    sizeBytes: typeof payload.size_bytes === 'number' ? payload.size_bytes : undefined,
    portId: typeof payload.port_id === 'string' ? payload.port_id : undefined,
  }
}

/** 资产内容 URL（同源 /api，宿主静态托管与 Vite 代理都适用）。 */
export function assetContentUrl(artifact: ArtifactInfo, download = false): string {
  const query = new URLSearchParams()
  if (artifact.mimeType) query.set('mime', artifact.mimeType)
  if (artifact.fileName) query.set('file_name', artifact.fileName)
  if (download) query.set('download', '1')
  const suffix = query.toString() ? `?${query.toString()}` : ''
  return `/api/assets/${encodeURIComponent(artifact.assetId)}/content${suffix}`
}
