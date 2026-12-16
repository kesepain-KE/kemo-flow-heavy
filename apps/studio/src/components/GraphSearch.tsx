import { useState } from 'react'
import type { Editor } from '../lib/editors'
import { Icon } from './Icon'

export type Match = { node: string } | { edge: string }

export function GraphSearch({ nodes, edges, locate }: Pick<Editor, 'nodes' | 'edges'> & {
  locate: (match: Match) => void
}) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const find = (text: string) => {
    const term = text.trim().toLowerCase()
    const results: Match[] = []
    if (!term) return results
    const matches = (...parts: unknown[]) => parts.join(' ').toLowerCase().includes(term)
    const names = new Map(nodes.map(node => [node.id, node.data.label]))
    for (const { id, data } of nodes) {
      if (matches(id, data.label, data.module.ref, data.module.display.name, data.module.module_type)) results.push({ node: id })
    }
    for (const edge of edges) {
      if (matches(edge.id, edge.source, edge.sourceHandle, edge.target, edge.targetHandle, edge.data?.port, edge.data?.label,
        edge.data?.kind, names.get(edge.source), '→', names.get(edge.target))) results.push({ edge: edge.id })
    }
    return results
  }
  const results = find(query)
  const index = cursor < results.length ? cursor : 0
  const step = (delta: number) => {
    if (!results.length) return
    const next = (index + delta + results.length) % results.length
    setCursor(next)
    locate(results[next])
  }
  return <div className="quick-open" role="search">
    <Icon name="search" size={15} />
    <input id="graph-search" aria-label="查找节点或连线" placeholder="查找节点或连线" value={query}
      onChange={e => {
        const value = e.target.value
        setQuery(value)
        setCursor(0)
        const first = find(value)[0]
        if (first) locate(first)
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur() }
        else if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          step(e.shiftKey || e.key === 'ArrowUp' ? -1 : 1)
        }
      }} />
    {query ? <>
      <small role="status">{results.length ? index + 1 : 0}/{results.length}</small>
      <button className="tool" aria-label="上一项" title="上一项 (Shift+Enter)" disabled={!results.length} onClick={() => step(-1)}><Icon name="up" /></button>
      <button className="tool" aria-label="下一项" title="下一项 (Enter)" disabled={!results.length} onClick={() => step(1)}><Icon name="down" /></button>
      <button className="tool" aria-label="清空查找" onClick={() => setQuery('')}><Icon name="close" size={14} /></button>
    </> : <kbd>Ctrl F</kbd>}
  </div>
}
