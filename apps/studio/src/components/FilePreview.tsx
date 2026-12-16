import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { assetContentUrl } from '../lib/assets'
import { fileName, fileFormat, readAsset, MB, type PreviewTab } from '../lib/preview'
import { FileName, formatBytes } from './ArtifactPreview'
import { Icon } from './Icon'
import './preview.css'

const OfficePreview = lazy(() => import('./OfficePreview'))
const MarkdownPreview = lazy(() => import('./MarkdownPreview'))
const loading = <div className="preview-message" role="status">正在打开…</div>

class PreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed ? <div role="alert" className="preview-message">预览失败，请下载原件查看</div> : this.props.children
  }
}

export function FilePreview({ file, tools }: { file: PreviewTab; tools: HTMLElement | null }) {
  const { kind, suffix } = fileFormat(file)
  const [source, setSource] = useState(file.view.source ?? false)
  const [data, setData] = useState<Blob | string>()
  const [error, setError] = useState('')
  const name = fileName(file)
  const media = assetContentUrl(file)
  const failed = () => setError('文件无法打开或浏览器不支持此格式，请下载原件')
  useEffect(() => {
    if (kind !== 'text' && kind !== 'markdown' && kind !== 'pdf' && kind !== 'word' && kind !== 'slides') return
    const controller = new AbortController()
    let objectUrl: string | undefined
    async function load() {
      const text = kind === 'text' || kind === 'markdown'
      const blob = await readAsset(file, (text ? 5 : 64) * MB, controller.signal)
      if (text) {
        const bytes = await blob.arrayBuffer()
        const head = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength))
        const encoding = head[0] === 255 && head[1] === 254 ? 'utf-16le' : head[0] === 254 && head[1] === 255 ? 'utf-16be' : 'utf-8'
        let value: string
        try { value = new TextDecoder(encoding, { fatal: true }).decode(bytes) }
        catch { value = new TextDecoder('gb18030').decode(bytes) }
        if (controller.signal.aborted) return
        if (kind === 'markdown' && blob.size > MB && file.view.source === undefined) setSource(true)
        setData(value)
      } else if (kind === 'pdf') {
        // 不把可能是 HTML 的资产地址直接作为同源页面嵌入。
        if (!(await blob.slice(0, 1024).text()).includes('%PDF-')) throw new Error('不是有效的 PDF 文档')
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }))
        setData(objectUrl)
      } else if (!controller.signal.aborted) setData(blob)
    }
    void load().catch(err => { if (!controller.signal.aborted) setError(err.message || '读取失败') })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [file, kind])
  const playback = {
    onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => { file.view.time = e.currentTarget.currentTime },
    onLoadedMetadata: (e: React.SyntheticEvent<HTMLMediaElement>) => {
      if (file.view.time > 0) e.currentTarget.currentTime = file.view.time
    },
  }
  const restore = (element: HTMLElement | null) => {
    if (element?.parentElement) element.parentElement.scrollTop = file.view.scroll
  }
  function content() {
    if (error) return <div className="preview-message" role="alert">{error}</div>
    if (kind === 'unknown') return <div className="preview-message"><Icon name="files" size={38} />暂不支持此格式，请下载原件查看</div>
    if (kind === 'image') return <div className="preview-media"><img src={media} onError={failed} alt={name} /></div>
    if (kind === 'video') return <div className="preview-media"><video src={media} {...playback} onError={failed} controls preload="metadata" /></div>
    if (kind === 'audio') return <div className="preview-media"><Icon name="audio" size={52} /><strong>{name}</strong><audio src={media} {...playback} onError={failed} controls preload="metadata" /></div>
    if (data === undefined) return loading
    if (data instanceof Blob) return <OfficePreview data={data} suffix={suffix} />
    if (kind === 'pdf') return <object data={data} type="application/pdf" aria-label={name}><p>浏览器无法显示 PDF，请下载原件。</p></object>
    if (kind === 'markdown' && !source) return <MarkdownPreview text={data} restore={restore} />
    return <pre ref={restore} className="text-preview">{data}</pre>
  }
  return <section className="file-preview" role="tabpanel" aria-label={name}>
    {tools && createPortal(<>
      <Icon name={kind} size={18} />
      <FileName name={name} />
      {typeof file.sizeBytes === 'number' && <small>{formatBytes(file.sizeBytes)}</small>}
      {kind === 'markdown' && <button className="tool" title={source ? '查看排版' : '查看源码'} aria-label={source ? '查看排版' : '查看源码'}
        aria-pressed={source} onClick={() => { file.view.source = !source; setSource(!source) }}><Icon name={source ? 'eye' : 'script'} /></button>}
      <a className="tool preview-download" href={assetContentUrl(file, true)} download={name} aria-label="下载原件" title="下载原件 (Ctrl+S)"><Icon name="download" /></a>
    </>, tools)}
    <div className={'preview-content preview-' + kind} onScroll={e => { file.view.scroll = e.currentTarget.scrollTop }}>
      <PreviewBoundary><Suspense fallback={loading}>{content()}</Suspense></PreviewBoundary>
    </div>
  </section>
}
