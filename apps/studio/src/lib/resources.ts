import type { BundleItem, ResourceEntry as Entry, WorkflowDocument } from '@kemo/client'

export const orders = { updated_at: '最近修改时间', name: '名称', created_at: '创建时间', folder: '类型' }
export type Order = keyof typeof orders
export type Preferences = { order: Order; descending: boolean; foldersFirst: boolean; expanded: string[]; rootOpen: boolean }
export const prefKey = 'kemo.studio.explorer.v1'
export function preferences(): Preferences {
  const defaults: Preferences = { order: 'updated_at', descending: true, foldersFirst: true, expanded: [], rootOpen: true }
  try {
    const saved = JSON.parse(localStorage.getItem(prefKey) ?? 'null')
    if (saved && Object.hasOwn(orders, saved.order) && Array.isArray(saved.expanded)) return { ...defaults, ...saved }
  } catch { /* 存储不可用时使用本次会话的默认值。 */ }
  return defaults
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function buildTree(entries: Entry[], prefs: Preferences) {
  const byId = new Map(entries.map(item => [item.id, item]))
  const children = new Map<string | null, Entry[]>()
  const trash: Entry[] = []
  for (const item of entries) {
    if (item.trash_root === item.id) trash.push(item)
    else {
      const rows = children.get(item.parent_id) ?? []
      rows.push(item)
      children.set(item.parent_id, rows)
    }
  }
  const { order, descending, foldersFirst } = prefs
  for (const group of children.values()) {
    group.sort((a, b) => {
      if (foldersFirst && order !== 'folder' && a.folder !== b.folder) return a.folder ? -1 : 1
      const cmp = order === 'folder' ? Number(b.folder) - Number(a.folder)
        : collator.compare(a[order], b[order])
      return (descending ? -cmp : cmp) || collator.compare(a.name, b.name) || a.id.localeCompare(b.id)
    })
  }
  trash.sort((a, b) => (b.deleted_at ?? '').localeCompare(a.deleted_at ?? ''))
  const ancestors = (entry: Entry) => {
    const path = []
    let current = entry.parent_id
    while (current) {
      const parent = byId.get(current)
      if (!parent) break
      path.unshift(parent)
      current = parent.parent_id
    }
    return path
  }
  const path = (entry: Entry) => [...ancestors(entry), entry].map(r => r.name).join('/')
  function subtree(ids: string[]) {
    const visited = new Set<string>()
    function visit(id: string) {
      if (visited.has(id)) return
      visited.add(id)
      for (const child of children.get(id) ?? []) visit(child.id)
    }
    ids.forEach(visit)
    return [...visited]
  }
  const folders = entries.filter(r => r.folder && !r.trash_root)
  return { byId, children, trash, path, ancestors, subtree, folders }
}

export function downloadJson(name: string, value: unknown) {
  const link = document.createElement('a')
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }))
  link.href = url
  link.download = name.replace(/[\\/:*?"<>|]/g, '_') + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function readBundle(files: File[]): Promise<BundleItem[]> {
  const items: BundleItem[] = []
  for (const file of files) {
    const value = JSON.parse(await file.text())
    if (value?.format === 'kemo.resources/v1' && Array.isArray(value.items)) {
      const offset = items.length
      for (const item of value.items) {
        if (item.parent != null && (!Number.isSafeInteger(item.parent) || item.parent < 0)) throw new Error('资源包父目录无效')
        items.push({ ...item, parent: item.parent == null ? null : item.parent + offset })
      }
    } else {
      const document: WorkflowDocument = value?.workflow ?? value
      if (!document?.id || !document.name || !Array.isArray(document.nodes) || !Array.isArray(document.edges)) {
        throw new Error(file.name + ' 不是工作流或 Kemo 资源包')
      }
      items.push({ kind: 'workflow', document, parent: null })
    }
  }
  return items
}
