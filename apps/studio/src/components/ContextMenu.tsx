import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import { Icon } from './Icon'

export type MenuItem = {
  label: string
  key?: string
  icon?: ComponentProps<typeof Icon>['name']
  disabled?: boolean
  danger?: boolean
  run?: () => void
  children?: MenuItem[]
} | null

interface MenuProps {
  label: string
  caption?: string
  items: MenuItem[]
  x: number
  y: number
  className?: string
  onClose: () => void
}

export function useFloatingPanel(x: number, y: number, onClose: () => void) {
  const root = useRef<HTMLDivElement>(null)
  const ref = useRef(onClose)
  ref.current = onClose
  useLayoutEffect(() => {
    const el = root.current!
    el.style.left = Math.max(6, Math.min(x, innerWidth - el.offsetWidth - 6)) + 'px'
    el.style.top = Math.max(6, Math.min(y, innerHeight - el.offsetHeight - 6)) + 'px'
    const target = el.querySelector('input') ?? el
    target.focus({ preventScroll: true })
  }, [x, y])
  useEffect(() => {
    const dismiss = (event: Event) => {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) ref.current()
    }
    document.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', dismiss)
    }
  }, [])
  return root
}

export function ContextMenu({ label, caption, items, x, y, className = '', onClose }: MenuProps) {
  const root = useFloatingPanel(x, y, onClose)
  const [sub, setSub] = useState<{ index: number; x: number; y: number } | null>(null)
  function submenu(index: number, button: HTMLElement, focus = false) {
    const rect = button.getBoundingClientRect()
    const left = rect.right + 208 < innerWidth ? rect.right : rect.left - 198
    setSub({ index, x: Math.max(6, Math.min(left, innerWidth - 206)), y: rect.top - 4 })
    if (focus) requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('.sub-menu button:enabled')?.focus())
  }
  const render = (list: MenuItem[], nested = false) => list.map((item, i) => item ? (
    <button type="button" key={i} role="menuitem" disabled={item.disabled} className={item.danger ? 'delete-node' : ''}
      aria-haspopup={item.children ? 'menu' : undefined} aria-expanded={item.children ? sub?.index === i : undefined}
      onMouseEnter={e => {
        if (!nested) {
          if (item.children) submenu(i, e.currentTarget)
          else setSub(null)
        }
      }}
      onClick={e => {
        if (item.children) return submenu(i, e.currentTarget, true)
        onClose()
        item.run?.()
      }}>
      {item.icon && <Icon name={item.icon} />}{item.label}
      {item.key && <kbd>{item.key}</kbd>}{item.children && <Icon name="right" size={14} />}
    </button>
  ) : <hr key={i} />)
  const children = sub && items[sub.index]?.children
  return (
    <div className={'context-menu ' + className} ref={root} role="menu" tabIndex={-1} aria-label={label}
      onContextMenu={e => e.preventDefault()}
      onKeyDown={e => {
        e.stopPropagation()
        const el = e.target as HTMLElement
        const nested = el.closest('.sub-menu')
        const buttons = Array.from((nested ?? root.current!).querySelectorAll<HTMLButtonElement>(':scope > button:enabled'))
        const index = buttons.findIndex(b => b === el)
        if (e.key === 'Escape' || e.key === 'Tab' || e.key === 'ArrowLeft') {
          e.preventDefault()
          if (sub) {
            root.current?.querySelector<HTMLButtonElement>('[aria-haspopup][aria-expanded=true]')?.focus()
            setSub(null)
          } else onClose()
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          if (!nested) setSub(null)
          buttons[index < 0 ? (e.key === 'ArrowDown' ? 0 : buttons.length - 1)
            : (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
        } else if (e.key === 'ArrowRight' && el.hasAttribute('aria-haspopup')) {
          e.preventDefault()
          el.click()
        }
      }}>
      {caption && <div className="selection-count">{caption}</div>}
      {render(items)}
      {sub && children && <div className="context-menu sub-menu" role="menu" aria-label={items[sub.index]?.label}
        style={{ left: sub.x, top: Math.max(6, Math.min(sub.y, innerHeight - children.length * 33 - 18)) }}>
        {render(children, true)}
      </div>}
    </div>
  )
}
