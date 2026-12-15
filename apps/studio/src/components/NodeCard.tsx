import { Handle, Position, type NodeProps } from '@xyflow/react'
import type { ConfigInputDefinition, ModuleInfo, PortDefinition } from '@kemo/client'
import type { StudioNodeData } from '../lib/flow'
import { moduleGlyph, moduleKindLabel, portColor } from '../lib/flow'

const CONFIG_COLOR = '#6b7280'

function PortRows({ ports, kind }: { ports: PortDefinition[]; kind: 'in' | 'out' }) {
  return (
    <div className={`port-col ${kind === 'out' ? 'out' : ''}`}>
      {ports.map((port) => (
        <div className="port-row" key={port.id} title={`${port.id} · ${port.data_type} · ${port.dimension ?? 'single'}`}>
          <span className="port-dot" style={{ color: portColor(port) }} />
          <span className="port-name">{port.label ?? port.id}</span>
        </div>
      ))}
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
          <span className="port-dot" style={{ color: CONFIG_COLOR }} />
          <span className="port-name">
            cfg · {input.label ?? input.id}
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
  const state = nodeData.state ?? 'idle'
  const inputs = module.inputs ?? []
  const outputs = module.outputs ?? []
  const configInputs = module.config_inputs ?? []
  const isConfigProvider = !module.implementation
  const control = (module.control ?? {}) as { emits?: string[]; accepts?: string[] }
  const controlEmits = Array.isArray(control.emits) ? control.emits : []

  return (
    <div className={`node-card${selected ? ' selected' : ''} state-${state}`} data-node-state={state}>
      <div className="node-top">
        <span className="node-type">{moduleKindLabel(module)}</span>
        <span className="node-title">{nodeData.label}</span>
        <span className={`node-state-dot ${state}`} />
      </div>

      <div className="node-ports">
        <div className="node-ports-in">
          <PortRows ports={inputs} kind="in" />
          <ConfigRows inputs={configInputs} />
        </div>
        <div className="node-ports-out">
          <PortRows ports={outputs} kind="out" />
        </div>

        {inputs.map((port, index) => (
          <Handle
            key={`in-${port.id}`}
            id={port.id}
            type="target"
            position={Position.Left}
            className={`port-${port.data_type}`}
            style={{
              top: `${34 + index * 21}px`,
              background: portColor(port),
            }}
          />
        ))}
        {configInputs.map((input, index) => (
          <Handle
            key={`cfg-${input.id}`}
            id={input.id}
            type="target"
            position={Position.Left}
            className="kemo-config-handle"
            style={{ top: `${34 + (inputs.length + index) * 21}px`, background: CONFIG_COLOR }}
          />
        ))}
        {outputs.map((port, index) => (
          <Handle
            key={`out-${port.id}`}
            id={port.id}
            type="source"
            position={Position.Right}
            className={`port-${port.data_type}`}
            style={{
              top: `${34 + index * 21}px`,
              background: portColor(port),
            }}
          />
        ))}

        {/* 控制门入口：执行节点都可被控制边门控；纯配置模块不参与调度。 */}
        {isConfigProvider ? null : (
          <Handle
            key="control-gate"
            id="control"
            type="target"
            position={Position.Bottom}
            className="kemo-control-handle"
            style={{ left: 20 }}
          />
        )}
        {controlEmits.map((signal, index) => (
          <Handle
            key={`ctrl-${signal}`}
            id={signal}
            type="source"
            position={Position.Right}
            className="kemo-control-handle kemo-control-source"
            style={{ top: `${34 + (outputs.length + index) * 21}px`, background: '#b45309' }}
          />
        ))}
      </div>

      <div className="node-bottom">
        <span className="config-hint">{moduleGlyph(module)}</span>
        <span>{module.package}</span>
      </div>
      {controlEmits.length > 0 ? (
        <div className="node-control-hint" title={`控制信号：${controlEmits.join(', ')}`}>
          {controlEmits.map((signal) => (
            <span key={signal} className="control-signal-tag">
              {signal}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}
