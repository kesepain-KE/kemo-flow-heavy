import { useEffect, useRef, useState } from 'react'
import { createViewer } from '@file-viewer/core/browser'
import { wordRenderer } from '@file-viewer/renderer-word'
import { presentationRenderer } from '@file-viewer/renderer-presentation'
import workerUrl from '@file-viewer/pptx/worker/pptx.worker.js?url'

export default function OfficePreview({ data, suffix }: { data: Blob; suffix: string }) {
  const root = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const target = document.createElement('div')
    target.style.height = '100%'
    root.current!.append(target)
    const viewer = createViewer(target, { options: {
      locale: 'zh-CN', theme: 'light', styleIsolation: 'shadow', fit: 'width',
      rendererMode: 'replace', renderers: [wordRenderer, presentationRenderer],
      toolbar: { download: false, exportHtml: false, print: false, theme: false, zoom: true, search: true },
      docx: { worker: false, externalLinkPolicy: 'block', externalResourcePolicy: 'block', renderAltChunks: false },
      presentation: { workerUrl, pptWorker: false, pptxMedia: false },
    } })
    void viewer.load({ file: data, filename: 'preview.' + suffix }, { signal: controller.signal })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => {
      controller.abort()
      target.remove()
      void viewer.destroy()
    }
  }, [data, suffix])
  return <>
    <div className="office-preview" hidden={failed} ref={root} />
    {failed && <div className="preview-message" role="alert">无法解析文档，请下载原件查看</div>}
  </>
}
