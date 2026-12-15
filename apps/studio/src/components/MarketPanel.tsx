import { useEffect, useState } from 'react'
import { ApiError, type ExtensionSnapshot, type KemoClient, type MarketEntry } from '@kemo/client'

type ToastKind = 'info' | 'error' | 'ok'

interface MarketPanelProps {
  client: KemoClient
  onClose: () => void
  onChanged: (snapshot: ExtensionSnapshot) => void
  onToast: (text: string, kind: ToastKind) => void
}

/**
 * 扩展市场：浏览本地市场目录、安装/卸载用户扩展包。
 *
 * 安装/卸载由宿主完成（复制到用户扩展目录 + 原子重载注册中心），
 * 面板只调用 HTTP API 并把最新注册快照交回工作台，不直接触碰文件系统。
 */
export function MarketPanel({ client, onClose, onChanged, onToast }: MarketPanelProps) {
  const [entries, setEntries] = useState<MarketEntry[]>([])
  const [catalogPath, setCatalogPath] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [busyEntry, setBusyEntry] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function refresh() {
    setLoading(true)
    try {
      const listing = await client.listMarket()
      setEntries(listing.entries)
      setCatalogPath(listing.catalog_path)
      setError(null)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function install(entry: MarketEntry) {
    setBusyEntry(entry.id)
    try {
      const plan = await client.planMarketEntry(entry.id)
      if (plan.install.length > 1 || plan.optional.length || plan.satisfied.length) {
        const lines = plan.install.map((p) =>
          p.package_id + ' ' + p.version + ' · 权限：' + (p.permissions.join('、') || '无'))
        if (plan.satisfied.length) lines.push('已满足：' + plan.satisfied.join('、'))
        if (plan.optional.length) lines.push('不安装可选依赖：' + plan.optional.join('、'))
        if (!window.confirm(['确认安装以下注册包？', ...lines].join('\n'))) return
      }
      const result = await client.installMarketEntry(entry.id, plan.install)
      onChanged(result.extensions)
      onToast(`已安装 ${entry.display.name ?? entry.package_id}`, 'ok')
      await refresh()
    } catch (caught) {
      onToast(`安装失败：${errorMessage(caught)}`, 'error')
    } finally {
      setBusyEntry(null)
    }
  }

  async function uninstall(entry: MarketEntry) {
    setBusyEntry(entry.id)
    try {
      const result = await client.uninstallMarketPackage(entry.package_id)
      onChanged(result.extensions)
      onToast(`已卸载 ${entry.display.name ?? entry.package_id}`, 'ok')
      await refresh()
    } catch (caught) {
      onToast(`卸载失败：${errorMessage(caught)}`, 'error')
    } finally {
      setBusyEntry(null)
    }
  }

  return (
    <div className="market-backdrop" role="dialog" aria-label="扩展市场" onClick={onClose}>
      <div className="market-panel" onClick={(event) => event.stopPropagation()}>
        <div className="market-head">
          <span className="panel-title">扩展市场 · 安装形态</span>
          <span className="market-catalog" title={catalogPath}>
            {catalogPath || 'market/catalog.json'}
          </span>
          <button className="btn btn-compact" onClick={() => void refresh()} disabled={loading || busyEntry !== null}>
            刷新
          </button>
          <button className="btn btn-compact" onClick={onClose}>
            关闭
          </button>
        </div>
        <div className="market-body">
          {error ? <div className="market-error">{error}</div> : null}
          {loading && entries.length === 0 ? <div className="market-empty">正在读取市场目录…</div> : null}
          {!loading && !error && entries.length === 0 ? (
            <div className="market-empty">市场目录为空（把扩展包放进 market/packages 并在 catalog.json 登记）</div>
          ) : null}
          {entries.map((entry) => (
            <div className={`market-entry ${entry.installed ? 'installed' : ''}`} key={entry.id} data-entry-id={entry.id}>
              <div className="market-entry-main">
                <div className="market-entry-title">
                  <strong>{entry.display.name ?? entry.id}</strong>
                  <span className="market-version">v{entry.version}</span>
                  {entry.verified ? <span className="market-badge verified">已验证</span> : <span className="market-badge">未验证</span>}
                  {entry.installed ? <span className="market-badge installed">已安装</span> : null}
                </div>
                <div className="market-entry-sub">
                  <code>{entry.package_id}</code>
                  {entry.publisher ? <span> · {entry.publisher}</span> : null}
                  {entry.installed_version ? <span> · 已装 v{entry.installed_version}</span> : null}
                </div>
                {entry.description ? <p className="market-description">{entry.description}</p> : null}
                <div className="market-meta">
                  {(entry.tags ?? []).map((tag) => (
                    <span className="market-tag" key={tag}>
                      {tag}
                    </span>
                  ))}
                  {(entry.permissions ?? []).map((permission) => (
                    <span className="market-permission" key={permission}>
                      {permission}
                    </span>
                  ))}
                </div>
              </div>
              <div className="market-actions">
                {entry.installed ? (
                  <button
                    className="btn danger"
                    disabled={busyEntry !== null}
                    onClick={() => void uninstall(entry)}
                    aria-label={`卸载 ${entry.package_id}`}
                  >
                    {busyEntry === entry.id ? '卸载中…' : '卸载'}
                  </button>
                ) : (
                  <button
                    className="btn accent"
                    disabled={busyEntry !== null}
                    onClick={() => void install(entry)}
                    aria-label={`安装 ${entry.package_id}`}
                  >
                    {busyEntry === entry.id ? '安装中…' : '安装'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function errorMessage(caught: unknown): string {
  if (caught instanceof ApiError) return `${caught.message}（${caught.code}）`
  return caught instanceof Error ? caught.message : String(caught)
}
