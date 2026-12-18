import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { type Editor, tabName } from '../lib/editors'
import { fileKey, fileName, fileFormat } from '../lib/preview'
import type { ArtifactInfo } from '../lib/assets'
import { Icon } from './Icon'

export type SideView = 'files' | 'modules' | 'assets'
export function ActivityBar({ view, onView, onSettings }: {
  view: SideView | null
  onView: (view: SideView) => void
  onSettings: () => void
}) {
  return (
    <nav className="activity" aria-label="活动栏">
      <button title="资源管理器 (Ctrl+Shift+E)" aria-label="资源管理器" aria-pressed={view === 'files'} onClick={() => onView('files')}><Icon name="files" size={22} /></button>
      <button title="模块库 (Ctrl+Shift+M)" aria-label="模块库" aria-pressed={view === 'modules'} onClick={() => onView('modules')}><Icon name="modules" size={23} /></button>
      <button title="资产文档" aria-label="资产文档" aria-pressed={view === 'assets'} onClick={() => onView('assets')}><Icon name="archive" size={23} /></button>
      <button className="workbench-settings" title="工作台设置与快捷键" aria-label="工作台设置" onClick={onSettings}><Icon name="gear" size={22} /></button>
    </nav>
  )
}

export function EditorTabs({ tabs, active, onActivate, onClose, previews, onPreview, onClosePreview, onCreate, disabled }: {
  tabs: Editor[]
  active: number | string
  previews: ArtifactInfo[]
  onPreview: (file: ArtifactInfo) => void
  onClosePreview: (file: ArtifactInfo) => void
  onActivate: (tab: Editor) => void
  onClose: (tab: Editor) => void
  onCreate: () => void
  disabled: boolean
}) {
  const entries = [
    ...tabs.map(item => ({
      key: item.key, name: tabName(item), id: item.workflow?.id, dirty: item.dirty, state: item.runState, icon: 'flow' as const,
      activate: () => onActivate(item), close: () => onClose(item),
    })),
    ...previews.map(file => ({
      key: fileKey(file), name: fileName(file), id: undefined, dirty: false, state: null, icon: fileFormat(file).kind,
      activate: () => onPreview(file), close: () => onClosePreview(file),
    })),
  ]
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    bar.current?.querySelector('[aria-selected=true]')?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  return (
    <div className="editor-strip">
      <div className="editor-tabs" ref={bar} role="tablist" aria-label="已打开的工作流和文件"
        onWheel={e => { if (!e.deltaX && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY }}>
        {entries.map((item, i) => (
          <div key={item.key} className={active === item.key ? 'file-tab active' : 'file-tab'}
            onAuxClick={e => { if (e.button === 1) item.close() }}>
            <button role="tab" data-workflow-id={item.id} data-preview-id={typeof item.key === 'string' ? item.key : undefined} aria-selected={active === item.key} tabIndex={active === item.key ? 0 : -1}
              title={item.name + (typeof item.key === 'string' ? ' · ' + item.key : item.dirty ? ' · 未保存' : '')} onClick={item.activate}
              onKeyDown={e => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                e.preventDefault()
                const next = (i + (e.key === 'ArrowRight' ? 1 : -1) + entries.length) % entries.length
                entries[next].activate()
                bar.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next].focus()
              }}>
              <Icon name={item.icon} /><span className="workflow-name">{item.name}</span>
              {item.state && <span className={'tab-state ' + item.state} title={item.state} aria-label={item.state} />}
            </button>
            <button className="tab-close" aria-label={'关闭 ' + item.name} title="关闭标签页" onClick={item.close}>
              {item.dirty && <span className="dirty-dot" title="有未保存修改" />}<Icon name="close" size={14} />
            </button>
          </div>
        ))}
      </div>
      <button className="tool new-tab" aria-label="新建工作流标签页" title="新建工作流" onClick={onCreate} disabled={disabled}><Icon name="plus" size={18} /></button>
    </div>
  )
}

const shortcuts = [
  ['Ctrl + Z', '撤销'], ['Ctrl + Y / Ctrl + Shift + Z', '重做'], ['右键单击空白处', '搜索并添加节点'],
  ['左键拖动空白处', '框选节点'], ['右键拖动空白处', '平移画布'], ['右键单击节点', '打开节点菜单'],
  ['双击节点', '编辑节点'], ['Delete / Backspace', '删除选中项'], ['Ctrl + S', '保存工作流'],
  ['Ctrl + F', '查找节点与连线'], ['Enter / Shift + Enter', '下一项 / 上一项'],
  ['Ctrl + P', '查找工作流'], ['Ctrl + Shift + E', '资源管理器'], ['Ctrl + Shift + M', '模块库'],
  ['F2 / Delete', '资源管理器：重命名 / 移入回收站'], ['Ctrl + X / C / V', '剪切 / 复制 / 粘贴项目'],
  ['Ctrl + D / A', '创建副本 / 全选可见项目'], ['Ctrl / Shift + 单击', '侧边栏多选 / 连续选择'],
  ['↑ / ↓ · Enter', '移动选区 · 打开文件或添加模块'], ['Shift + F10', '打开所选项目的菜单'],
  ['Ctrl + B', '切换侧边栏'], ['Ctrl + J', '切换事件栏'],
]

