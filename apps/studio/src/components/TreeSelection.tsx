import { useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { ContextMenu, type MenuItem } from './ContextMenu'

type Modifiers = Pick<MouseEvent, 'shiftKey' | 'ctrlKey' | 'metaKey'>

// 三棵树只按当前可见顺序选取；右击已选行保留整组选区，右击空白处清空。
export function useTreeSelection(visible: string[], busy = false) {
  const [selected, setSelected] = useState<string[]>([])
  const [popup, setPopup] = useState<{ x: number; y: number } | null>(null)
  const anchor = useRef<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const ids = new Set(selected)
  const chosen = visible.filter(id => ids.has(id))
  const replace = (next: string[]) => {
    anchor.current = next[0] ?? null
    setSelected(next)
  }
  const clear = () => replace([])
  const select = (e: Modifiers, id: string) => {
    const toggle = e.ctrlKey || e.metaKey
    const start = anchor.current === null ? -1 : visible.indexOf(anchor.current)
    if (e.shiftKey && start >= 0) {
      const end = visible.indexOf(id)
      const range = visible.slice(Math.min(start, end), Math.max(start, end) + 1)
      setSelected(toggle ? [...new Set([...chosen, ...range])] : range)
    } else if (toggle) {
      anchor.current = id
      setSelected(ids.has(id) ? chosen.filter(key => key !== id) : [...chosen, id])
    } else replace([id])
    return !toggle && !e.shiftKey
  }
  const show = (x: number, y: number, id?: string) => {
    if (busy) return
    if (!id) clear()
    else if (!ids.has(id)) replace([id])
    setPopup({ x, y })
  }
  const context = (e: MouseEvent, id?: string) => {
    if ((e.target as Element).closest('input, textarea, dialog, [role=menu]')) return
    e.preventDefault()
    e.stopPropagation()
    show(e.clientX, e.clientY, id)
  }
  function keys(e: KeyboardEvent, open?: (ids: string[]) => void) {
    if (e.nativeEvent.isComposing || e.altKey || popup || (e.target as Element).closest('input,textarea,dialog,[role=menu]')) return false
    const row = (e.target as Element).closest<HTMLElement>('[data-tree-id]')
    if (!row && e.target !== list.current) return false
    const id = row?.dataset.treeId
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') replace(visible)
    else if (e.key === 'Escape') clear()
    else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      const rect = (row ?? list.current)?.getBoundingClientRect()
      if (rect) show(rect.left + 40, row ? rect.bottom : rect.top, id ?? chosen[0])
    } else if (row && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const right = e.key === 'ArrowRight'
      const expanded = row.getAttribute('aria-expanded')
      if (expanded === String(!right)) row.click()
      else {
        const rows = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-tree-id]') ?? [])
        const target = right ? rows.find(el => el.dataset.treeParent === id)
          : rows.find(el => el.dataset.treeId === row.dataset.treeParent)
        if (target?.dataset.treeId) {
          replace([target.dataset.treeId])
          target.focus()
        }
      }
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Home' || e.key === 'End') {
      const i = visible.indexOf(id ?? chosen[0])
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? visible.length - 1 :
        Math.max(0, Math.min(visible.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))
      const target = list.current?.querySelectorAll<HTMLElement>('[data-tree-id]')[next]
      if (target && visible[next]) {
        if (!e.ctrlKey && !e.metaKey) select(e, visible[next])
        target.focus()
      }
    } else if (e.key === 'Enter' && chosen.length && open && (!id || ids.has(id))) open(chosen)
    else return false
    e.preventDefault()
    e.stopPropagation()
    return true
  }
  const menu = (label: string, items: (ids: string[]) => MenuItem[]) => popup && createPortal(
    <ContextMenu className="tree-menu" {...popup} label={label} items={items(chosen)}
      caption={chosen.length > 1 ? '已选择 ' + chosen.length + ' 个项目' : undefined}
      onClose={() => { setPopup(null); list.current?.focus({ preventScroll: true }) }} />, document.body)
  const listProps = {
    ref: list, tabIndex: -1,
    onClick: (e: MouseEvent) => { if (!(e.target as Element).closest('button, a, input, [data-tree-id], .doc-row')) clear() },
  }
  const rowProps = (id: string, action: () => void) => ({
    'data-tree-id': id, 'aria-pressed': ids.has(id),
    onClick: (e: MouseEvent) => { if (select(e, id)) action() },
    onContextMenu: (e: MouseEvent) => context(e, id),
  })
  return { chosen, replace, clear, keys, menu, context, list, listProps, rowProps, menuOpen: !!popup }
}

export async function copyTreeText(values: string[]) {
  const text = values.join('\n')
  try { await navigator.clipboard.writeText(text) }
  catch { window.prompt('浏览器无法直接复制，请手动复制', text) }
}
