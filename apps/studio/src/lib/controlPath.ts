type Point = { x: number; y: number }

export type ControlBounds = {
  sourceBottom: number
  targetLeft: number
  targetRight: number
  lane: number
}

type ControlRoute = ControlBounds & { source: Point; target: Point; loop: boolean }

// 控制信号从右侧引出，最后一段始终向上进入节点底部。
// 圆角不超过相邻短边的一半，近距离拖动节点时也不会出现反折。
function rounded(points: Point[]) {
  const first = points[0]
  let path = `M ${first.x} ${first.y}`
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1]
    const radius = Math.min(16, Math.hypot(b.x - a.x, b.y - a.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2)
    const beforeX = b.x + Math.sign(a.x - b.x) * radius
    const beforeY = b.y + Math.sign(a.y - b.y) * radius
    const afterX = b.x + Math.sign(c.x - b.x) * radius
    const afterY = b.y + Math.sign(c.y - b.y) * radius
    path += ` L ${beforeX} ${beforeY} Q ${b.x} ${b.y} ${afterX} ${afterY}`
  }
  const last = points[points.length - 1]
  return `${path} L ${last.x} ${last.y}`
}

export function controlPath({ source, target, sourceBottom, targetLeft, targetRight, lane, loop }: ControlRoute) {
  const gap = targetLeft - source.x
  const forward = gap > 0
  if (gap >= 36 && !loop && source.y >= target.y + 24) {
    return {
      path: rounded([source, { x: target.x, y: source.y }, target]),
      labelX: (source.x + target.x) / 2,
      labelY: source.y,
    }
  }

  // 有列间空隙就从中间下行，否则从两张卡片的右侧绕出。
  const turn = forward ? source.x + Math.min(36 + lane * 14, gap / 2)
    : Math.max(source.x + (loop ? 36 : 14), targetRight + 18) + lane * 14
  const rail = forward && !loop ? Math.max(source.y + 32, target.y + 34)
    : Math.max(sourceBottom, target.y, source.y) + (loop ? 76 + lane * 38 : 36)
  const path = rounded([source, { x: turn, y: source.y }, { x: turn, y: rail }, { x: target.x, y: rail }, target])
  return { path, labelX: (turn + target.x) / 2, labelY: rail }
}
