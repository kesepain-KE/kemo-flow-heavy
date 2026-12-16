import { useEffect, useRef, useState } from 'react'
import type { ModelInfo, ModelProbeResult } from '@kemo/client'
import { Icon } from './Icon'

export const gatewayConfig = 'kemo.builtin.text-tools/api_config'
const gatewayPackage = 'kemo.builtin.kemo-gateway/'
export const isGateway = (ref: string) => ref === gatewayConfig || ref.startsWith(gatewayPackage)

export interface GatewayProps {
  gatewayMode?: 'development' | 'enforced'
  acceptsKeys: boolean
  origin: string
  sessionKey: string
  onSessionKey: (key: string) => void
  onProbeModel: (baseUrl: string, key: string) => Promise<ModelProbeResult>
  models?: ModelInfo[] | null
  openGateway?: () => void
  onCatalog?: (models: ModelInfo[]) => void
  provider?: { label: string; open: () => void }
}

export function validOrigin(url: string) {
  try {
    const parsed = new URL(url)
    return /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(url) && !!parsed.hostname
  } catch { return false }
}

export function GatewayFields({ moduleRef, config, setField, gatewayMode, acceptsKeys, origin, sessionKey,
  onSessionKey, onProbeModel, provider, models, openGateway, onCatalog }: GatewayProps & {
  moduleRef: string
  config: Record<string, unknown>
  setField: (key: string, value: unknown) => void
}) {
  const enforced = gatewayMode === 'enforced'
  const settings = moduleRef === 'workbench'
  const urlId = settings ? 'workbench-origin' : 'cfg-base_url'
  const secretId = settings ? 'workbench-key' : 'gateway-key'
  const probe = settings || moduleRef === gatewayPackage + 'gateway_probe'
  const connection = moduleRef === gatewayConfig || probe
  const baseUrl = enforced ? origin : String(config.base_url ?? '')
  const legacyKey = Boolean(config.api_key || config.check_api_key)
  const model = String(config.model ?? '')
  const effort = String(config.reasoning_effort ?? '')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ids: string[]; error?: string }>()
  const generation = useRef(0)
  useEffect(() => {
    generation.current++
    setBusy(false)
    setResult(undefined)
    return () => { generation.current++ }
  }, [baseUrl, sessionKey, gatewayMode])

  const detect = async () => {
    const token = ++generation.current
    setBusy(true)
    setResult(undefined)
    try {
      const response = await onProbeModel(baseUrl, sessionKey)
      if (generation.current !== token) return
      const data = response.result
      if (!response.ok || !data?.reachable || data.error || !Array.isArray(data.models)) throw new Error()
      const ids = data.models.filter((id): id is string => typeof id === 'string' && !!id.trim())
      const catalog = Array.isArray(data.catalog) ? data.catalog.filter(item => item && ids.includes(item.id)) : []
      if (!enforced) onCatalog?.(catalog.length ? catalog.map(({ id, task }) => ({ id, task })) : ids.map(id => ({ id })))
      setResult({ ids })
    } catch {
      if (generation.current === token) setResult({ ids: [], error: enforced ? '检测失败，请检查宿主网关' : '检测失败，请检查地址与密钥' })
    } finally {
      if (generation.current === token) setBusy(false)
    }
  }
  const task = moduleRef.endsWith('/gateway_embedding') ? 'embedding' : moduleRef.endsWith('/gateway_rerank') ? 'rerank' : 'llm'
  const choices = [...new Set(!enforced && result && !result.error ? result.ids : (models ?? [])
    .filter(item => connection || !item.task || item.task === task)
    .map(item => (item.model ?? item.id ?? '').trim()).filter(Boolean))]
  const options = choices.map(id => <option value={id} key={id}>{id}</option>)
  const valid = validOrigin(baseUrl)
  const placeholder = provider ? '跟随旧版配置' : '选择或输入模型 ID'
  return (
    <>
      {connection ? !gatewayMode ? <p className="hint">无法读取网关策略，请刷新模块库。</p> : <>
        <div className="field">
          <label htmlFor={urlId}>接口地址</label>
          <input id={urlId} type="url" readOnly={enforced || legacyKey} value={baseUrl} placeholder="http://127.0.0.1:8531"
            onChange={e => { setShow(false); setField('base_url', e.target.value.trim()) }} />
          {!enforced && baseUrl && !valid && <div className="hint invalid">请填写 HTTP 或 HTTPS 根地址</div>}
        </div>
        <div className="field">
          <label htmlFor={secretId}>API 密钥 <small>{enforced ? '由宿主管理' : acceptsKeys ? settings ? '本次会话 · 刷新后清除' : '仅当前标签页' : '需要更新宿主'}</small></label>
          <div className="secret-field">
            <input id={secretId} type={show ? 'text' : 'password'} autoComplete="new-password" spellCheck={false}
              disabled={!acceptsKeys || !valid} placeholder={enforced ? '由宿主注入' : !acceptsKeys ? '当前宿主不支持临时密钥' : valid ? '输入临时密钥' : '请先填写地址'}
              value={enforced ? '' : sessionKey} onChange={e => onSessionKey(e.target.value)} />
            {!enforced && <button className="tool" aria-label={show ? '隐藏密钥' : '显示密钥'} aria-pressed={show}
              disabled={!sessionKey} onClick={() => setShow(!show)}><Icon name={show ? 'eyeOff' : 'eye'} /></button>}
          </div>
          {!enforced && legacyKey && <div className="hint invalid">更改地址前请移除旧明文密钥。
            <button className="btn" onClick={() => setField(config.api_key ? 'api_key' : 'check_api_key', undefined)}>移除旧密钥</button>
          </div>}
        </div>
        <div className="gateway-probe">
          <button className="btn" disabled={busy || (!enforced && !valid)} onClick={() => void detect()}>
            <Icon name="network" />{busy ? '检测中…' : '检测连接'}
          </button>
          <span role="status" className={result?.error ? 'invalid' : 'connected'}>
            {result ? result.error ?? '已连接 · ' + result.ids.length + ' 个模型' : settings && models?.length ? '可用模型 · ' + models.length : ''}
          </span>
        </div>
      </> : <div className="field">
        {provider ? <button className="provider-link" onClick={provider.open} title="定位网关配置">
          <Icon name="network" /><span>{provider.label}</span><Icon name="right" />
        </button> : <button className="provider-link" onClick={openGateway}>
          <Icon name="network" /><span>KEMO 网关</span><Icon name="gear" />
        </button>}
      </div>}
      {!probe && <div className="field">
        <label htmlFor="cfg-model">模型{provider && '覆盖'}</label>
        {gatewayMode !== 'development' || (!connection && choices.length > 0) ? <select id="cfg-model" disabled={!gatewayMode} value={model}
          onChange={e => setField('model', e.target.value || undefined)}>
          <option value="">{provider ? placeholder : '选择模型'}</option>
          {model && !choices.includes(model) && <option disabled value={model}>{model} · 不在目录中</option>}
          {options}
        </select> : <>
          <input type="text" id="cfg-model" list="gateway-models" value={model} autoComplete="off" placeholder={placeholder}
            onChange={e => setField('model', e.target.value || undefined)} />
          <datalist id="gateway-models">{options}</datalist>
        </>}
      </div>}
      {!probe && task === 'llm' && <div className="field">
        <label id="effort-label">思考程度</label>
        <div className="effort" role="group" aria-labelledby="effort-label">
          {Object.entries({ '': provider ? '跟随' : '默认', none: '关', low: '低', medium: '中', high: '高' })
            .map(([id, title]) => <button key={id} aria-pressed={(effort === 'default' ? '' : effort) === id}
              onClick={() => setField('reasoning_effort', id || undefined)}>{title}</button>)}
        </div>
      </div>}
    </>
  )
}
