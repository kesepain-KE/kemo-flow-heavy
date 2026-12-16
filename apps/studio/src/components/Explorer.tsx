import { useEffect, useImperativeHandle, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type Ref } from 'react'
import type { KemoClient, ResourceEntry as Entry, ResourceEdit } from '@kemo/client'
import { buildTree, downloadJson, orders, preferences, prefKey, readBundle, type Order } from '../lib/resources'
import type { MenuItem } from './ContextMenu'
import { useTreeSelection } from './TreeSelection'
import { Icon } from './Icon'
import './explorer.css'

export type FileAction = 'run' | 'validate' | 'history'
type Target = string | null
type Inline = { kind: 'folder' | 'workflow' | 'rename'; parent: Target; item?: Entry }
type Dialog = { kind: 'move' | 'restore_to' | 'props' | 'trash' | 'purge' | 'empty'; ids: string[]; members: string[] }

interface ExplorerProps {
  searchRef: Ref<() => void>
  legacy: boolean
  entries: Entry[]
  activeId?: string
  busy: boolean
  client: KemoClient
  drafts: string[]
  onOpen: (id: string, action?: FileAction) => void
  onCreate: (parent: Target, name: string) => Promise<void>
  onRefresh: () => Promise<Entry[]>
  onEdit: (command: ResourceEdit) => Promise<string[]>
  notify: (message: string, kind?: 'error' | 'ok' | 'info') => void
}

