import { fileName } from '../lib/preview'
import { useMemo } from 'react'
import { assetContentUrl, type ArtifactInfo } from '../lib/assets'

export function FileName({ name }: { name: string }) {
  const chars = Array.from(name)
  return <span className="artifact-name" title={name}>
    <span>{chars.slice(0, -10).join('')}</span><span>{chars.slice(-10).join('')}</span>
  </span>
}

interface ArtifactPreviewProps {
  artifact: ArtifactInfo
  onPreview: (files: ArtifactInfo[]) => void
}

/**
 * 运行产物卡片：图片/音频/视频内联预览，其余类型提供下载。
 * 所有内容都来自不可变资产库（`/api/assets/{id}/content`）。
 */
export function ArtifactPreview({ artifact, onPreview }: ArtifactPreviewProps) {
  const url = useMemo(() => assetContentUrl(artifact), [artifact])
  const downloadUrl = useMemo(() => assetContentUrl(artifact, true), [artifact])
  const mime = artifact.mimeType ?? ''
  const name = fileName(artifact)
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
        <button className="artifact-open" title="在标签页中打开" onClick={() => onPreview([artifact])}><FileName name={name} /></button>
        <span className="artifact-meta" title={mime}>
          {name.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase() ?? mime.split('/')[0]} {size && '· ' + size}
        </span>
        <a className="artifact-download" href={downloadUrl} download>
          下载
        </a>
      </div>
      {body}
    </div>
  )
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
