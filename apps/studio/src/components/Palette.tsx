import { useMemo, useState } from 'react'
import type { ModuleInfo, PackageInfo } from '@kemo/client'
import { copyTreeText, useTreeSelection } from './TreeSelection'
import type { MenuItem } from './ContextMenu'
import { arrange, type Membership, type useLibrary } from '../lib/library'
import { Icon, ModuleIcon } from './Icon'

interface PaletteProps {
  packages: PackageInfo[]
  library: ReturnType<typeof useLibrary>
  onUninstall: (pkg: PackageInfo) => void
  loading: boolean
  onAdd: (refs: string[]) => void
  onReload: () => void
  onImport: () => void
}

export function useModuleGroups(packages: PackageInfo[], modules: ModuleInfo[], query: string) {
  return useMemo(() => {
    const needle = query.trim().toLowerCase()
    const byPackage = new Map<string, { id: string; name: string; modules: ModuleInfo[] }>()
    byPackage.set('flow-control', { id: 'flow-control', name: '触发与控制', modules: [] })
    for (const pkg of packages) {
      byPackage.set(pkg.id, { id: pkg.id, name: pkg.display.name, modules: [] })
    }
    const scores = new Map<ModuleInfo, number>()
    for (const module of modules) {
      const id = module.display.tags?.includes('flow-control') ? 'flow-control' : module.package
      const group = byPackage.get(id) ?? { id, name: id, modules: [] }
      if (needle) {
        // 名称和短 ID 优先于包名、说明命中，保证回车添加最直接的匹配。
        const name = module.display.name.toLowerCase()
        const id = module.ref.split('/').pop()?.toLowerCase()
        const terms = [module.display.description, module.ref, module.module_type, group.name]
        if (name === needle || id === needle) scores.set(module, 0)
        else if (name.includes(needle) || id?.includes(needle)) scores.set(module, 1)
        else if (terms.join(' ').toLowerCase().includes(needle)) scores.set(module, 2)
        else continue
      }
      group.modules.push(module)
      byPackage.set(id, group)
    }
    const groups = [...byPackage.values()].filter(group => group.modules.length)
    if (needle) {
      const byScore = (a: ModuleInfo, b: ModuleInfo) => scores.get(a)! - scores.get(b)!
      for (const group of groups) group.modules.sort(byScore)
      groups.sort((a, b) => byScore(a.modules[0], b.modules[0]))
    }
    return groups
  }, [modules, packages, query])
}

