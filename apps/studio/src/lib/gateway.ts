import { useCallback, useState } from 'react'
import type { ModelInfo } from '@kemo/client'
import type { Editor } from './editors'
import { gatewayConfig, validOrigin } from '../components/GatewayFields'

const storageKey = 'kemo.studio.gateway.origin'
const official = 'kemo.builtin.kemo-gateway/'

export function useWorkbenchGateway(defaultOrigin: string) {
  const [address, setAddress] = useState<string | null>(() => {
    try { return localStorage.getItem(storageKey) } catch { return null }
  })
  const [key, setKey] = useState('')
  const [catalog, setCatalog] = useState<ModelInfo[] | null>(null)
  const origin = address ?? defaultOrigin
  const changeAddress = (value: string) => {
    setAddress(value)
    setKey('')
    setCatalog(null)
    try {
      if (validOrigin(value)) localStorage.setItem(storageKey, value)
      else localStorage.removeItem(storageKey)
    } catch { /* 隐私模式仅用于当前会话 */ }
  }
  const changeKey = (value: string) => {
    setKey(value)
    setCatalog(null)
  }
  // 只在用户发起运行/恢复时调用。旧图未启用工作台连接时仍沿用原来的提供方。
  const connection = useCallback(() => {
    if (!validOrigin(origin)) throw new Error('请在工作台设置中填写有效的网关地址')
    return { base_url: origin, api_key: key }
  }, [origin, key])
  return { origin, changeAddress, key, changeKey, catalog, setCatalog, connection }
}

export function needsGateway(tab: Editor) {
  return tab.nodes.some(n => n.data.module.ref.startsWith(official) && !n.data.config.base_url &&
    !tab.edges.some(e => e.target === n.id && e.targetHandle === 'model'))
}

// 只折叠无额外语义的旧配置节点；模型与推理参数保留节点优先级，凭据绝不复制到文档。
export function inlineGateway(tab: Editor, id: string, origin: string) {
  const source = tab.nodes.find(n => n.id === id)
  if (source?.data.module.ref !== gatewayConfig || tab.details.shared_config?.[gatewayConfig]) return
  const cfg = source.data.config
  if (Object.keys(cfg).some(k => !['base_url', 'model', 'reasoning_effort'].includes(k))) return
  if (cfg.base_url && (!validOrigin(String(cfg.base_url)) || !validOrigin(origin) ||
    new URL(String(cfg.base_url)).origin !== new URL(origin).origin)) return
  const links = tab.edges.filter(e => e.source === id || e.target === id)
  if (!links.length || links.some(e => e.source !== id || e.targetHandle !== 'model' || e.data?.kind !== 'config' ||
    !tab.nodes.find(n => n.id === e.target)?.data.module.ref.startsWith(official))) return
  const targets = new Set(links.map(e => e.target))
  if (tab.edges.some(e => targets.has(e.target) && e.targetHandle === 'model' && e.source !== id)) return
  return {
    edges: tab.edges.filter(e => e.source !== id),
    nodes: tab.nodes.filter(n => n.id !== id).map(n => {
      if (!targets.has(n.id)) return n
      const config = { ...n.data.config }
      if (!String(config.model ?? '').trim() && cfg.model) config.model = cfg.model
      if (n.data.module.ref === official + 'gateway_chat' && cfg.reasoning_effort) config.reasoning_effort ??= cfg.reasoning_effort
      return { ...n, data: { ...n.data, config } }
    }),
  }
}
