import { assetContentUrl, type ArtifactInfo } from './assets'

export interface PreviewTab extends ArtifactInfo {
  view: { scroll: number; time: number; source?: boolean }
}

export const fileKey = (file: ArtifactInfo) => file.event.run_id + ':' + file.event.seq
export const fileName = (file: ArtifactInfo) => file.displayName || file.fileName || file.assetId

const formats = {
  markdown: ['md', 'markdown', 'mdown'],
  text: ['txt', 'log', 'csv', 'json', 'xml', 'yaml', 'yml', 'toml', 'tsv', 'ini', 'html', 'css', 'js', 'ts', 'py', 'rs', 'sql'],
  pdf: ['pdf'],
  word: ['doc', 'docx'],
  slides: ['ppt', 'pptx'],
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'bmp', 'ico'],
  audio: ['mp3', 'wav', 'ogg', 'opus', 'flac', 'm4a', 'aac'],
  video: ['mp4', 'webm', 'mov', 'm4v', 'ogv'],
}
const mimeExt: Record<string, string> = {
  'application/pdf': 'pdf', 'text/markdown': 'md', 'application/json': 'json',
  'application/msword': 'doc', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}
export function fileFormat(file: ArtifactInfo) {
  const mime = file.mimeType?.toLowerCase().split(';')[0].trim() ?? ''
  const ext = file.fileName?.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase()
  for (const suffix of [ext, mimeExt[mime]]) {
    if (!suffix) continue
    for (const kind of Object.keys(formats) as (keyof typeof formats)[]) {
      if (formats[kind].includes(suffix)) return { kind, suffix }
    }
  }
  for (const kind of ['image', 'audio', 'video', 'text'] as const) {
    if (mime.startsWith(kind + '/')) return { kind, suffix: mime.split('/')[1] }
  }
  return { kind: 'unknown' as const, suffix: ext ?? '' }
}

export const MB = 1024 * 1024

// 事件元数据可能没有大小；读取时也执行上限，避免大文件占满工作台内存。
export async function readAsset(file: ArtifactInfo, limit: number, signal: AbortSignal) {
  const tooLarge = () => new Error('文件过大，请直接下载原件')
  if ((file.sizeBytes ?? 0) > limit) throw tooLarge()
  const response = await fetch(assetContentUrl(file), { signal })
  if (!response.ok || !response.body) throw new Error('文件读取失败（' + response.status + '）')
  const reader = response.body.getReader()
  const parts: BlobPart[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > limit) throw tooLarge()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw tooLarge()
      parts.push(value)
    }
    return new Blob(parts)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function downloadFiles(files: ArtifactInfo[], signal: AbortSignal) {
  const link = document.createElement('a')
  if (files.length === 1) {
    link.href = assetContentUrl(files[0], true)
    link.download = fileName(files[0])
    link.click()
    return
  }
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  let remaining = 100 * MB
  for (const [i, file] of files.entries()) {
    const data = await readAsset(file, remaining, signal)
    remaining -= data.size
    zip.file((i + 1) + '-' + fileName(file).replace(/[\\/:*?"<>|]/g, '_'), data)
  }
  const blob = await zip.generateAsync({ type: 'blob' })
  if (signal.aborted) return
  const url = URL.createObjectURL(blob)
  link.href = url
  link.download = '工作流资产.zip'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
