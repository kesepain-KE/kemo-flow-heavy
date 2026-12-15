import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps, type Position } from '@xyflow/react'

/** 在目标端口前留出箭头空间，避免箭头被端口手柄与节点卡片覆盖。 */
const ARROW_GAP = 10

function shortenTarget(x: number, y: number, position: Position): { x: number; y: number } {
  if (position === 'left') return { x: x - ARROW_GAP, y }
  if (position === 'right') return { x: x + ARROW_GAP, y }
  if (position === 'top') return { x, y: y - ARROW_GAP }
  return { x, y: y + ARROW_GAP }
}

export function KemoEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  data,
}: EdgeProps) {
  const data_ = data as { port?: string; kind?: string; label?: string; loop?: number } | undefined
  const control = data_?.kind === 'control'
  const config = data_?.kind === 'config'
  const loop = typeof data_?.loop === 'number' && data_.loop > 0 ? data_.loop : undefined
  const baseLabel = control ? (data_?.label ? `${data_?.port} · ${data_?.label}` : data_?.port) : data_?.port
  const label = loop ? `${baseLabel} · 回环 ≤${loop}` : baseLabel

  // 回环边：绕到节点下方再折回目标底部门控手柄，避免贝塞尔曲线从节点后方穿过而看起来断开。
  const loopGap = Math.max(sourceY, targetY) + 48
  const loopPath = `M ${sourceX} ${sourceY} C ${sourceX + 36} ${sourceY} ${sourceX + 36} ${loopGap} ${
    sourceX + 72
  } ${loopGap} L ${targetX - 72} ${loopGap} C ${targetX - 36} ${loopGap} ${targetX - 36} ${targetY} ${targetX} ${targetY}`
  const target = shortenTarget(targetX, targetY, targetPosition)
  const [bezierPath, bezierLabelX, bezierLabelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX: target.x,
    targetY: target.y,
    targetPosition,
  })
  const path = loop ? loopPath : bezierPath
  const labelX = loop ? (sourceX + targetX) / 2 : bezierLabelX
  const labelY = loop ? loopGap - 10 : bezierLabelY

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={
          control
            ? { stroke: '#b45309', strokeDasharray: '5 4', strokeWidth: loop ? 2.2 : 1.6 }
            : config
              ? { stroke: '#6b7280', strokeDasharray: '2 3', strokeWidth: 1.4 }
              : undefined
        }
      />
      {label ? (
        <EdgeLabelRenderer>
          <div
            className={`edge-label${control ? ' edge-label-control' : ''}${config ? ' edge-label-config' : ''}${loop ? ' edge-label-loop' : ''}`}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
}
