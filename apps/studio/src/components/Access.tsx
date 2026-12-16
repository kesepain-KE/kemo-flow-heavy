import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError, KemoClient, type WebSession } from '@kemo/client'
import Workspace from '../App'
import { Icon } from './Icon'
import './access.css'

const auth = new KemoClient()

export function Access() {
  const [session, setSession] = useState<WebSession | null>(null)
  const [offline, setOffline] = useState(false)
  const [opened, setOpened] = useState(false)
  const generation = useRef(0)
  const locked = useRef(true)
  const channel = useRef<BroadcastChannel | null>(null)
  const ready = session?.stage === 'ready'
  const enabled = session?.token_enabled || session?.user_enabled
  const apply = useCallback((next: WebSession) => {
    generation.current++
    locked.current = next.stage !== 'ready'
    setSession(next)
    setOffline(false)
    if (next.stage === 'ready') setOpened(true)
  }, [])
  const refresh = useCallback(async () => {
    const version = ++generation.current
    try {
      const next = await auth.session()
      if (!['token', 'user', 'ready'].includes(next?.stage)) throw new Error('宿主未提供会话接口')
      if (version === generation.current) apply(next)
    } catch {
      if (version === generation.current) setOffline(true)
    }
  }, [apply])
  useEffect(() => {
    void refresh()
    if (typeof BroadcastChannel === 'undefined') return
    const events = new BroadcastChannel('kemo-flow-session')
    channel.current = events
    events.onmessage = () => void refresh()
    return () => { events.close(); channel.current = null }
  }, [refresh])
  useEffect(() => {
    if (!enabled) return
    const check = () => { if (document.visibilityState === 'visible') void refresh() }
    document.addEventListener('visibilitychange', check)
    const timer = window.setInterval(() => void refresh(), 60000)
    // 与网络轮询分开计时：离线时也要按最后确认的有效期锁屏。
    const expires = session?.expires_ms == null ? undefined : window.setTimeout(() => {
      locked.current = true
      setSession(null)
      void refresh()
    }, session.expires_ms + 50)
    return () => {
      clearInterval(timer)
      clearTimeout(expires)
      document.removeEventListener('visibilitychange', check)
    }
  }, [enabled, session, refresh])
  useEffect(() => {
    if (!offline) return
    const retry = window.setInterval(() => void refresh(), 5000)
    return () => clearInterval(retry)
  }, [offline, refresh])
  const client = useMemo(() => new KemoClient({
    fetchImpl: async (url, init) => {
      if (locked.current) throw new ApiError(401, 'authentication_required', '请重新验证')
      const response = await fetch(url, init)
      if (response.status === 401) {
        const body = await response.clone().json().catch(() => null)
        if (!locked.current && body?.error?.code === 'authentication_required') {
          locked.current = true
          setSession(null)
          void refresh()
        }
      }
      return response
    },
  }), [refresh])
  const change = (next: WebSession) => {
    apply(next)
    channel.current?.postMessage('changed')
  }
  const logout = async () => {
    const next = await auth.logout()
    setOpened(false)
    change(next)
  }
  return <>
    {opened && <Workspace client={client} account={enabled ? session?.username ?? '令牌会话' : null} onLogout={logout} />}
    {!ready && <Login key={session?.stage ?? 'pending'} session={session} offline={offline}
      refresh={refresh} change={change} />}
  </>
}

function Diagram() {
  return <aside className="access-art" aria-hidden="true">
    <div className="access-brand"><img src="/kemo-flow-heavy.ico" alt="" width="31" height="31" />
      <span>Kemo Flow</span><small>Heavy</small></div>
    <div className="access-graph">
      <svg viewBox="0 0 360 282" fill="none">
        <path d="M-6 142H48 M92 142H150 M209 142C262 142 234 57 290 57H365 M209 142C262 142 234 227 290 227H365" />
        <path className="access-route" d="M-6 142H150 M209 142C262 142 234 57 290 57H365" />
      </svg>
      <span className="graph-in"><Icon name="files" size={22} /></span>
      <span className="graph-main"><Icon name="agent" size={31} /></span>
      <span className="graph-up"><Icon name="check" size={23} /></span>
      <span className="graph-down"><Icon name="archive" size={22} /></span>
    </div>
    <div className="access-host"><Icon name="node" size={15} />{location.host}</div>
  </aside>
}

