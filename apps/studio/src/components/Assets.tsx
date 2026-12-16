import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactTarget, KemoClient, ResourceEntry, RuntimeEvent } from '@kemo/client'
import { artifactFromEvent, assetContentUrl, type ArtifactInfo } from '../lib/assets'
import { downloadFiles, fileKey, fileName, fileFormat } from '../lib/preview'
import { copyTreeText, useTreeSelection } from './TreeSelection'
import type { MenuItem } from './ContextMenu'
import { FileName } from './ArtifactPreview'
import { Icon } from './Icon'

type DocumentRow = { event: RuntimeEvent; file: ArtifactInfo }
type RunFolder = { id: string; run: string; workflow: string; rows: DocumentRow[] }
type Expansion = Record<string, boolean>
const isOpen = (expanded: Expansion, folder: RunFolder, index: number) => expanded[folder.id] ?? (index === 0)
const outputTime = (ts: string) => new Date(ts).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

function groupRuns(workflow: string, rows: DocumentRow[]) {
  const groups = new Map<string, RunFolder>()
  for (const row of rows) {
    const run = row.event.run_id
    if (!groups.has(run)) groups.set(run, { id: 'run:' + run, workflow, run, rows: [] })
    groups.get(run)!.rows.push(row)
  }
  return [...groups.values()]
}

interface ListProps {
  client: KemoClient
  workflow: string
  refresh: string
  node?: string
  native?: boolean
  onPreview: (files: ArtifactInfo[]) => void
  tree?: {
    selection: ReturnType<typeof useTreeSelection>
    trashed: boolean
    expanded: Expansion
    toggle: (id: string, open: boolean) => void
    setSupported: (supported: boolean) => void
    report: (workflow: string, groups: RunFolder[]) => void
  }
}

