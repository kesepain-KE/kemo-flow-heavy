import Markdown from 'react-markdown'
import gfm from 'remark-gfm'

// 不解析原始 HTML，不自动加载文档里的外部图片或相对路径。
export default function MarkdownPreview({ text, restore }: { text: string; restore: (el: HTMLElement | null) => void }) {
  return <article ref={restore} className="markdown-preview">
    <Markdown remarkPlugins={[gfm]} skipHtml components={{
      img: ({ alt }) => <span className="md-alt">[图片：{alt || '未加载'}]</span>,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
    }}>{text}</Markdown>
  </article>
}