export function Palette({ packages, library, loading, onAdd, onReload, onImport, onUninstall }: PaletteProps) {
  const { catalog: modules, layout, save, removed, removable } = library
  const { categories } = layout
  const [folded, setFolded] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<{ id?: string; name: string; rows?: Membership[]; move?: boolean }>()
  const defaults = useModuleGroups(packages, modules, query)
  const needle = query.trim().toLowerCase()
  const searching = !!needle
  const byRef = new Map(modules.map(m => [m.ref, m]))
  const matches = new Set(defaults.flatMap(group => group.modules.map(m => m.ref)))
  const custom = categories.map(({ id, name, refs }) => ({
    id, name, modules: refs.flatMap(ref => {
      const item = byRef.get(ref)
      return item && (matches.has(ref) || name.toLowerCase().includes(needle)) ? [item] : []
    }),
  })).filter(group => !searching || group.modules.length)
  const moved = new Set(layout.moved)
  const groups = [...custom, ...defaults.map(group => ({
    ...group, modules: group.modules.filter(m => !moved.has(m.ref)),
  })).filter(group => group.modules.length)]
  const rowId = (group: string, ref: string) => group + '|' + ref
  const rows = new Map<string, Membership>()
  const visible = groups.flatMap(group => {
    const ids = [group.id]
    if (searching || !folded.includes(group.id)) for (const { ref } of group.modules) {
      const id = rowId(group.id, ref)
      rows.set(id, { group: group.id, ref })
      ids.push(id)
    }
    return ids
  })
  const selection = useTreeSelection(visible)
  const refs = (ids: string[]) => [...new Set(ids.flatMap(id => rows.get(id)?.ref ?? []))]
  const fold = (ids: string[], collapse: boolean) => {
    if (searching) setQuery('')
    setFolded(list => collapse ? [...new Set([...list, ...ids])] : list.filter(id => !ids.includes(id)))
  }
  const open = (ids: string[]) => {
    const items = refs(ids)
    if (items.length) onAdd(items)
    else fold(ids, !folded.includes(ids[0]))
  }
  function reveal(id: string) {
    selection.clear()
    fold([id], false)
    requestAnimationFrame(() => {
      const list = selection.list.current
      const target = Array.from(list?.querySelectorAll<HTMLElement>('.pkg-title') ?? []).find(el => el.dataset.treeId === id)
      target?.scrollIntoView({ block: 'nearest' })
    })
  }
  function finishEdit() {
    if (!editing || !editing.name.trim() || duplicate) return
    const name = editing.name.trim()
    const id = editing.id ?? 'custom:' + Date.now().toString(36)
    const next = editing.id ? categories.map(c => c.id === id ? { ...c, name } : c) : [{ id, name, refs: [] }, ...categories]
    save(arrange({ ...layout, categories: next }, editing.rows ?? [], id, !!editing.move))
    setEditing(undefined)
    reveal(id)
  }
  const duplicate = editing && [...categories, ...packages.map(p => ({ id: p.id, name: p.display.name })),
    { id: 'flow-control', name: '触发与控制' }, { id: 'default', name: '默认分组' }].some(c => c.id !== editing.id && c.name.toLowerCase() === editing.name.trim().toLowerCase())

  function menu(ids: string[]): MenuItem[] {
    const items = refs(ids)
    const picked = ids.flatMap(id => rows.get(id) ?? [])
    const folders = groups.filter(group => !ids.length || ids.includes(group.id)).map(group => group.id)
    const category = ids.length === 1 && categories.find(c => c.id === ids[0])
    const actions: MenuItem[] = []
    const destinations = (move: boolean): MenuItem[] => [
      ...categories.map(c => ({ label: c.name, icon: 'tag' as const,
        disabled: picked.every(row => move ? row.group === c.id : c.refs.includes(row.ref)),
        run: () => { save(arrange(layout, picked, c.id, move)); reveal(c.id) } })),
      ...(picked.some(row => row.group.startsWith('custom:')) ? [{ label: '默认分组', icon: 'folder' as const,
        disabled: !move && items.every(ref => !moved.has(ref)),
        run: () => {
          save(arrange(layout, picked, 'default', move))
          selection.clear()
          fold(defaults.filter(g => g.modules.some(m => items.includes(m.ref))).map(g => g.id), false)
        } }] : []),
      { label: '新建分类…', icon: 'folderPlus', run: () => setEditing({ name: '', rows: picked, move }) },
    ]
    if (items.length) {
      actions.push(
        { label: items.length > 1 ? '添加 ' + items.length + ' 个模块到画布' : '添加到画布', icon: 'plus', key: 'Enter', run: () => onAdd(items) },
        { label: '复制模块 ID', icon: 'copy', run: () => void copyTreeText(items) }, null,
        { label: '移动到', icon: 'move', children: destinations(true) },
        { label: '复制到', icon: 'copy', children: destinations(false) })
      if (picked.every(row => row.group.startsWith('custom:'))) actions.push({
        label: '从此分类移除', icon: 'minus', run: () => { save(arrange(layout, picked, null, true)); selection.clear() },
      })
      if (items.every(ref => removable.has(ref))) {
        actions.push({ label: '从模块库移除…', icon: 'trash', danger: true, run: () => {
          if (!window.confirm('从本机模块库移除「' + items.map(ref => byRef.get(ref)?.display.name).join('、') +
            '」？不会卸载组件包或修改已有工作流，可在模块库右键恢复。')) return
          save({ ...layout, removed: [...layout.removed, ...items] })
          selection.clear()
        } })
        const pkg = packages.find(p => p.source === 'user' && items.every(ref => byRef.get(ref)?.package === p.id))
        if (pkg) actions.push({ label: '卸载整个组件包…', icon: 'uninstall', danger: true, disabled: loading, run: () => onUninstall(pkg) })
      }
      actions.push(null)
    }
    if (category) actions.push(
      { label: '重命名分类…', icon: 'edit', run: () => setEditing({ id: category.id, name: category.name }) },
      { label: '删除分类…', icon: 'trash', danger: true, run: () => {
        if (!window.confirm('删除分类「' + category.name + '」？不会删除模块，失去最后一个分类的模块将回到默认分组。')) return
        save({ ...layout, categories: categories.filter(c => c.id !== category.id) })
        selection.clear()
      } }, null)
    if (folders.length) actions.push(
      { label: ids.length ? '展开分组' : '展开全部', icon: 'expand', run: () => fold(folders, false) },
      { label: ids.length ? '折叠分组' : '折叠全部', icon: 'collapse', run: () => fold(folders, true) }, null)
    if (!items.length) actions.push({ label: '新建分类…', icon: 'folderPlus', run: () => setEditing({ name: '' }) })
    if (removed.length) actions.push({ label: '恢复已移除模块', icon: 'undo', children: removed.map(m => ({
      label: m.display.name + ' · ' + m.package, run: () => save({ ...layout, removed: layout.removed.filter(ref => ref !== m.ref) }),
    })) })
    return [...actions,
      { label: '导入注册包…', icon: 'import', disabled: loading, run: onImport },
      { label: '刷新', icon: 'refresh', disabled: loading, run: onReload }]
  }
  return (
    <aside className="palette" aria-label="模块库" onContextMenu={e => selection.context(e)}
      onKeyDown={e => {
        if (selection.keys(e, open) || e.target instanceof HTMLInputElement) return
        if (e.key === 'Delete' || e.key === 'Backspace') e.stopPropagation()
      }}>
      <div className="panel-head">
        <span className="panel-title">模块库 <span className="count">{new Set(groups.flatMap(group => group.modules.map(m => m.ref))).size}</span></span>
        <button className="tool" aria-label="新建分类" title="新建分类" onClick={() => setEditing({ name: '' })}>
          <Icon name="folderPlus" />
        </button>
        <button className="tool" aria-label="导入注册包" title="导入本地组件包 / 管理已安装的包" onClick={onImport} disabled={loading}>
          <Icon name="import" size={17} />
        </button>
        <button className="tool" aria-label="重新读取注册包" title="重新读取注册包" onClick={onReload} disabled={loading}>
          <Icon name="refresh" />
        </button>
      </div>

      <div className="palette-search">
        <Icon name="search" />
        <input id="module-search"
          value={query}
          onKeyDown={event => { if (event.key === 'Escape') setQuery('') }}
          onChange={event => { selection.clear(); setQuery(event.target.value) }}
          placeholder="搜索模块 / 分类 / 包"
          aria-label="搜索模块"
        />
      </div>

      {editing && <form className="category-edit" onSubmit={e => { e.preventDefault(); finishEdit() }}
        onKeyDown={e => { e.stopPropagation(); if (e.key === 'Escape') setEditing(undefined) }}>
        <Icon name="tag" /><input autoFocus aria-label="分类名称" placeholder="分类名称" maxLength={40}
          value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} />
        <button className="tool" aria-label="确认分类" disabled={!editing.name.trim() || duplicate}><Icon name="check" /></button>
        <button type="button" className="tool" aria-label="取消编辑分类" onClick={() => setEditing(undefined)}><Icon name="close" /></button>
        {duplicate && <small role="alert">已有同名分类</small>}
      </form>}
      {library.temporary && <small role="alert">无法保存，整理仅本次有效</small>}
      <div className="palette-scroll" {...selection.listProps}>
        {groups.length === 0 && !loading ? (
          <div className="empty-hint">
            {query ? '找不到匹配的模块' : '没有可用的模块，请检查注册包后刷新。'}
          </div>
        ) : null}

        {groups.map(({ id, name, modules: groupModules }) => {
          const expanded = searching || !folded.includes(id)
          return (
            <div className="pkg-group" key={id} data-custom={id.startsWith('custom:')}>
              <button className="pkg-title" title={id.startsWith('custom:') ? name : id} aria-expanded={expanded} {...selection.rowProps(id, () => fold([id], expanded))}>
                <Icon name={expanded ? 'down' : 'right'} size={14} />
                <Icon name={id.startsWith('custom:') ? 'tag' : 'folder'} /><span>{name}</span>
                <small>{groupModules.length}</small>
              </button>
              {expanded && <div className="module-branch">{groupModules.map((module) => (
                <button
                  key={module.ref}
                  className="module-item" data-tree-parent={id}
                  draggable
                  onDragStart={(event) => {
                    const batch = selection.chosen.includes(rowId(id, module.ref)) ? refs(selection.chosen) : [module.ref]
                    event.dataTransfer.setData('application/kemo-module', module.ref)
                    if (batch.length > 1) event.dataTransfer.setData('application/kemo-modules', JSON.stringify(batch))
                    event.dataTransfer.effectAllowed = 'copy'
                  }}
                  {...selection.rowProps(rowId(id, module.ref), () => onAdd([module.ref]))}
                  title={`${module.ref} · ${module.display.description ?? ''}`}
                >
                  <span className={`module-glyph tone-${module.module_type}`}><ModuleIcon type={module.module_type} moduleRef={module.ref} /></span>
                  <span className="module-meta">
                    <span className="module-name">{module.display.name}</span>
                  </span>
                </button>
              ))}</div>}
            </div>
          )
        })}
      </div>
      {selection.menu('模块操作', menu)}
    </aside>
  )
}
