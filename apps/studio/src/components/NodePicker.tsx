import { useEffect, useState } from 'react'
import type { ModuleInfo, PackageInfo } from '@kemo/client'
import { Icon, ModuleIcon } from './Icon'
import { useFloatingPanel } from './ContextMenu'
import { useModuleGroups } from './Palette'

export function NodePicker({ x, y, modules, packages, onAdd, onClose, onModules }: {
  x: number
  y: number
  modules: ModuleInfo[]
  packages: PackageInfo[]
  onAdd: (ref: string) => void
  onClose: () => void
  onModules: () => void
}) {
  const root = useFloatingPanel(x, y, onClose)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const groups = useModuleGroups(packages, modules, query)
  const results = groups.flatMap(group => group.modules)
  const active = results[index] ?? results[0]
  useEffect(() => {
    root.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [active, root])
  const choose = (module: ModuleInfo) => {
    onClose()
    onAdd(module.ref)
  }
  return (
    <div className="context-menu node-picker" ref={root} role="dialog" aria-label="添加节点"
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        event.stopPropagation()
        if (event.key === 'Escape') onClose()
        else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'm') {
          onClose()
          onModules()
        }
        else if (event.key === 'Enter' && event.target instanceof HTMLInputElement && active) choose(active)
        else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && results.length) {
          setIndex((results.indexOf(active) + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
        } else return
        event.preventDefault()
      }}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) onClose() }}>
      <div className="picker-head"><Icon name="search" size={17} />
        <input role="combobox" aria-label="搜索并添加节点" placeholder="搜索并添加节点…" value={query}
          aria-expanded="true" aria-controls="picker-results" aria-autocomplete="list"
          aria-activedescendant={active ? 'pick-' + active.ref : undefined}
          onChange={event => { setQuery(event.target.value); setIndex(0) }} />
        <kbd>Esc</kbd>
      </div>
      <div className="picker-list" role="listbox" aria-label="可用节点" id="picker-results">
        {!results.length && <div className="empty-hint">{query ? '没有匹配的节点' : '暂无已注册模块'}</div>}
        {groups.map(({ id, name, modules: items }) => (
          <div key={id} role="group" aria-label={name}>
            <div className="picker-package">{name}</div>
            {items.map(module => (
              <button key={module.ref} role="option" id={'pick-' + module.ref} tabIndex={-1}
                title={module.ref + ' · ' + (module.display.description ?? '')} aria-selected={module === active}
                onMouseMove={() => { if (active !== module) setIndex(results.indexOf(module)) }}
                onMouseDown={event => event.preventDefault()} onClick={() => choose(module)}>
                <span className={'module-glyph tone-' + module.module_type}><ModuleIcon type={module.module_type} moduleRef={module.ref} /></span>
                <span>{module.display.name}</span>
                <small>{module.ref.split('/').pop()}</small>
              </button>
            ))}
          </div>
        ))}
      </div>
      <button className="picker-footer" onClick={() => { onClose(); onModules() }}>
        <Icon name="modules" />打开模块库<kbd>Ctrl Shift M</kbd>
      </button>
    </div>
  )
}
