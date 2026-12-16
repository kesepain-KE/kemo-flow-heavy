import { useEffect, useRef, useState } from 'react'
import type { ExtensionSnapshot, KemoClient, PackageInfo, PackagePlan, PackageUpload } from '@kemo/client'
import { Icon } from './Icon'

interface Props {
  client: KemoClient
  installed: PackageInfo[]
  onUninstall: (pkg: PackageInfo) => Promise<boolean>
  onClose: () => void
  onChanged: (snapshot: ExtensionSnapshot) => void
  onToast: (text: string, kind: 'info' | 'error' | 'ok') => void
}

type Folder = { name: string; files: File[] }
type Preview = { uploads: PackageUpload[]; plan: PackagePlan }

function relative(file: File) {
  return file.webkitRelativePath.split('/').slice(1).join('/')
}

function encode(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error('无法读取 ' + file.name))
    reader.readAsDataURL(file)
  })
}

export function PackagePanel({ client, installed, onUninstall, onClose, onChanged, onToast }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [folders, setFolders] = useState<Folder[]>([])
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  function update(next: Folder[]) {
    setPreview(undefined)
    setError('')
    setFolders(next)
  }

  function select(files: File[]) {
    if (!files.length) return
    const all = folders.flatMap(folder => folder.files).concat(files)
    if (!files.some(file => relative(file) === 'kemo.manifest.json')) {
      setError('请选择直接包含 kemo.manifest.json 的组件包文件夹。')
    } else if (files.some(file => relative(file).split('/').some(part => /^(?:\.git|node_modules|\.env(?:\..*)?)$/i.test(part)))) {
      setError('请先从组件包中移出 .git、.env 和 node_modules 等私有或开发文件。')
    } else if (folders.length >= 16 || all.length > 1024 || all.reduce((sum, f) => sum + f.size, 0) > 32 * 1024 * 1024) {
      setError('一次最多选择 16 个包、1024 个文件，合计不超过 32 MiB。')
    } else {
      update([...folders, { name: files[0].webkitRelativePath.split('/')[0], files }])
    }
  }

  async function perform(label: string, action: () => Promise<void>) {
    setBusy(label)
    setError('')
    try {
      await action()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy('')
    }
  }

  async function review() {
    const uploads: PackageUpload[] = []
    for (const folder of folders) {
      const files: PackageUpload['files'] = []
      for (const file of folder.files) files.push({ path: relative(file), base64: await encode(file) })
      uploads.push({ files })
    }
    const plan = await client.planPackages(uploads)
    if (!plan.install?.length) throw new Error('当前宿主不支持本地组件包，请更新宿主。')
    setPreview({ uploads, plan })
  }

  async function install() {
    if (!preview) return
    const result = await client.installPackages(preview.uploads, preview.plan.install)
    onChanged(result.extensions)
    onToast('已安装 ' + preview.plan.install.map(pkg => pkg.name).join('、'), 'ok')
    update([])
  }

  function uninstall(pkg: PackageInfo) {
    void perform('正在卸载…', async () => {
      if (await onUninstall(pkg)) setPreview(undefined)
    })
  }

  return (
    <dialog ref={dialog} className="package-dialog" aria-label="导入注册包" onClose={onClose}
      onCancel={event => { if (busy) event.preventDefault() }}
      onClick={event => { if (!busy && event.target === event.currentTarget) onClose() }}>
      <div className="package-panel">
        <header className="package-row">
          <Icon name="modules" size={18} />
          <strong>本地组件包</strong>
          <button className="tool" aria-label="关闭" disabled={!!busy} onClick={onClose}><Icon name="close" /></button>
        </header>
        <div className="package-body">
          <input hidden type="file" multiple {...{ webkitdirectory: '' }} ref={input}
            onChange={event => { select(Array.from(event.target.files ?? [])); event.target.value = '' }} />
          <button className="package-picker" disabled={!!busy} onClick={() => input.current?.click()}>
            <Icon name="folderPlus" size={22} />
            <span><strong>{folders.length ? '继续添加组件包或依赖' : '选择组件包文件夹'}</strong>
              <small>根目录需包含 kemo.manifest.json</small></span>
          </button>
          {folders.map((folder, i) => {
            const item = preview?.plan.install[i]
            return <div className="package-row package-card" key={i} data-package-id={item?.package_id}>
              <Icon name="folder" />
              <div>
                <strong>{item?.name ?? folder.name}</strong>
                <small>{item ? item.package_id + ' · v' + item.version : folder.files.length + ' 个文件'}</small>
                {item && <>
                  <small className="package-permissions">声明权限：{item.permissions.join('、') || '无'}</small>
                  <small title={item.sha256}>SHA-256 · {item.sha256.slice(0, 16)}…</small>
                </>}
              </div>
              <button className="tool" disabled={!!busy} aria-label={'移除 ' + folder.name}
                onClick={() => update(folders.filter((_, index) => index !== i))}><Icon name="close" /></button>
            </div>
          })}
          {!!preview?.plan.satisfied.length && <small>已满足依赖：{preview.plan.satisfied.join('、')}</small>}
          {!!preview?.plan.optional.length && <small>缺少可选依赖：{preview.plan.optional.join('、')}</small>}
          {error && <div role="alert">{error}</div>}
          <div className="package-row">
            <small>{preview ? '组件包可在宿主上执行代码。请仅安装信任的包。' : '预览会将所选文件发送到当前宿主，不会安装或执行。'}</small>
            <button className="btn accent" disabled={!!busy || !folders.length}
              onClick={() => void (preview ? perform('正在安装…', install) : perform('正在校验…', review))}>
              {busy || (preview ? '确认安装' : '预览权限')}
            </button>
          </div>
          <strong className="package-section">已安装 · {installed.length}</strong>
          {installed.length === 0 && <small>还没有导入本地组件包</small>}
          {installed.map(pkg => (
            <div className="package-row package-card installed" key={pkg.id} data-package-id={pkg.id}>
              <Icon name="modules" />
              <div><strong>{pkg.display.name}</strong><small>{pkg.id} · v{pkg.version}</small></div>
              <button className="btn danger" disabled={!!busy} onClick={() => uninstall(pkg)} aria-label={'卸载 ' + pkg.id}>卸载</button>
            </div>
          ))}
        </div>
      </div>
    </dialog>
  )
}
