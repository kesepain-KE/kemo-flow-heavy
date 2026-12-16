import { KemoClient, type RuntimeEvent } from '@kemo/client'

/** 从 node.artifact 事件解析资产引用。 */
export interface ArtifactInfo {
  assetId: string
  event: Pick<RuntimeEvent, 'run_id' | 'seq'>
  mimeType?: string
  fileName?: string
  displayName?: string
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
    event: { run_id: event.run_id, seq: event.seq },
    mimeType: typeof payload.mime_type === 'string' ? payload.mime_type : undefined,
    fileName: typeof payload.file_name === 'string' ? payload.file_name : undefined,
    displayName: payload.file_name === 'kemo-flow-report.md'
      ? '文本报告 (' + new Date(event.ts).toLocaleString('sv-SE', { hour12: false }).replaceAll(':', '-') + ').md' : undefined,
    sizeBytes: typeof payload.size_bytes === 'number' ? payload.size_bytes : undefined,
    portId: typeof payload.port_id === 'string' ? payload.port_id : undefined,
  }
}

const client = new KemoClient()

export function assetContentUrl(artifact: ArtifactInfo, download = false): string {
  return client.assetUrl(artifact.assetId, { event: artifact.event, download })
}
