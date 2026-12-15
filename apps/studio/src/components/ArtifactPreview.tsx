import { useMemo } from 'react'
import { assetContentUrl, type ArtifactInfo } from '../lib/assets'

interface ArtifactPreviewProps {
  artifact: ArtifactInfo
}

/**
 * 运行产物卡片：图片/音频/视频内联预览，其余类型提供下载。
 * 所有内容都来自不可变资产库（`/api/assets/{id}/content`）。
 */
export function ArtifactPreview({ artifact }: ArtifactPreviewProps) {
  const url = useMemo(() => assetContentUrl(artifact), [artifact])
  const downloadUrl = useMemo(() => assetContentUrl(artifact, true), [artifact])
  const mime = artifact.mimeType ?? ''
  const name = artifact.fileName ?? artifact.assetId
  const size = typeof artifact.sizeBytes === 'number' ? formatBytes(artifact.sizeBytes) : null

  let body
  if (mime.startsWith('image/')) {
    body = <img className="artifact-media" src={url} alt={name} />
  } else if (mime.startsWith('audio/')) {
    body = <audio className="artifact-audio" src={url} controls preload="metadata" />
  } else if (mime.startsWith('video/')) {
    body = <video className="artifact-video" src={url} controls preload="metadata" />
  } else {
    body = null
  }

  return (
    <div className="artifact-preview" data-asset-id={artifact.assetId}>
      <div className="artifact-head">
        <span className="artifact-name" title={name}>
          {artifact.portId ? `${artifact.portId} · ` : ''}
          {name}
        </span>
        <span className="artifact-meta">
          {mime || 'unknown'} {size ? `· ${size}` : ''}
        </span>
        <a className="artifact-download" href={downloadUrl} download>
          下载
        </a>
      </div>
      {body}
    </div>
  )
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