export function Explorer({ searchRef, legacy, entries, activeId, busy, client, drafts, onOpen, onCreate, onRefresh, onEdit, notify }: ExplorerProps) {
  const [prefs, setPrefs] = useState(preferences)
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<Target>(null)
  const [bin, setBin] = useState(false)
  const search = useRef<HTMLInputElement>(null)
  useImperativeHandle(searchRef, () => () => {
    setBin(false)
    setScope(null)
    setPrefs(p => ({ ...p, rootOpen: true }))
    search.current?.select()
  }, [])
  const [clipboard, setClipboard] = useState<{ ids: string[]; cut: boolean } | null>(null)
  const [inline, setInline] = useState<Inline | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [destination, setDestination] = useState('')
  const modal = useRef<HTMLDialogElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const importParent = useRef<Target>(null)
  const drag = useRef<string[]>([])
  const [drop, setDrop] = useState<Target | undefined>()
  const hoverTimer = useRef<number | undefined>(undefined)
  const tree = useMemo(() => buildTree(entries, prefs), [entries, prefs])
  const { byId, children, trash, path, subtree, ancestors, folders } = tree
  const scopeFolder = scope && byId.get(scope)
  const scopeId = scopeFolder && !scopeFolder.trash_root ? scopeFolder.id : null
  const term = query.trim().toLowerCase()
  const searching = !!term || !!scopeId
  const openFolders = new Set(prefs.expanded)
  const visible: { item: Entry; level: number }[] = []
  function walk(id: Target, level: number) {
    for (const item of children.get(id) ?? []) {
      if (!searching || item.name.toLowerCase().includes(term)) visible.push({ item, level })
      if (item.folder && (searching || openFolders.has(item.id))) walk(item.id, level + 1)
    }
  }
  if (bin) {
    for (const item of trash) if (item.name.toLowerCase().includes(term)) visible.push({ item, level: 0 })
  } else if (prefs.rootOpen) walk(scopeId, 0)
  const visibleIds = visible.map(r => r.item.id)
  const selection = useTreeSelection(visibleIds, busy)
  const { chosen, list, replace: setSelected, clear: resetSelection } = selection
  useEffect(() => {
    try { localStorage.setItem(prefKey, JSON.stringify(prefs)) } catch { /* 禁用本地存储时仍可操作。 */ }
  }, [prefs])
  useEffect(() => { if (dialog) modal.current?.showModal() }, [dialog])
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])
  useEffect(() => { setSelected(activeId ? [activeId] : []) }, [activeId])
  const clearSearch = () => { setQuery(''); setScope(null) }
  const switchBin = () => { clearSearch(); resetSelection(); setInline(null); setBin(!bin) }
  const reveal = (parent: Target) => {
    clearSearch()
    setBin(false)
    const folder = parent && byId.get(parent)
    const ids = folder ? [...ancestors(folder), folder].map(r => r.id) : []
    setPrefs(p => ({ ...p, rootOpen: true, expanded: [...new Set([...p.expanded, ...ids])] }))
  }
  const expand = (ids: string[], value: boolean) => {
    setPrefs(p => ({ ...p, rootOpen: true, expanded: value
      ? [...new Set([...p.expanded, ...ids])] : p.expanded.filter(id => !ids.includes(id)) }))
  }
  const report = (error: unknown) => notify(error instanceof Error ? error.message : String(error), 'error')
  const perform = async (edit: ResourceEdit, emptyBin = false) => {
    if (busy || legacy) return
    try {
      const ids = await onEdit(edit)
      if ('parent' in edit) reveal(edit.parent)
      if (edit.action === 'restore') { clearSearch(); setBin(false); setPrefs(p => ({ ...p, rootOpen: true })) }
      if (edit.action === 'trash' || edit.action === 'purge') {
        resetSelection()
        if (clipboard?.ids.some(id => ids.includes(id))) setClipboard(null)
        if (emptyBin) clearSearch()
        notify(edit.action === 'trash' ? '已移入回收站' : '已永久删除', 'ok')
      } else {
        setSelected(ids)
        if (edit.action === 'move') setClipboard(null)
        if (edit.action !== 'rename') notify('已完成 · ' + ids.length + ' 个项目', 'ok')
        requestAnimationFrame(() => {
          const row = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-resource-id]') ?? [])
            .find(el => el.dataset.resourceId === ids[0])
          row?.scrollIntoView({ block: 'nearest' })
        })
      }
      requestAnimationFrame(() => list.current?.focus({ preventScroll: true }))
    } catch (error) { report(error) }
  }
  function startInline(kind: Inline['kind'], parent: Target, item?: Entry) {
    reveal(parent)
    setInline({ kind, parent, item })
  }
  const commit = (value: string) => {
    if (!inline) return
    const name = value.trim()
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) return notify('请输入有效名称，不能包含路径分隔符', 'error')
    setInline(null)
    if (inline.item) {
      if (name !== inline.item.name) void perform({ action: 'rename', id: inline.item.id, name })
    } else if (inline.kind === 'folder') void perform({ action: 'folder', name, parent: inline.parent })
    else void onCreate(inline.parent, name)
  }
  const nameEditor = (level: number) => (
    <div className="inline-name" key="editing" style={{ paddingLeft: 12 + level * 14 }}>
      <Icon name={inline?.item?.folder || inline?.kind === 'folder' ? 'folder' : 'flow'} />
      <input aria-label="项目名称" autoFocus maxLength={255}
        defaultValue={inline?.item?.name ?? (inline?.kind === 'folder' ? '新建文件夹' : '未命名工作流')}
        onFocus={e => { e.currentTarget.select(); e.currentTarget.scrollIntoView({ block: 'nearest' }) }}
        onBlur={() => setInline(null)}
        onKeyDown={e => {
          e.stopPropagation()
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') setInline(null)
          if (e.key === 'Enter') commit(e.currentTarget.value)
        }} />
    </div>
  )
  function prompt(kind: Dialog['kind'], ids: string[]) {
    setDestination('')
    setDialog({ kind, ids, members: subtree(ids) })
  }
  const cannotEmpty = busy || legacy || !trash.length
  function emptyTrash() {
    if (!cannotEmpty) prompt('empty', trash.map(item => item.id))
  }
  function confirmDialog() {
    if (!dialog) return
    const { kind, ids, members } = dialog
    setDialog(null)
    if (kind === 'empty') void perform({ action: 'purge', ids, expected: members }, true)
    else if (kind === 'trash' || kind === 'purge') void perform({ action: kind, ids, expected: members })
    else if (kind === 'move' || kind === 'restore_to') void perform({ action: kind, ids, parent: destination || null })
  }
  const copyText = async (value: string) => {
    try { await navigator.clipboard.writeText(value); notify('已复制', 'ok') }
    catch { window.prompt('浏览器无法直接复制，请手动复制', value) }
  }
  const importHere = (parent: Target) => {
    importParent.current = parent
    fileInput.current?.click()
  }
  const exportItems = async (ids: string[]) => {
    const members = subtree(ids)
    if (drafts.some(id => members.includes(id)) && !window.confirm('包含未保存的工作流，仅导出上次保存的版本？')) return
    try {
      const bundle = await client.exportResources(ids)
      const first = bundle.items[0]
      const name = ids.length === 1 ? byId.get(ids[0])!.name : '工作流资源包'
      downloadJson(name, bundle.items.length === 1 && first.kind === 'workflow' ? first.document : bundle)
    } catch (error) { report(error) }
  }
  const clip = (ids: string[], cut: boolean) => {
    setClipboard({ ids, cut })
    notify((cut ? '已剪切' : '已复制') + ' · ' + ids.length + ' 个项目，选择目标目录粘贴')
  }
  const transfer = (ids: string[], parent: Target, copy: boolean) => {
    const members = subtree(ids)
    if (parent && members.includes(parent)) return notify('目标不能是自身或子目录', 'error')
    if (copy && drafts.some(id => members.includes(id)) && !window.confirm('包含未保存的工作流，仅复制上次保存的版本？')) return
    void perform({ action: copy ? 'copy' : 'move', ids, parent })
  }
  const paste = (parent: Target) => { if (clipboard) transfer(clipboard.ids, parent, !clipboard.cut) }
  const sortItems: MenuItem[] = (Object.keys(orders) as Order[]).map(order => ({
    label: orders[order], icon: prefs.order === order ? 'check' : undefined,
    run: () => setPrefs({ ...prefs, order, descending: order.endsWith('_at') }),
  }))
  sortItems.push(null, ...[false, true].map(descending => ({
    label: descending ? '降序' : '升序', icon: prefs.descending === descending ? 'check' as const : undefined,
    run: () => setPrefs({ ...prefs, descending }),
  })), null, { label: '文件夹优先', icon: prefs.foldersFirst ? 'check' : undefined,
    run: () => setPrefs({ ...prefs, foldersFirst: !prefs.foldersFirst }) })
  function menuItems(ids: string[]): MenuItem[] {
    const item = ids.length === 1 && byId.get(ids[0])
    const folder = item && item.folder ? item.id : null
    const props = { label: '属性', icon: 'info' as const, run: () => prompt('props', ids) }
    const refresh = { label: '刷新', icon: 'refresh' as const, run: () => void onRefresh() }
    if (bin) return !ids.length ? [
      refresh, null, { label: '清空回收站', icon: 'trash', danger: true, disabled: cannotEmpty, run: emptyTrash },
    ] : [
      { label: '恢复', icon: 'undo', run: () => void perform({ action: 'restore', ids }) },
      { label: '恢复到…', icon: 'move', run: () => prompt('restore_to', ids) }, null,
      { label: '永久删除', icon: 'trash', danger: true, run: () => prompt('purge', ids) }, null, props,
    ]
    const create: MenuItem[] = [
      { label: '新建工作流…', icon: 'plus', run: () => startInline('workflow', folder) },
      { label: '新建文件夹…', icon: 'folderPlus', run: () => startInline('folder', folder) },
    ]
    if (legacy && !ids.length) return [create[0], null, refresh]
    const branch = folder ? subtree([folder]).filter(id => byId.get(id)?.folder) : folders.map(r => r.id)
    const fold: MenuItem[] = [
      { label: '展开全部', icon: 'expand', run: () => { clearSearch(); expand(branch, true) } },
      { label: '折叠全部', icon: 'collapse', run: () => { clearSearch(); expand(branch, false) } },
    ]
    const importItem = { label: '导入工作流…', icon: 'import' as const, run: () => importHere(folder) }
    const pasteItem = { label: '粘贴', icon: 'paste' as const, key: 'Ctrl+V', disabled: !clipboard, run: () => paste(folder) }
    if (!ids.length) return [
      ...create, null, importItem, pasteItem, null,
      { label: '排序方式', icon: 'sort', children: sortItems }, ...fold, null, refresh,
    ]
    const items: MenuItem[] = []
    if (folder) items.push(...create, null, { label: '在此文件夹中查找…', icon: 'search', run: () => {
      setScope(folder); setQuery(''); resetSelection()
      search.current?.focus()
    } }, ...fold, null)
    else if (item) items.push(
      { label: '打开', icon: 'folder', key: 'Enter', run: () => onOpen(item.id) }, null,
      { label: '运行工作流', icon: 'play', run: () => onOpen(item.id, 'run') },
      { label: '校验工作流', icon: 'validate', run: () => onOpen(item.id, 'validate') },
      { label: '查看运行历史', icon: 'history', run: () => onOpen(item.id, 'history') }, null,
    )
    if (legacy) return item ? [...items, { label: '复制工作流 ID', icon: 'copy', run: () => void copyText(item.id) }, refresh] : [refresh]
    items.push({ label: '剪切', icon: 'cut', key: 'Ctrl+X', run: () => clip(ids, true) },
      { label: '复制', icon: 'copy', key: 'Ctrl+C', run: () => clip(ids, false) })
    if (folder) items.push(pasteItem)
    if (item) items.push({ label: '创建副本', icon: 'copy', key: 'Ctrl+D', run: () => transfer(ids, item.parent_id, true) })
    items.push({ label: '移动到…', icon: 'move', run: () => prompt('move', ids) }, null)
    if (folder) items.push(importItem)
    if (item && !item.folder) items.push({ label: '复制工作流 ID', icon: 'copy', run: () => void copyText(item.id) })
    if (item) items.push({ label: '复制相对路径', icon: 'copy', run: () => void copyText(path(item)) })
    items.push({ label: !item ? '批量导出…' : folder ? '导出文件夹…' : '导出工作流…', icon: 'download', run: () => void exportItems(ids) }, null)
    if (item) items.push({ label: '重命名…', icon: 'edit', key: 'F2', run: () => startInline('rename', item.parent_id, item) })
    items.push({ label: '移入回收站', icon: 'trash', key: 'Del', danger: true, run: () => prompt('trash', ids) }, null, props)
    return items
  }

  function openItem(item: Entry) {
    if (bin) return
    if (item.folder) {
      if (searching) reveal(item.id)
      else expand([item.id], !openFolders.has(item.id))
    } else onOpen(item.id)
  }
  function shortcuts(e: KeyboardEvent) {
    if (legacy || e.target instanceof HTMLInputElement || e.nativeEvent.isComposing || e.altKey || selection.menuOpen || dialog) return
    if (selection.keys(e)) return
    const mod = e.ctrlKey || e.metaKey
    const key = e.key.toLowerCase()
    const ids = chosen
    if (key === 'delete' || key === 'backspace') e.stopPropagation()
    const item = ids.length === 1 ? byId.get(ids[0]) : undefined
    if (!bin && mod && key === 'v') paste(item?.folder ? item.id : item?.parent_id ?? null)
    else if (!ids.length || busy) return
    else if (!bin && mod && (key === 'x' || key === 'c')) clip(ids, key === 'x')
    else if (!bin && mod && key === 'd' && item) transfer(ids, item.parent_id, true)
    else if (!bin && key === 'f2' && item) startInline('rename', item.parent_id, item)
    else if (key === 'delete' && !bin) prompt('trash', ids)
    else if (key === 'enter' && item && e.target === list.current && !bin && !item.folder) onOpen(item.id)
    else if (key !== 'delete' && key !== 'backspace') return
    e.preventDefault()
    e.stopPropagation()
  }
  const resetDrag = () => { window.clearTimeout(hoverTimer.current); setDrop(undefined); drag.current = [] }
  function dragOver(e: DragEvent, parent: Target) {
    if (!drag.current.length || bin) return
    e.preventDefault()
    e.stopPropagation()
    const invalid = parent && subtree(drag.current).includes(parent)
    e.dataTransfer.dropEffect = invalid ? 'none' : e.ctrlKey ? 'copy' : 'move'
    if (drop === parent) return
    window.clearTimeout(hoverTimer.current)
    setDrop(invalid ? undefined : parent)
    if (parent && !invalid && !openFolders.has(parent)) {
      hoverTimer.current = window.setTimeout(() => expand([parent], true), 600)
    }
  }
  function place(e: DragEvent, parent: Target) {
    if (!drag.current.length) return
    e.preventDefault()
    e.stopPropagation()
    transfer(drag.current, parent, e.ctrlKey)
    resetDrag()
  }

  const target = dialog && byId.get(dialog.ids[0])
  const folderCount = dialog?.members.filter(id => byId.get(id)?.folder).length ?? 0
  const dialogTitles = { move: '移动到', restore_to: '恢复到', props: '属性', trash: '移入回收站', purge: '永久删除', empty: '清空回收站' }
  const picking = dialog && (dialog.kind === 'move' || dialog.kind === 'restore_to')
  const count = bin ? visible.length : searching ? visible.filter(r => !r.item.folder).length : entries.filter(r => !r.folder && !r.trash_root).length
  return (
    <aside className="explorer" aria-label="工作流资源" onKeyDown={shortcuts}
      onContextMenu={e => selection.context(e)}>
      <div className="panel-head">
        <span className="panel-title">资源管理器</span>
        <button className="tool" title="刷新列表" aria-label="刷新列表" onClick={() => void onRefresh()}><Icon name="refresh" /></button>
        <button className="tool" disabled={busy} title="更多操作" aria-label="更多操作" onClick={e => selection.context(e)}><Icon name="more" /></button>
      </div>
      {legacy && <div className="empty-hint">请更新并重启宿主以使用文件夹和回收站。</div>}
      <div className="palette-search">
        <Icon name="search" />
        <input ref={search} id="file-search" aria-label="搜索工作流" placeholder={bin ? '搜索回收站' : '搜索工作流'} value={query}
          onChange={e => { setPrefs(p => ({ ...p, rootOpen: true })); resetSelection(); setQuery(e.target.value) }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Escape') clearSearch()
            const first = visible.find(r => !r.item.folder)
            if (!bin && e.key === 'Enter' && first) onOpen(first.item.id)
          }} />
      </div>
      {scopeId && <button className="scope" onClick={clearSearch}><span>范围：{path(byId.get(scopeId)!)}</span><Icon name="close" size={13} /></button>}
      <div className={'file-group' + (drop === null ? ' drop-target' : '')}
        onDragOver={e => dragOver(e, null)} onDrop={e => place(e, null)}>
        <button className="group-toggle" aria-expanded={bin || prefs.rootOpen}
          onClick={() => bin ? switchBin() : setPrefs({ ...prefs, rootOpen: !prefs.rootOpen })}>
          <Icon name={bin || prefs.rootOpen ? 'down' : 'right'} size={14} />{bin ? '回收站' : '工作流'} <span className="count">{count}</span>
        </button>
        {bin ? <button className="empty-bin" title="清空回收站" aria-label="清空回收站"
          disabled={cannotEmpty} onClick={emptyTrash}><Icon name="trash" size={14} />清空</button> : <>
          <button className="tool" title="新建工作流" aria-label="新建工作流" onClick={() => startInline('workflow', null)} disabled={busy}><Icon name="plus" /></button>
          <button className="tool" title="新建文件夹" aria-label="新建文件夹" onClick={() => startInline('folder', null)} disabled={busy || legacy}><Icon name="folderPlus" /></button>
        </>}
      </div>
      <div {...selection.listProps} className="file-list"
        onDragOver={e => dragOver(e, null)} onDrop={e => place(e, null)}>
        {inline && !inline.item && !inline.parent && nameEditor(0)}
        {!visible.length && !inline && (prefs.rootOpen || bin) && <div className="empty-hint">
          {searching ? '找不到匹配项目' : bin ? '回收站为空' : '还没有工作流，点击 + 新建。'}
        </div>}
        {visible.map(({ item, level }) => {
          if (inline?.item?.id === item.id) return nameEditor(level)
          const current = item.id === activeId
          const expanded = openFolders.has(item.id)
          const parent = item.folder ? item.id : item.parent_id
          const classes = ['file-entry', chosen.includes(item.id) && 'chosen', drop === item.id && 'drop-target',
            clipboard?.cut && clipboard.ids.includes(item.id) && 'cut'].filter(Boolean).join(' ')
          return <div key={item.id}>
            <button className={classes} data-resource-id={item.id} data-tree-parent={item.parent_id ?? undefined}
              data-workflow-id={item.folder ? undefined : item.id}
              data-folder-id={item.folder ? item.id : undefined} title={path(item) + ' · ' + item.id}
              aria-current={current} aria-expanded={!bin && item.folder ? expanded : undefined}
              style={{ paddingLeft: 8 + Math.min(level, 7) * 14 + (!item.folder && level ? 16 : 0) }}
              {...selection.rowProps(item.id, () => openItem(item))}
              draggable={!bin && !busy && !legacy} onDragStart={e => {
                drag.current = chosen.includes(item.id) ? chosen : [item.id]
                e.dataTransfer.effectAllowed = 'copyMove'
                e.dataTransfer.setData('application/x-kemo-resources', JSON.stringify(drag.current))
              }} onDragEnd={resetDrag} onDragOver={e => dragOver(e, parent)} onDrop={e => place(e, parent)}>
              {item.folder && !bin && <Icon name={expanded ? 'down' : 'right'} size={12} />}
              <Icon name={item.folder ? 'folder' : 'flow'} />
              <span>{item.name}{searching && item.parent_id && <em>{path(byId.get(item.parent_id)!)}</em>}</span>
              <small>{item.folder ? children.get(item.id)?.length ?? 0 : 'r' + item.revision}</small>
            </button>
            {inline && !inline.item && inline.parent === item.id && nameEditor(level + 1)}
          </div>
        })}
      </div>
      <button className="bin-toggle" disabled={legacy} onClick={switchBin} aria-pressed={bin}>
        <Icon name={bin ? 'files' : 'trash'} size={15} />{bin ? '返回工作流' : '回收站'}
        {!bin && trash.length > 0 && <span className="count">{trash.length}</span>}
      </button>
      <input type="file" ref={fileInput} accept=".json,application/json" hidden multiple onChange={async e => {
        const files = [...(e.target.files ?? [])]
        e.target.value = ''
        if (!files.length) return
        const parent = importParent.current
        try { await perform({ action: 'import', items: await readBundle(files), parent }) }
        catch (error) { report(error) }
      }} />
      {selection.menu('资源操作', menuItems)}
      {dialog && target && <dialog ref={modal} className="resource-dialog" aria-label={dialogTitles[dialog.kind]}
        onCancel={() => setDialog(null)} onKeyDown={e => e.stopPropagation()}>
        <div className="panel-head"><span className="panel-title">{dialogTitles[dialog.kind]}</span>
          <button className="tool" aria-label="关闭" onClick={() => setDialog(null)}><Icon name="close" /></button>
        </div>
        <section>
          <strong>{dialog.kind === 'empty' ? '永久删除回收站中的全部项目？' : dialog.ids.length === 1 ? target.name : `已选择 ${dialog.ids.length} 个项目`}</strong>
          <p>{folderCount} 个文件夹 · {dialog.members.length - folderCount} 个工作流</p>
          {picking && <select aria-label="目标文件夹" value={destination} onChange={e => setDestination(e.target.value)}>
            <option value="">工作流（根目录）</option>
            {folders.filter(f => !dialog.members.includes(f.id)).map(f => <option key={f.id} value={f.id}>{path(f)} · {f.id.slice(-6)}</option>)}
          </select>}
          {dialog.kind === 'props' && dialog.ids.length === 1 && <dl>
            <dt>路径</dt><dd>{path(target)}</dd>
            <dt>ID</dt><dd>{target.id}</dd>
            {!target.folder && <><dt>版本</dt><dd>r{target.revision}</dd><dt>画布</dt><dd>{target.node_count} 节点 · {target.edge_count} 连线</dd></>}
            <dt>创建</dt><dd>{new Date(target.created_at).toLocaleString()}</dd>
            <dt>修改</dt><dd>{new Date(target.updated_at).toLocaleString()}</dd>
            {target.deleted_at && <><dt>删除</dt><dd>{new Date(target.deleted_at).toLocaleString()}</dd></>}
          </dl>}
          {(dialog.kind === 'trash' || dialog.kind === 'purge' || dialog.kind === 'empty') && <>
            {dialog.kind === 'empty' && searching && <p>包含当前搜索未显示的项目。</p>}
            <ul>{dialog.members.map(id => <li key={id}>{byId.has(id) ? path(byId.get(id)!) : id} · {id.slice(-6)}</li>)}</ul>
            <p>{dialog.kind === 'trash' ? '可从回收站恢复，运行历史会保留。' : '删除后无法从回收站恢复。运行历史和资产会保留。'}</p>
          </>}
        </section>
        <footer>
          <button className="btn" onClick={() => setDialog(null)}>{dialog.kind === 'props' ? '关闭' : '取消'}</button>
          {dialog.kind !== 'props' && <button className={picking ? 'btn accent' : 'btn danger'} onClick={confirmDialog}>
            {picking ? '确定' : dialogTitles[dialog.kind]}</button>}
        </footer>
      </dialog>}
    </aside>
  )
}
