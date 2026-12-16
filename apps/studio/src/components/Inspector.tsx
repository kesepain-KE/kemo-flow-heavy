import { useMemo, useState, type ReactNode } from 'react'
import { Icon, ModuleIcon } from './Icon'
import { GatewayFields, gatewayConfig, isGateway, type GatewayProps } from './GatewayFields'
import type { ModuleInfo, PortDefinition, RuntimeEvent } from '@kemo/client'
import { agentOptions, deliveryMode, describePort, portColor, counterRef, timerRef, joinRef } from '../lib/flow'
import { UiMountFrame, type BridgeActionHandler, type BridgeInteractionDecisionHandler } from './UiMountFrame'

interface SharedConfigProvider {
  nodeId: string
  ref: string
  label: string
}

interface InspectorProps extends GatewayProps {
  overview: ReactNode
  nodeTools?: ReactNode
  onClose: () => void
  module: ModuleInfo | null
  nodeId?: string | null
  label: string
  config: Record<string, unknown>
  sharedConfig: Record<string, Record<string, unknown>>
  providers: SharedConfigProvider[]
  onChangeLabel: (label: string) => void
  onChangeConfig: (config: Record<string, unknown>) => void
  onChangeSharedConfig: (ref: string, value: Record<string, unknown>) => void
  onDelete: () => void
  bridgeEvents: RuntimeEvent[]
  runState: string | null
  onBridgeAction: BridgeActionHandler
  onBridgeInteractionDecision?: BridgeInteractionDecisionHandler
}

interface SchemaProperty {
  type?: string
  title?: string
  description?: string
  minimum?: number
  maximum?: number
  default?: unknown
  enum?: unknown[]
  'x-ui-widget'?: string
}

