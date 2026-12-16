import { useMemo, useState } from 'react'
import type { ExtensionSnapshot } from '@kemo/client'

const key = 'kemo.studio.library.v1'
export type Category = { id: string; name: string; refs: string[] }
type Layout = { categories: Category[]; moved: string[]; removed: string[] }
export type Membership = { group: string; ref: string }

function readLayout(): Layout {
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === 'string')
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null') as Layout | null
    if (data && strings(data.moved) && strings(data.removed) && Array.isArray(data.categories) &&
        data.categories.every(c => typeof c?.id === 'string' && c.id.startsWith('custom:') &&
          typeof c.name === 'string' && strings(c.refs))) return data
  } catch { /* 存储不可用或格式错误，使用原始分组 */ }
  return { categories: [], moved: [], removed: [] }
}

// 只有自定义分类存成员关系。移走的默认项在失去最后一个分类时自动归位。
export function arrange(layout: Layout, rows: Membership[], target: string | null, move: boolean): Layout {
  const refs = [...new Set(rows.map(row => row.ref))]
  const categories = layout.categories.map(c => {
    if (c.id === target) return { ...c, refs: [...new Set([...c.refs, ...refs])] }
    if (!move) return c
    return { ...c, refs: c.refs.filter(ref => !rows.some(row => row.ref === ref && row.group === c.id)) }
  })
  const moved = new Set(layout.moved)
  for (const { group, ref } of rows) {
    if (target === 'default') moved.delete(ref)
    else if (move && !group.startsWith('custom:')) moved.add(ref)
  }
  return { ...layout, categories, moved: [...moved] }
}

export function useLibrary(snapshot: ExtensionSnapshot | null) {
  const [layout, setLayout] = useState(readLayout)
  const [temporary, setTemporary] = useState(false)
  function save(next: Layout) {
    const assigned = new Set(next.categories.flatMap(c => c.refs))
    const value = { ...next, moved: next.moved.filter(ref => assigned.has(ref)) }
    setLayout(value)
    try {
      localStorage.setItem(key, JSON.stringify(value))
      setTemporary(false)
    } catch { setTemporary(true) }
  }
  const entries = useMemo(() => {
    const sources = new Map(snapshot?.packages.map(pkg => [pkg.id, pkg.source]))
    const all = (snapshot?.modules ?? []).filter(module => !module.display.tags?.includes('runtime-only'))
    const removable = new Set(all.filter(m => ['user', 'dev'].includes(sources.get(m.package) ?? '')).map(m => m.ref))
    const hidden = new Set(layout.removed.filter(ref => removable.has(ref)))
    return { removable, removed: all.filter(m => hidden.has(m.ref)), catalog: all.filter(m => !hidden.has(m.ref)) }
  }, [snapshot, layout.removed])
  return { ...entries, layout, save, temporary }
}
