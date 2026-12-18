import { useEffect, useState } from 'react'
import type { KemoClient } from '@kemo/client'
import './host-status.css'

type Snapshot = Awaited<ReturnType<KemoClient['systemStatus']>>
const size = (bytes: number) => (bytes / 1048576).toFixed(1) + ' MiB'

export function HostStatus({ client }: { client: KemoClient }) {
  const [status, setStatus] = useState<Snapshot>()
  const [revision, refresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let timer: number
    const controller = new AbortController()
    const poll = async () => {
      const timeout = window.setTimeout(() => controller.abort(), 8000)
      try {
        const current = await client.systemStatus(controller.signal)
        setStatus(current)
        setOffline(false)
      } catch {
        setOffline(true)
      } finally {
        clearTimeout(timeout)
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 5000)
      }
    }
    void poll()
    return () => { clearTimeout(timer); controller.abort() }
  }, [client, revision])

  const toggle = async () => {
    if (!status || busy || offline) return
    if (!status.maintenance && !window.confirm('暂停接收新运行和定时触发？已接收的任务会继续执行。')) return
    setBusy(true)
    setError('')
    try {
      await client.maintenance(!status.maintenance)
      refresh(x => x + 1)
    } catch {
      setError('切换未确认，请刷新状态后核对。')
    } finally {
      setBusy(false)
    }
  }

  return <section className="host-status" aria-label="系统状态">
    {offline ? <div role="alert">无法确认宿主状态 <button className="btn" onClick={() => refresh(x => x + 1)}>重试</button></div>
      : !status ? '读取宿主状态…' : <>
        <header>
          <strong data-ready={status.ready}>{status.maintenance ? '维护中' : status.ready ? '可以接收任务' : '暂不可接单'}</strong>
          <button className="btn" onClick={toggle} disabled={busy}>{status.maintenance ? '恢复接单' : '进入维护'}</button>
        </header>
        {error && <div role="alert">{error}</div>}
        {status.maintenance && <p>已暂停新运行和定时触发。队列与执行数归零后，可停止宿主做离线备份。</p>}
        <dl>{[
          ['正在执行', status.active + ' / ' + status.max_active],
          ['队列', status.queued + ' / ' + status.max_queued],
          ['等待应答', status.waiting],
          ['待恢复', status.deferred, status.deferred > 0],
          ['待核对操作', status.outcome_unknown, status.outcome_unknown > 0],
          ['资产用量', size(status.asset_bytes) + ' / ' + size(status.quota_bytes)],
        ].map(([title, value, warn]) => <div key={String(title)} data-warn={!!warn}><dt>{title}</dt><dd>{value}</dd></div>)}</dl>
        {status.review.length > 0 && <details open>
          <summary>结果未知 · 最近 {status.review.length} 条，核对前请勿重跑</summary>
          {status.review.map(op => <p key={op.operation_id}>{op.node_id} · {new Date(op.updated_at).toLocaleString()}
            <code>{op.run_id}</code><code>{op.operation_id}</code></p>)}
        </details>}
        <footer>数据库{status.database_writable ? '可写' : '异常'} · 存储目录{status.directories_present ? '正常' : '缺失'} · 每 5 秒刷新</footer>
      </>}
  </section>
}