function PortSection({ title, ports }: { title: string; ports: PortDefinition[] }) {
  if (ports.length === 0) return null
  return (
    <div className="inspect-section">
      <div className="inspect-label">{title}</div>
      <div className="port-list">
        {ports.map((port) => (
          <div className="port-item" key={port.id}>
            <span className="dot" style={{ background: portColor(port) }} />
            <span>{port.label ?? port.id}</span>
            <span className="ref">{describePort(port)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function SharedConfigSection({
  providers,
  sharedConfig,
  onChange,
}: {
  providers: SharedConfigProvider[]
  sharedConfig: Record<string, Record<string, unknown>>
  onChange: (ref: string, value: Record<string, unknown>) => void
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  if (providers.length === 0) return null
  return (
    <details className="inspect-section shared-config">
      <summary title="节点局部配置优先">共享配置 · 高级</summary>
      {Array.from(new Map(providers.map(p => [p.ref, p])).values()).map((provider) => {
        const value = sharedConfig[provider.ref] ?? {}
        const draft = drafts[provider.ref] ?? JSON.stringify(value, null, 2)
        const error = errors[provider.ref]
        return (
          <div className="shared-config-item" key={provider.ref}>
            <div className="shared-config-head">
              <span>{provider.label}</span>
              <code>{provider.ref}</code>
            </div>
            <textarea
              className="json-editor shared-config-editor"
              value={draft}
              spellCheck={false}
              placeholder="{}"
              onChange={(event) => {
                const text = event.target.value
                setDrafts((current) => ({ ...current, [provider.ref]: text }))
                try {
                  const parsed = JSON.parse(text) as unknown
                  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                    throw new Error('共享配置必须是 JSON 对象')
                  }
                  if (isGateway(provider.ref) && ('api_key' in parsed || 'check_api_key' in parsed)) {
                    throw new Error('请在网关节点输入临时密钥')
                  }
                  setErrors((current) => ({ ...current, [provider.ref]: '' }))
                  onChange(provider.ref, parsed as Record<string, unknown>)
                } catch (parseError) {
                  setErrors((current) => ({
                    ...current,
                    [provider.ref]: (parseError as Error).message,
                  }))
                }
              }}
            />
            {error ? (
              <div className="hint" style={{ color: 'var(--err)' }}>
                {error}
              </div>
            ) : null}
          </div>
        )
      })}
    </details>
  )
}

export function Inspector({
  overview,
  nodeTools,
  onClose,
  module,
  nodeId,
  label,
  config,
  sharedConfig,
  providers,
  models,
  onChangeLabel,
  onChangeConfig,
  onChangeSharedConfig,
  onDelete,
  bridgeEvents,
  runState,
  onBridgeAction,
  onBridgeInteractionDecision,
  ...gateway
}: InspectorProps) {
  const [rawMode, setRawMode] = useState(false)
  const [rawDraft, setRawDraft] = useState('')
  const [rawError, setRawError] = useState<string | null>(null)
  const declarative = useMemo(() => {
    const mounts = (module?.ui ?? []).filter((mount) => mount.kind === 'declarative' && mount.schema)
    const properties: Record<string, SchemaProperty> = {}
    for (const mount of mounts) {
      const schema = mount.schema as { properties?: Record<string, SchemaProperty> }
      Object.assign(properties, schema.properties ?? {})
    }
    if (module && isGateway(module.ref)) {
      for (const key of ['base_url', 'api_key', 'model', 'reasoning_effort']) delete properties[key]
      if (module.ref === gatewayConfig) delete properties.temperature
      if (module.ref.endsWith('/gateway_agent')) delete properties.tools
    }
    return properties
  }, [module])

  const componentMounts = useMemo(
    () =>
      (module?.ui ?? []).filter(
        (mount) =>
          mount.mount === 'inspector' &&
          mount.kind === 'component' &&
          typeof mount.entry === 'string' &&
          mount.entry.length > 0,
      ),
    [module],
  )

  const header = (
    <div className="panel-head">
      <span className="panel-title"><Icon name="settings" size={15} />{module ? '节点配置' : '工作流'}</span>
      {module && <button className="tool remove-node" title="删除节点" aria-label="删除节点" onClick={onDelete}><Icon name="trash" /></button>}
      <button className="tool" title="收起检查器" aria-label="收起检查器" onClick={onClose}><Icon name="close" /></button>
    </div>
  )
  if (!module) {
    return (
      <aside className="inspector">
        {header}
        <div className="inspector-scroll">
          {overview}
          <SharedConfigSection
            providers={providers}
            sharedConfig={sharedConfig}
            onChange={onChangeSharedConfig}
          />
        </div>
      </aside>
    )
  }

  const setField = (key: string, value: unknown) => {
    onChangeConfig({ ...config, [key]: value })
  }

  const gatewayNode = isGateway(module.ref)
  const agents = agentOptions(module)
  const agent = String(config.agent ?? agents?.first ?? '')
  const hasDelivery = module.ref === 'kemo.builtin.kemo-gateway/gateway_agent' && !!declarative.delivery
  const delivery = deliveryMode(config)

  const openRaw = () => {
    setRawDraft(JSON.stringify(config, null, 2))
    setRawError(null)
    setRawMode(true)
  }

  const applyRaw = (text: string) => {
    setRawDraft(text)
    try {
      const parsed = JSON.parse(text) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('配置必须是 JSON 对象')
      }
      setRawError(null)
      onChangeConfig(parsed as Record<string, unknown>)
    } catch (error) {
      setRawError((error as Error).message)
    }
  }

  const customFields = componentMounts.map((mount, index) => (
    <UiMountFrame
      key={`${mount.entry}-${index}`}
      module={module}
      mount={mount}
      nodeId={nodeId}
      config={config}
      onChangeConfig={onChangeConfig}
      events={bridgeEvents}
      runState={runState}
      onAction={onBridgeAction}
      onInteractionDecision={onBridgeInteractionDecision}
    />
  ))

  return (
    <aside className="inspector">
      {header}
      <div className="inspector-scroll">
        <section className="inspect-section">
          <div className="node-identity" title={module.display.description ?? module.ref}>
            <span className={'module-glyph tone-' + module.module_type}><ModuleIcon type={module.module_type} moduleRef={module.ref} /></span>
            <input id="node-label" aria-label="显示名称" placeholder={module.display.name} value={label}
              onChange={event => onChangeLabel(event.target.value)} />
            <label htmlFor="node-label" title="重命名"><Icon name="edit" size={14} /></label>
          </div>
          {!agents && module.module_type !== 'output' && nodeTools}
          {module.ref === counterRef && <p className="hint">将 A 或 B 接回上游的橙色入口即可循环。C 只用于退出，最多回环 20 次。</p>}
          {module.ref === joinRef && <p className="hint">三路都满足才输出 D。留空表示非空，填写后按文本匹配。</p>}
          {module.ref === timerRef && <p className="hint">启用并保存后，宿主会定时运行整张图。手动运行不等待，上一轮未结束时跳过。</p>}
          {agents && <div className="field">
            <label htmlFor="cfg-agent">智能体</label>
            <select id="cfg-agent" value={agent} onChange={e => setField('agent', e.target.value)}>
              {!agents.names.includes(agent) && <option value={agent} disabled>{agent} · 不可用</option>}
              {agents.names.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </div>}
          {module.ref === 'kemo.builtin.kemo-gateway/gateway_agent' && (
            <div className="hint">
              {config.tools === false ? <>旧节点仅处理文本。<button className="btn" onClick={() => setField('tools', undefined)}>恢复原生工具</button></>
                : '原生工具 · 运行时授权 · 独立工作目录'}
            </div>
          )}
          {gatewayNode && <GatewayFields {...gateway} moduleRef={module.ref} models={models} config={config} setField={setField} />}
          {!gatewayNode && (!nodeTools || Object.keys(declarative).length > 0) && <div className="inspect-label">
            参数
            <button className="tool" title={rawMode ? '字段编辑' : 'JSON 编辑'} aria-pressed={rawMode}
              onClick={() => rawMode ? setRawMode(false) : openRaw()}><Icon name="script" /></button>
          </div>}
          {rawMode ? (
            <>
              <textarea
                className="json-editor"
                value={rawDraft}
                onChange={(event) => applyRaw(event.target.value)}
                spellCheck={false}
              />
              {rawError ? <div className="hint" style={{ color: 'var(--err)' }}>{rawError}</div> : null}
            </>
          ) : Object.keys(declarative).length > 0 ? (
            <details className="parameters" open={!gatewayNode || !!agents}>
              <summary hidden={!gatewayNode || !!agents}>更多参数</summary>
              {Object.entries(declarative).map(([key, property]) => {
                if (module.ref === timerRef) {
                  const mode = config.mode ?? 'daily'
                  if (key === 'mode') return <div className="field" key={key}>
                    <label htmlFor="cfg-mode">触发方式</label>
                    <select id="cfg-mode" value={String(mode)} onChange={e => setField(key, e.target.value)}>
                      <option value="daily">每天</option><option value="interval">固定间隔</option><option value="once">仅一次</option>
                    </select>
                  </div>
                  if (key === 'minutes' && mode !== 'interval') return null
                  if (key === 'time' || key === 'at') {
                    const once = key === 'at'
                    if (mode !== (once ? 'once' : 'daily')) return null
                    const date = new Date(String(config.at ?? ''))
                    const local = Number.isFinite(date.getTime()) ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19) : ''
                    return <div className="field" key={key}>
                      <label htmlFor={'cfg-' + key}>{property.title}</label>
                      <input id={'cfg-' + key} type={once ? 'datetime-local' : 'time'} step={once ? 1 : 60}
                        value={once ? local : String(config.time ?? '09:00')}
                        onChange={e => setField(key, once && e.target.value ? new Date(e.target.value).toISOString() : e.target.value)} />
                    </div>
                  }
                }
                if (hasDelivery && key === 'delivery') {
                  if (config.tools === false) return null
                  return (
                    <div className="field" key={key}>
                      <label htmlFor="cfg-delivery">交付方式</label>
                      <select id="cfg-delivery" value={delivery} onChange={event => setField('delivery', event.target.value)}>
                        <option value="auto">自动收集</option>
                        <option value="named">指定文件</option>
                        <option value="text">仅文本</option>
                      </select>
                      {delivery === 'auto' && <span className="hint">连接「交付文件组」后，至少需交付一份文件。</span>}
                    </div>
                  )
                }
                if (hasDelivery && key === 'output_file') {
                  if (delivery !== 'named' || config.tools === false) return null
                  return (
                    <div className="field" key={key}>
                      <label htmlFor="cfg-output_file">交付文件名</label>
                      <input id="cfg-output_file" type="text" value={String(config.output_file ?? '')}
                        placeholder="例如：工具调研 或 工具调研.md"
                        onChange={event => setField('output_file', event.target.value)} />
                      <span className="hint">可省略后缀，匹配多个文件时由你选择。</span>
                    </div>
                  )
                }
                const value = config[key]
                const widget = property['x-ui-widget']
                const inputId = `cfg-${key}`
                return (
                  <div className="field" key={key}>
                    <label htmlFor={inputId} title={property.description}>{property.title ?? key}</label>
                    {property.type === 'boolean' ? (
                      <select
                        id={inputId}
                        value={(value ?? property.default) === true ? 'true' : 'false'}
                        onChange={(event) => setField(key, event.target.value === 'true')}
                      >
                        <option value="false">关</option>
                        <option value="true">开</option>
                      </select>
                    ) : property.enum ? (
                      <select
                        id={inputId}
                        value={String(value ?? '')}
                        onChange={(event) => setField(key, event.target.value)}
                      >
                        <option value="">（未设置）</option>
                        {property.enum.map((option) => (
                          <option key={String(option)} value={String(option)}>
                            {String(option)}
                          </option>
                        ))}
                      </select>
                    ) : property.type === 'number' || property.type === 'integer' ? (
                      <input
                        id={inputId}
                        type="number" min={property.minimum} max={property.maximum} step={property.type === 'integer' ? 1 : 'any'}
                        value={typeof value === 'number' ? value : ''}
                        onChange={(event) =>
                          setField(key, event.target.value === '' ? undefined : Number(event.target.value))
                        }
                      />
                    ) : widget === 'model-select' ? (
                      <select
                        id={inputId}
                        value={typeof value === 'string' ? value : ''}
                        onChange={(event) => setField(key, event.target.value || undefined)}
                      >
                        <option value="">（默认 / 未设置）</option>
                        {(models ?? []).filter((model) => !model.task || model.task === 'llm').map((model) => {
                          const modelId = (model.model ?? model.id ?? '').trim()
                          const provider = (model.provider ?? model.provider_id ?? '').trim()
                          if (!modelId) return null
                          return (
                            <option key={`${provider}:${modelId}`} value={modelId}>
                              {modelId}
                              {provider ? ` · ${provider}` : ''}
                            </option>
                          )
                        })}
                      </select>
                    ) : widget === 'textarea' ? (
                      <textarea
                        id={inputId}
                        value={typeof value === 'string' ? value : ''}
                        onChange={(event) => setField(key, event.target.value)}
                      />
                    ) : (
                      <input
                        id={inputId}
                        type="text"
                        placeholder={module.ref === joinRef ? '非空' : key === 'file_name' ? '沿用交付文件名或「文本报告」' : undefined}
                        value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
                        onChange={(event) => setField(key, event.target.value)}
                      />
                    )}
                  </div>
                )
              })}
            </details>
          ) : !gatewayNode && !nodeTools && !componentMounts.length ? <div className="hint">无预设参数</div> : null}
        </section>

        {(agents || module.module_type === 'output') && nodeTools}
        {customFields.length > 0 && Object.keys(declarative).length > 0 ? (
          <details className="inspect-section custom-fields">
            <summary>模块编辑器</summary>
            {customFields}
          </details>
        ) : customFields}

        <details className="inspect-section module-details">
          <summary>模块与端口</summary>
          <dl className="kv">
            <dt>模块引用</dt>
            <dd>{module.ref}</dd>
            <dt>包 / 版本</dt>
            <dd>
              {module.package}@{module.version}
            </dd>
            <dt>模块类型</dt>
            <dd>{module.module_type}</dd>
            <dt>执行器</dt>
            <dd>{String((module.implementation as { executor?: string } | null)?.executor ?? '—')}</dd>
          </dl>
          {module.display.description ? (
            <p className="hint" style={{ marginTop: 8 }}>
              {module.display.description}
            </p>
          ) : null}
          <PortSection title="输入端口" ports={module.inputs ?? []} />
          <PortSection title="输出端口" ports={module.outputs ?? []} />
        </details>
        {overview}
        <SharedConfigSection providers={providers} sharedConfig={sharedConfig} onChange={onChangeSharedConfig} />
      </div>
    </aside>
  )
}