function Login({ session, offline, change, refresh }: {
  session: WebSession | null
  offline: boolean
  change: (next: WebSession) => void
  refresh: () => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState('')
  const token = session?.stage === 'token'
  const both = session?.token_enabled && session.user_enabled
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    el.querySelector('input')?.focus()
    return () => el.close()
  }, [])
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const data = new FormData(form)
    const secret = String(data.get('secret') ?? '')
    const name = String(data.get('username') ?? '').trim()
    setError('')
    setBusy(true)
    try {
      const next = token ? await auth.verifyToken(secret.trim()) : await auth.login(name, secret)
      // 不凭 POST 成功解锁，确认浏览器接受了 HttpOnly Cookie。
      const actual = await auth.session()
      if (actual.stage !== next.stage) {
        setError('会话未保存，请检查 Cookie 与 HTTPS 设置')
        return
      }
      change(actual)
    } catch (err) {
      if (err instanceof ApiError && err.code === 'auth_stage') await refresh()
      setError(err instanceof ApiError ? err.message : '暂时无法连接宿主，请重试')
      form.querySelector<HTMLInputElement>('[name=secret]')?.select()
    } finally { setBusy(false) }
  }
  return <dialog className="access-screen" ref={dialog} aria-labelledby="access-title"
    onCancel={e => e.preventDefault()} onKeyDown={e => e.stopPropagation()}>
    {!session ? <div className="access-pending" role="status" id="access-title">
      <img src="/kemo-flow-heavy.ico" alt="" width="30" height="30" />
      {offline ? <>无法连接工作台<button className="btn" onClick={() => void refresh()}>重试</button></> : '正在连接工作台…'}
    </div> : <main className="access-card">
      <Diagram />
      <form className="access-form" method="post" onSubmit={submit}>
        {both && <ol className="access-steps" aria-label="验证进度">
          <li aria-current={token ? 'step' : undefined} className={token ? '' : 'passed'}>
            <b>{token ? '1' : <Icon name="check" size={14} />}</b>访问令牌</li>
          <li aria-current={!token ? 'step' : undefined}><b>2</b>用户登录</li>
        </ol>}
        <h1 id="access-title">{token ? '验证访问令牌' : '登录工作台'}</h1>
        {!token && <label>用户名
          <span className="access-field"><Icon name="user" size={18} />
            <input name="username" autoComplete="username" placeholder="输入用户名" required maxLength={256}
              spellCheck={false} autoCapitalize="none" /></span></label>}
        <label>{token ? 'Token' : '密码'}
          <span className="access-field"><Icon name={token ? 'key' : 'lock'} size={18} />
            <input name="secret" type={visible ? 'text' : 'password'} required maxLength={2048}
              autoComplete={token ? 'off' : 'current-password'} spellCheck={false} autoCapitalize="none"
              placeholder={token ? '输入访问令牌' : '输入密码'} />
            <button type="button" aria-label={visible ? '隐藏内容' : '显示内容'} aria-pressed={visible}
              onClick={() => setVisible(!visible)}><Icon name={visible ? 'eyeOff' : 'eye'} size={18} /></button>
          </span>
        </label>
        <div className="access-error" role="alert">{error}</div>
        <button className="access-submit" type="submit" disabled={busy}>
          {busy ? '验证中…' : token && both ? '下一步' : '进入工作台'}<Icon name="arrow" size={17} />
        </button>
        {both && !token && <button type="button" className="access-back" disabled={busy}
          onClick={() => void auth.logout().then(change).catch(() => setError('无法返回，请检查连接'))}>
          <Icon name="arrow" size={15} />重新验证令牌</button>}
      </form>
    </main>}
  </dialog>
}