export function Documents({ client, workflow, node, refresh, native, onPreview, tree }: ListProps) {
  const { selection, report, trashed } = tree ?? {}
  const [items, setItems] = useState<RuntimeEvent[]>([])
  const [more, setMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [directory, setDirectory] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const generation = useRef(0)

  const load = async (offset: number) => {
    const token = ++generation.current
    setError('')
    setLoading(true)
    try {
      const page = await client.workflowArtifacts(workflow, offset, node, trashed)
      if (token !== generation.current) return
      tree?.setSupported(typeof page.trashed === 'boolean')
      if (trashed && !page.trashed) {
        setError('请更新宿主以使用资产回收站')
        return
      }
      setItems(old => offset ? [...old, ...page.events] : page.events)
      setMore(page.has_more)
    } catch {
      if (token === generation.current) setError('文档读取失败')
    } finally {
      if (token === generation.current) setLoading(false)
    }
  }

  useEffect(() => {
    void load(0)
    return () => { generation.current++ }
  }, [client, workflow, node, refresh, trashed])

  const rows = useMemo(() => items.flatMap(event => {
    const file = artifactFromEvent(event)
    return file ? [{ event, file }] : []
  }), [items])
  const groups = useMemo(() => report ? groupRuns(workflow, rows) : [], [report, workflow, rows])
  useEffect(() => { report?.(workflow, groups) }, [workflow, groups, report])
  useEffect(() => () => report?.(workflow, []), [workflow, report])

  const save = async (event: RuntimeEvent) => {
    setSaving(true)
    setMessage('请在系统窗口确认保存')
    try {
      const result = await client.saveArtifact(event, directory.trim())
      setMessage(result.saved ? '已保存到指定目录' : '已取消保存')
    } catch (error) { setMessage((error as Error).message) }
    finally { setSaving(false) }
  }

  function renderRow({ event, file }: DocumentRow, parent: string) {
    const name = fileName(file)
    const id = fileKey(file)
    const { kind } = fileFormat(file)
    const preview = () => onPreview([file])
    const props = selection?.rowProps(id, preview)
    return <div className="doc-row" key={id} onContextMenu={props?.onContextMenu}
      data-selected={props?.['aria-pressed']} onClick={e => {
        if ((e.target as Element).closest('a, button')) return
        if (props) props.onClick(e)
        else preview()
      }}>
      <button className="doc-detail" data-tree-parent={parent} aria-label={'预览 ' + name} onClick={preview} {...props}>
        <span className={'file-glyph file-' + kind}><Icon name={kind} size={17} /></span>
        <FileName name={name} />
        <small title={event.run_id}>{file.displayName && file.fileName + ' · '}{node ? outputTime(event.ts) : event.node_id}</small>
      </button>
      <a className="tool" href={assetContentUrl(file, true)} download={file.fileName ?? name} aria-label={'下载 ' + name} title="下载"><Icon name="download" /></a>
      {native && <button className="tool" disabled={saving || !directory.trim()} title="保存到本机目录" aria-label={'保存 ' + name} onClick={() => void save(event)}><Icon name="save" /></button>}
    </div>
  }

  return <div className="documents">
    {node && <div className="inspect-label">输出文档
      <button className="tool" title="刷新文档" disabled={loading} onClick={() => void load(0)}><Icon name="refresh" /></button>
    </div>}
    {native && <div className="field">
      <label htmlFor="export-directory">本机保存目录</label>
      <input id="export-directory" placeholder="D:\文档\方案" value={directory} disabled={saving} onChange={e => {
        setDirectory(e.target.value)
        setMessage('')
      }} />
      {message && <div className="doc-message" role="status">{message}</div>}
    </div>}
    {tree ? groups.map((folder, index) => {
      const expanded = isOpen(tree.expanded, folder, index)
      const time = outputTime(folder.rows[0].event.ts)
      return <div className="asset-run" key={folder.id}>
        <button className="pkg-title run-folder" aria-expanded={expanded} data-tree-parent={workflow}
          title={folder.run + ' · 最近产出 ' + time} aria-label={'运行 ' + folder.run}
          {...tree.selection.rowProps(folder.id, () => tree.toggle(folder.id, !expanded))}>
          <Icon name={expanded ? 'down' : 'right'} size={13} /><Icon name={expanded ? 'files' : 'folder'} size={16} />
          <span>{time}<code>{folder.run}</code></span>
          <small>{folder.rows.length}{more && index === groups.length - 1 ? '+' : ''}</small>
        </button>
        {expanded && <div className="run-documents">{folder.rows.map(row => renderRow(row, folder.id))}</div>}
      </div>
    }) : rows.map(row => renderRow(row, workflow))}
    {error ? <button className="doc-message" onClick={() => void load(0)}>{error} · 重试</button> :
      loading ? <div className="doc-message">读取中…</div> :
      !items.length ? <div className="doc-message">{trashed ? '暂无已回收文档' : '暂无运行产物'}</div> :
      more && <button className="doc-message" onClick={() => void load(items.length)}>加载更多</button>}
  </div>
}

export function Assets({ entries, active, client, refresh, onPreview, onOpen, onChanged, notify }: {
  entries: ResourceEntry[]; active?: string; client: KemoClient; refresh: string
  onPreview: ListProps['onPreview']
  onOpen: (workflow: string) => void
  onChanged: () => void
  notify: (message: string, kind?: 'error' | 'ok' | 'info') => void
}) {
  const [open, setOpen] = useState<string[]>(active ? [active] : [])
  const [revision, setRevision] = useState(0)
  const [supported, setSupported] = useState<boolean>()
  const [trashed, setTrashed] = useState(false)
  const [moving, setMoving] = useState(false)
  const [expanded, setExpanded] = useState<Expansion>({})
  const [groups, setGroups] = useState<Record<string, RunFolder[]>>({})
  const report = useCallback((id: string, runs: RunFolder[]) => {
    setGroups(old => ({ ...old, [id]: runs }))
  }, [])
  const flows = entries.filter(entry => !entry.folder && !entry.trash_root && !entry.deleted_at)
  const foldersFor = (id: string) => open.includes(id) ? groups[id] ?? [] : []
  const visible = flows.flatMap(flow => [flow.id, ...foldersFor(flow.id).flatMap((folder, index) =>
    [folder.id, ...(isOpen(expanded, folder, index) ? folder.rows.map(row => fileKey(row.file)) : [])])])
  const selection = useTreeSelection(visible, moving)
  const reload = () => setRevision(n => n + 1)
  const fold = (ids: string[], collapse: boolean) => setOpen(old => collapse
    ? old.filter(id => !ids.includes(id)) : [...new Set([...old, ...ids])])
  const toggle = (id: string, value: boolean) => setExpanded(old => ({ ...old, [id]: value }))
  const selected = (ids: string[]) => {
    const keys = new Set(ids)
    const items: ArtifactInfo[] = []
    const runs: RunFolder[] = []
    const targets: ArtifactTarget[] = []
    for (const flow of flows) for (const folder of foldersFor(flow.id)) {
      const ref = { workflow_id: flow.id, run_id: folder.run }
      if (keys.has(folder.id)) {
        runs.push(folder)
        targets.push({ kind: 'run', ...ref })
      }
      for (const { file } of folder.rows) if (keys.has(fileKey(file))) {
        items.push(file)
        if (!keys.has(folder.id)) targets.push({ kind: 'file', ...ref, seq: file.event.seq })
      }
    }
    return { items, runs, targets }
  }
  const move = async (targets: ArtifactTarget[]) => {
    if (!targets.length || moving) return
    if (!supported) return notify('请更新宿主以使用资产回收站', 'info')
    const runs = targets.filter(t => t.kind === 'run').length
    const count = targets.length - runs
    const scope = [runs && runs + ' 个运行文件夹的全部产物（含未加载文件）', count && count + ' 个文件'].filter(Boolean).join('、')
    if (!trashed && !window.confirm('将' + scope + '移入资产回收站？可恢复，不影响运行历史和已导出的文件。')) return
    setMoving(true)
    try {
      const { changed } = await client.setArtifactTrash(targets, !trashed)
      selection.clear()
      onChanged()
      notify((trashed ? '已恢复 ' : '已移入回收站：') + changed + ' 个文件', 'ok')
    } catch (error) { notify((error as Error).message, 'error') }
    finally { setMoving(false) }
  }
  const download = useRef<AbortController | null>(null)
  const [packing, setPacking] = useState(false)
  useEffect(() => () => download.current?.abort(), [])
  const save = async (items: ArtifactInfo[]) => {
    const controller = new AbortController()
    download.current = controller
    setPacking(true)
    try { await downloadFiles(items, controller.signal) }
    catch (error) { if (!controller.signal.aborted) notify((error as Error).message, 'error') }
    finally { setPacking(false) }
  }
  function menu(ids: string[]): MenuItem[] {
    const { items, runs, targets } = selected(ids)
    const folders = flows.filter(flow => !ids.length || ids.includes(flow.id)).map(flow => flow.id)
    const actions: MenuItem[] = []
    if (items.length) actions.push(
      { label: items.length > 1 ? '在标签页中打开 ' + items.length + ' 个文件' : '在标签页中打开', icon: 'eye', key: 'Enter', run: () => onPreview(items) },
      { label: items.length > 1 ? '打包下载 ZIP' : '下载', icon: 'download', disabled: packing, run: () => void save(items) }, null,
      { label: '复制文件名', icon: 'copy', run: () => void copyTreeText(items.map(fileName)) },
      { label: '复制资产 ID', run: () => void copyTreeText(items.map(f => f.assetId)) }, null)
    if (runs.length) {
      actions.push({ label: '复制运行 ID', icon: 'copy', run: () => void copyTreeText(runs.map(f => f.run)) }, null)
    }
    if (targets.length) actions.push({
      label: trashed ? '恢复到原位置' : '移入回收站', icon: trashed ? 'undo' : 'trash',
      danger: !trashed, key: trashed ? undefined : 'Del', run: () => void move(targets),
    }, null)
    if (folders.length) {
      if (ids.length === 1) actions.push({ label: '打开工作流', icon: 'flow', run: () => onOpen(folders[0]) }, null)
      actions.push({ label: ids.length ? '展开文件夹' : '展开全部', run: () => fold(folders, false) },
        { label: ids.length ? '折叠文件夹' : '折叠全部', run: () => fold(folders, true) }, null)
    }
    return [...actions, { label: '刷新', icon: 'refresh', run: reload }]
  }
  return <aside className="assets" aria-label="资产文档" onContextMenu={e => selection.context(e)}
    onKeyDown={e => {
      if (e.key === 'Delete' || e.key === 'Backspace') e.stopPropagation()
      if ((e.target as Element).closest('a, .doc-message, .tool')) return
      if (e.key === 'Delete' && !trashed && !selection.menuOpen) {
        e.preventDefault()
        void move(selected(selection.chosen).targets)
        return
      }
      selection.keys(e, ids => {
        const { items, runs } = selected(ids)
        if (items.length) onPreview(items)
        else if (runs.length) {
          for (const folder of runs) toggle(folder.id, !isOpen(expanded, folder, foldersFor(folder.workflow).indexOf(folder)))
        } else fold(ids, open.includes(ids[0]))
      })
    }}>
    <div className="panel-head">
      <span className="panel-title">{trashed ? '资产回收站' : '资产文档'} <span className="count">{flows.length}</span></span>
      {packing && <span className="doc-message" role="status">打包中…</span>}
      <button className="tool" aria-label={trashed ? '返回资产文档' : '资产回收站'} title={trashed ? '返回资产文档' : '资产回收站'}
        disabled={moving} onClick={() => {
          if (!trashed && supported === false) return notify('请更新宿主以使用资产回收站', 'info')
          selection.clear()
          setGroups({})
          setExpanded({})
          setTrashed(!trashed)
        }}><Icon name={trashed ? 'files' : 'trash'} /></button>
      <button className="tool" aria-label="刷新资产" onClick={reload}><Icon name="refresh" /></button>
    </div>
    <div className="asset-tree" {...selection.listProps}>
      {!flows.length && <div className="empty-hint">暂无工作流</div>}
      {flows.map(file => {
        const opened = open.includes(file.id)
        return <div key={file.id}>
          <button className="pkg-title" aria-expanded={opened} title={file.name + ' · ' + file.id}
            {...selection.rowProps(file.id, () => fold([file.id], opened))}>
            <Icon name={opened ? 'down' : 'right'} size={14} /><Icon name="folder" /><span>{file.name}</span>
          </button>
          {opened && <Documents key={String(trashed)} client={client} workflow={file.id} refresh={refresh + ':' + revision}
            onPreview={onPreview} tree={{ selection, trashed, expanded, toggle, report, setSupported }} />}
        </div>
      })}
    </div>
    {selection.menu('资产操作', menu)}
  </aside>
}
