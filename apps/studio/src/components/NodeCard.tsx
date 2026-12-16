import { Handle, Position, useNodeConnections, type NodeProps } from '@xyflow/react'
import type { ConfigInputDefinition, ModuleInfo, PortDefinition } from '@kemo/client'
import type { StudioNodeData } from '../lib/flow'
import { ModuleIcon } from './Icon'
import { agentOptions, deliveryWarning, moduleKindLabel, portColor, timerRef, counterRef, joinRef } from '../lib/flow'

const CONFIG_COLOR = '#6b7280'

function PortRows({ ports, kind, source }: { ports: PortDefinition[]; kind: 'in' | 'out'; source?: StudioNodeData }) {
  return (
    <div className={`port-col ${kind === 'out' ? 'out' : ''}`}>
      {ports.map((port) => {
        const warning = source && deliveryWarning(source, port.id)
        return (
          <div className="port-row" key={port.id} aria-disabled={!!warning} title={warning ?? `${port.id} · ${port.data_type} · ${port.dimension ?? 'single'}`}>
            <Handle
              id={port.id}
              isConnectable={!warning}
              type={kind === 'out' ? 'source' : 'target'}
              position={kind === 'out' ? Position.Right : Position.Left}
              className={`port-${port.data_type}`}
              style={{ background: portColor(port) }}
            />
            <span className="port-name">{port.label ?? port.id}</span>
          </div>
        )
      })}
    </div>
  )
}

function ConfigRows({ inputs }: { inputs: ConfigInputDefinition[] }) {
  if (inputs.length === 0) return null
  return (
    <div className="port-col config-col">
      {inputs.map((input) => (
        <div
          className="port-row port-row-config"
          key={input.id}
          title={`${input.id} · ${input.module_type}${input.required ? ' · 必填' : ''}`}
        >
          <Handle id={input.id} type="target" position={Position.Left} className="kemo-config-handle" style={{ background: CONFIG_COLOR }} />
          <span className="port-name">
            {input.label ?? input.id}
            {input.required ? <em className="config-required">*</em> : null}
          </span>
        </div>
      ))}
    </div>
  )
}

export function NodeCard({ data, selected }: NodeProps) {
  const nodeData = data as StudioNodeData
  const module: ModuleInfo = nodeData.module
  const agents = agentOptions(module)
  const state = nodeData.state ?? 'idle'
  const inputs = module.inputs ?? []
  const outputs = module.outputs ?? []
  const linked = useNodeConnections({ handleType: 'target', handleId: 'model' })
  const configInputs = (module.config_inputs ?? []).filter(input =>
    input.id !== 'model' || !module.ref.startsWith('kemo.builtin.kemo-gateway/') || input.required || linked.length)
  const isConfigProvider = !module.implementation
  const control = (module.control ?? {}) as { emits?: string[]; accepts?: string[] }
  const { start = 3, end = 5 } = nodeData.config
  const controlEmits = module.ref === counterRef ? [
    { id: 'route:A', label: 'A · < ' + start },
    { id: 'route:B', label: 'B · ' + start + ' – ' + end },
    { id: 'route:C', label: 'C · > ' + end },
  ] : (control.emits ?? []).map(id => ({ id, label:
    module.ref === timerRef ? '触发' : module.ref === joinRef ? (id === 'release' ? '已满足' : '未满足') : id }))

  return (
    <div className={`node-card${selected ? ' selected' : ''} state-${state}`} data-node-state={state}>
      <div className="node-top">
        <span className={'node-type tone-' + module.module_type} title={moduleKindLabel(module)}><ModuleIcon type={module.module_type} moduleRef={module.ref} /></span>
        <span className="node-title" title={nodeData.label + ' · ' + module.ref}>{nodeData.label}</span>
        {module.ref === timerRef && <span className="agent-badge">{nodeData.config.enabled ? '已启用' : '关闭'}</span>}
        {agents && <span className="agent-badge">{String(nodeData.config.agent ?? agents.first)}</span>}
        <span title={state} aria-label={state} className={`node-state-dot ${state}`} />
      </div>

      <div className="node-ports">
        <div className="node-ports-in">
          <PortRows ports={inputs} kind="in" />
          <ConfigRows inputs={configInputs} />
        </div>
        <div className="node-ports-out">
          <PortRows ports={outputs} kind="out" source={nodeData} />
        </div>
      </div>

      {controlEmits.length > 0 && (
        <div className="node-control-hint" title={`控制信号：${controlEmits.map(signal => signal.label).join(', ')}`}>
          {controlEmits.map(({ id, label }) => (
            <div key={id} className="port-row">
              <span className="control-signal-tag">{label}</span>
              <Handle id={id} type="source" position={Position.Right} className="kemo-control-handle" />
            </div>
          ))}
        </div>
      )}
      {!isConfigProvider && <Handle id="control" type="target" position={Position.Bottom}
        className="kemo-control-handle" title="控制入口" style={{ left: 20 }} />}
    </div>
  )
}