const defaults = { grid: true, snap: false, hints: true, fontSize: 13 }
const storageKey = 'kemo.studio.canvas.v1'
export type Preferences = typeof defaults
const options = [
  ['grid', '显示点阵网格', '在画布上显示定位参考点'],
  ['snap', '吸附到网格', '拖动或添加节点时按 20 像素对齐'],
  ['hints', '显示操作提示', '在画布右下角显示快捷键帮助'],
] as const

export function usePreferences() {
  const [values, setValues] = useState(() => {
    const initial = { ...defaults }
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
      if (Number.isInteger(stored?.fontSize) && stored.fontSize >= 12 && stored.fontSize <= 18) {
        initial.fontSize = stored.fontSize
      }
      for (const [key] of options) {
        if (typeof stored?.[key] === 'boolean') initial[key] = stored[key]
      }
    } catch { /* 存储不可用时仍可在当前页面设置 */ }
    return initial
  })
  useLayoutEffect(() => {
    document.documentElement.style.fontSize = values.fontSize + 'px'
  }, [values.fontSize])
  const [temporary, setTemporary] = useState(false)
  const change = (next: Preferences) => {
    setValues(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
      setTemporary(false)
    } catch { setTemporary(true) }
  }
  return { values, change, temporary }
}

export function Settings({ status, preferences, onClose, initial, gateway, openPage, openPanel, account, logout }: {
  account: string | null
  logout: () => Promise<void>
  status: ReactNode
  initial: 'general' | 'gateway' | 'keys' | 'status'
  gateway: ReactNode
  openPage?: () => void
  openPanel?: () => void
  preferences: ReturnType<typeof usePreferences>
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [section, setSection] = useState(initial)
  const { values, change, temporary } = preferences
  useEffect(() => { dialog.current?.showModal() }, [])
  return (
    <dialog className="key-dialog" ref={dialog} aria-label="工作台设置" onClose={onClose}
      onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="panel-head">
        <span className="panel-title"><Icon name="gear" />工作台设置</span>
        <button className="tool" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
      </div>
      <div className="settings-tabs">
        <button aria-pressed={section === 'general'} onClick={() => setSection('general')}><Icon name="appearance" />外观与画布</button>
        <button aria-pressed={section === 'gateway'} onClick={() => setSection('gateway')}><Icon name="network" />KEMO 网关</button>
        <button data-section="status" aria-pressed={section === 'status'} onClick={() => setSection('status')}><Icon name="pulse" />系统状态</button>
        <button aria-pressed={section === 'keys'} onClick={() => setSection('keys')}><Icon name="keyboard" />快捷键与操作</button>
      </div>
      {section === 'status' ? status : section === 'gateway' ? <div className="gateway-settings">{gateway}</div> : section === 'keys' ? shortcuts.map(([key, action]) => <div className="key-row" key={key}><span>{action}</span><kbd>{key}</kbd></div>) : <>
        <label className="font-setting">
          字体大小
          <input type="range" min="12" max="18" step="1" aria-label="字体大小" value={values.fontSize}
            onChange={event => change({ ...values, fontSize: Number(event.target.value) })} />
          <output>{values.fontSize} px</output>
        </label>
        {options.map(([key, label, hint]) => (
          <label className="setting" key={key} title={hint}>
            <span>{label}</span>
            <input type="checkbox" role="switch" aria-label={label} checked={values[key]}
              onChange={event => change({ ...values, [key]: event.target.checked })} />
          </label>
        ))}
        {(openPage || openPanel) && <details className="module-tools">
          <summary>模块工具</summary>
          {openPage && <button className="btn" onClick={openPage}>模块页面</button>}
          {openPanel && <button className="btn" onClick={openPanel}>模块面板</button>}
        </details>}
        {account && <div className="settings-footer access-account">
          <span><Icon name="user" />{account}</span>
          <button className="btn" onClick={() => void logout()}><Icon name="output" />退出登录</button>
        </div>}
        <div className="settings-footer"><span>{temporary ? '无法写入本地存储，仅本次有效' : '仅保存在当前浏览器中'}</span>
          <button className="btn" onClick={() => change(defaults)}>恢复默认</button>
        </div>
      </>}
    </dialog>
  )
}
