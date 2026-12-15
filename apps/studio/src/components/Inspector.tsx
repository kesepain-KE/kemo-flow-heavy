import { useMemo, useState } from 'react'
import type { ModelInfo, ModelProbeResult, ModuleInfo, PortDefinition, RuntimeEvent } from '@kemo/client'
import { describePort, portColor } from '../lib/flow'
import { UiMountFrame, type BridgeActionHandler, type BridgeInteractionDecisionHandler } from './UiMountFrame'

interface SharedConfigProvider {
  nodeId: string
  ref: string
  label: string
}

interface InspectorProps {
  module: ModuleInfo | null
  nodeId?: string | null
  label: string
  config: Record<string, unknown>
  sharedConfig: Record<string, Record<string, unknown>>
  providers: SharedConfigProvider[]
  /** 已注册模型（开发模式来自注册包；独占模式来自 KEMO Gateway 实时目录）。 */
  models?: ModelInfo[] | null
  /** 独占模式（KEMO_GATEWAY_ONLY）：地址与密钥由宿主注入，节点不可编辑。 */
  gatewayMode?: boolean
  onChangeLabel: (label: string) => void
  onChangeConfig: (config: Record<string, unknown>) => void
  onChangeSharedConfig: (ref: string, value: Record<string, unknown>) => void
  /** 通过注册包 API 适配器探测模型端点（api_config 节点「检测连接」）。 */
  onProbeModel?: (config: Record<string, unknown>) => Promise<ModelProbeResult>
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
    <div className="inspect-section">
      <div className="inspect-label">工作流共享配置</div>
      <p className="hint">覆盖配置模块的注册默认值；该节点自身的局部配置优先。</p>
      {providers.map((provider) => {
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
    </div>
  )
}

export function Inspector({
  module,
  nodeId,
  label,
  config,
  sharedConfig,
  providers,
  models,
  gatewayMode,
  onChangeLabel,
  onChangeConfig,
  onChangeSharedConfig,
  onProbeModel,
  onDelete,
  bridgeEvents,
  runState,
  onBridgeAction,
  onBridgeInteractionDecision,
}: InspectorProps) {
  const [rawMode, setRawMode] = useState(false)
  const [rawDraft, setRawDraft] = useState('')
  const [rawError, setRawError] = useState<string | null>(null)
  const [probeBusy, setProbeBusy] = useState(false)
  const [probeText, setProbeText] = useState<string | null>(null)
  const [probeOk, setProbeOk] = useState<boolean | null>(null)

  const declarative = useMemo(() => {
    const mounts = (module?.ui ?? []).filter((mount) => mount.kind === 'declarative' && mount.schema)
    const properties: Record<string, SchemaProperty> = {}
    for (const mount of mounts) {
      const schema = mount.schema as { properties?: Record<string, SchemaProperty> }
      Object.assign(properties, schema.properties ?? {})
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

  if (!module) {
    return (
      <aside className="inspector">
        <div className="panel-head">
          <span className="panel-title">检查器</span>
        </div>
        <div className="inspector-scroll">
          <SharedConfigSection
            providers={providers}
            sharedConfig={sharedConfig}
            onChange={onChangeSharedConfig}
          />
          <div className="inspector-empty">
            选择画布中的节点，
            <br />
            查看模块契约与运行时配置。
          </div>
        </div>
      </aside>
    )
  }

  const setField = (key: string, value: unknown) => {
    onChangeConfig({ ...config, [key]: value })
  }

  const moduleIsApiConfig = module.module_type === 'api_config'
  const canProbe =
    typeof onProbeModel === 'function' &&
    typeof config.base_url === 'string' &&
    config.base_url.trim().length > 0

  const runProbe = async () => {
    if (!onProbeModel) return
    setProbeBusy(true)
    setProbeText(null)
    setProbeOk(null)
    try {
      const result = await onProbeModel(config)
      if (!result.ok) {
        setProbeOk(false)
        setProbeText(`探活失败：${result.error?.message ?? '未知错误'}`)
        return
      }
      const payload = (result.result ?? {}) as Record<string, unknown>
      const reachable = payload.reachable !== false
      const modelCount = Array.isArray(payload.models) ? payload.models.length : 0
      const latency =
        typeof payload.latency_ms === 'number'
          ? payload.latency_ms
          : typeof result.latency_ms === 'number'
            ? result.latency_ms
            : null
      setProbeOk(reachable)
      setProbeText(
        reachable
          ? `端点可达 · 发现 ${modelCount} 个模型${latency === null ? '' : ` · ${latency}ms`}`
          : `端点不可达：${String(payload.error ?? '连接失败')}`,
      )
    } catch (error) {
      setProbeOk(false)
      setProbeText(`探活失败：${error instanceof Error ? error.message : '未知错误'}`)
    } finally {
      setProbeBusy(false)
    }
  }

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

  return (
    <aside className="inspector">
      <div className="panel-head">
        <span className="panel-title">检查器</span>
        <button className="icon-btn" title="删除节点" onClick={onDelete}>
          ✕
        </button>
      </div>

      <div className="inspector-scroll">
        <SharedConfigSection
          providers={providers}
          sharedConfig={sharedConfig}
          onChange={onChangeSharedConfig}
        />
        <div className="inspect-section">
          <div className="inspect-label">节点</div>
          <div className="field">
            <label htmlFor="node-label">显示名称</label>
            <input
              id="node-label"
              type="text"
              value={label}
              onChange={(event) => onChangeLabel(event.target.value)}
            />
          </div>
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
        </div>

        <div className="inspect-section">
          <div className="inspect-label">
            运行时配置
            <button
              className="icon-btn"
              style={{ width: 20, height: 20, fontSize: 10 }}
              title={rawMode ? '字段编辑' : 'JSON 编辑'}
              onClick={() => (rawMode ? setRawMode(false) : openRaw())}
            >
              {rawMode ? '≡' : '{}'}
            </button>
          </div>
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
            Object.entries(declarative).map(([key, property]) => {
              const value = config[key]
              const widget = property['x-ui-widget']
              const inputId = `cfg-${key}`
              return (
                <div className="field" key={key}>
                  <label htmlFor={inputId}>{property.title ?? key}</label>
                  {property.type === 'boolean' ? (
                    <select
                      id={inputId}
                      value={value === true ? 'true' : 'false'}
                      onChange={(event) => setField(key, event.target.value === 'true')}
                    >
                      <option value="false">false</option>
                      <option value="true">true</option>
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
                      type="number"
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
                      value={typeof value === 'string' || typeof value === 'number' ? String(value) : ''}
                      onChange={(event) => setField(key, event.target.value)}
                    />
                  )}
                  {property.description ? <div className="hint">{property.description}</div> : null}
                </div>
              )
            })
          ) : (
            <>
              <div className="hint">该模块没有声明式配置面板，直接编辑 JSON。</div>
              <button className="btn" style={{ width: '100%', justifyContent: 'center', marginTop: 6 }} onClick={openRaw}>
                打开 JSON 配置
              </button>
            </>
          )}
        </div>

        {moduleIsApiConfig && onProbeModel ? (
          <div className="inspect-section">
            <div className="inspect-label">模型连接</div>
            <p className="hint">
              {gatewayMode
                ? '独占模式：探测由宿主使用官方 KEMO Gateway 适配器与宿主密钥执行；节点不携带地址或密钥。'
                : '通过注册包提供的 API 适配器探测端点；协议翻译不进入核心框架。'}
            </p>
            <button
              className="btn"
              style={{ width: '100%', justifyContent: 'center', marginTop: 6 }}
              disabled={!canProbe || probeBusy}
              onClick={() => void runProbe()}
            >
              {probeBusy ? '检测中…' : '检测连接'}
            </button>
            {probeText ? (
              <div
                className="hint"
                style={{ marginTop: 8, color: probeOk ? 'var(--ok, #16a34a)' : 'var(--err)' }}
              >
                {probeText}
              </div>
            ) : null}
          </div>
        ) : null}

        {componentMounts.map((mount, index) => (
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
        ))}

        <PortSection title="输入端口" ports={module.inputs ?? []} />
        <PortSection title="输出端口" ports={module.outputs ?? []} />
      </div>
    </aside>
  )
}
