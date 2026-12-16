import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps, type Position } from '@xyflow/react'
import { controlPath, type ControlBounds } from '../lib/controlPath'

/** 在目标端口前留出箭头空间，避免箭头被端口手柄与节点卡片覆盖。 */
const ARROW_GAP = 5

function shortenTarget(x: number, y: number, position: Position): { x: number; y: number } {
  if (position === 'left') return { x: x - ARROW_GAP, y }
  if (position === 'right') return { x: x + ARROW_GAP, y }
  if (position === 'top') return { x, y: y - ARROW_GAP }
  return { x, y: y + ARROW_GAP }
}

export function KemoEdge({
  id,
  selected,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  data,
}: EdgeProps) {
  const data_ = data as {
    port?: string; kind?: string; label?: string; loop?: number
    bounds?: ControlBounds
  } | undefined
  const control = data_?.kind === 'control'
  const warning = typeof data?.warning === 'string' ? data.warning : undefined
  const config = data_?.kind === 'config'
  const loop = typeof data_?.loop === 'number' && data_.loop > 0 ? data_.loop : undefined
  const baseLabel = control ? (data_?.label ? `${data_?.port} · ${data_?.label}` : data_?.port) : data_?.port
  const branch = control && data_?.port === 'route' && /^[ABC]$/.test(data_?.label ?? '')
  const label = branch ? data_?.label + (loop ? ' · 回环' : '') : loop ? `${baseLabel} · 回环 ≤${loop}` : baseLabel

  const target = shortenTarget(targetX, targetY, targetPosition)
  const route = control && data_?.bounds && sourcePosition === 'right' && targetPosition === 'bottom'
    ? controlPath({ source: { x: sourceX, y: sourceY }, target, ...data_.bounds, loop: !!loop })
    : undefined
  const [path, labelX, labelY] = route
    ? [route.path, route.labelX, route.labelY]
    : getBezierPath({ sourceX, sourceY, sourcePosition, targetX: target.x, targetY: target.y, targetPosition })

  return (
    <>
      {route && <path d={path} fill="none" stroke="var(--canvas)" strokeWidth={5} pointerEvents="none" />}
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={
          warning ? { stroke: 'var(--err)', strokeDasharray: '5 4', strokeWidth: 2 } : control
            ? { stroke: '#b45309', strokeDasharray: loop ? '7 5' : '4 5', strokeWidth: loop ? 1.9 : 1.6 }
            : config
              ? { stroke: '#6b7280', strokeDasharray: '2 3', strokeWidth: 1.4 }
              : undefined
        }
      />
      {label ? (
        <EdgeLabelRenderer>
          <div
            data-edge-id={id}
            title={warning ?? (loop ? '安全上限：' + loop + ' 次回环' : undefined)}
            data-invalid={warning ? 'true' : undefined}
            className={`edge-label nopan nodrag${selected ? ' selected' : ''}${control ? ' edge-label-control' : ''}${config ? ' edge-label-config' : ''}${loop ? ' edge-label-loop' : ''}`}
            style={{ transform: `translate(-50%, ${loop && route ? 'calc(-100% - 6px)' : '-50%'}) translate(${labelX}px, ${labelY}px)` }}
          >
            {warning ? '交付方式不符' : label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
}
