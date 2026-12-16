import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RuntimeEvent } from '@kemo/client'
import { formatTime } from '../lib/flow'
import { terminalHistory, type Screen, type Segment } from '../lib/terminalHistory'

export function hasScreenData(event: RuntimeEvent) {
  const data = event.payload.data as Screen | undefined
  return isScreen(event) && Array.isArray(data?.lines) && data.lines.every(line =>
    Array.isArray(line) && line.every(run => Array.isArray(run) && typeof run[0] === 'string'))
}

export function isScreen(event: RuntimeEvent) {
  return event.type === 'node.log' && (event.payload.data as { kind?: string } | undefined)?.kind === 'agent.terminal'
}

const palette = [
  '#17191c', '#ef7977', '#8dcc89', '#ebc574', '#79a9ed', '#cf97e8', '#68c8cc', '#d9dce2',
  '#9399a3', '#ff9290', '#a7df9d', '#f3d88f', '#9dc3ff', '#e8b2fa', '#9de0e4', '#ffffff',
]

function color(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffff + 256) return undefined
  if (n < 16) return palette[n]
  if (n >= 256) return '#' + (n - 256).toString(16).padStart(6, '0')
  if (n >= 232) return 'rgb(' + [1, 1, 1].map(() => 8 + (n - 232) * 10).join(',') + ')'
  const channels = [36, 6, 1].map(divisor => Math.floor((n - 16) / divisor) % 6)
  return 'rgb(' + channels.map(c => c ? 55 + c * 40 : 0).join(',') + ')'
}

function segment(run: Segment, index: number) {
  if (!Array.isArray(run) || typeof run[0] !== 'string') return null
  const [text, fg, bg, flags] = run
  return <span key={index} style={{
    color: flags & 4 ? color(bg) ?? '#151619' : color(fg),
    backgroundColor: flags & 4 ? color(fg) ?? '#e6e6e6' : color(bg),
    fontWeight: flags & 1 ? 700 : undefined,
    opacity: flags & 2 ? 0.74 : undefined,
  }}>{text}</span>
}

const Row = memo(function Row({ line }: { line: Segment[] }) {
  return <div>{line.map(segment)}</div>
})

export function TerminalScreen({ frames, follow, pause, agent }: {
  frames: RuntimeEvent[]
  follow: boolean
  pause: () => void
  agent?: string
}) {
  const history = useMemo(() => terminalHistory(frames.map(e => e.payload.data as Screen)), [frames])
  const end = frames.length - 1
  const pane = useRef<HTMLPreElement>(null)
  // 滚轮只暂停自动定位，仍接收后续输出；只有手动拖动时间条才锁定历史画面。
  const [position, setPosition] = useState<number | null>(null)
  useLayoutEffect(() => {
    if (follow) setPosition(null)
    else if (position !== null) {
      const body = pane.current?.closest<HTMLElement>('.console-body')
      if (body) body.scrollTop = body.scrollHeight
    }
  }, [follow, position])
  const index = follow || position === null ? end : Math.min(position, end)
  const event = frames[index]
  const frame = event.payload.data as Screen
  const rows = history.rows.slice(0, history.offsets[index]).concat(frame.lines)
  return <>
    <div className="screen-info">
      <span>{agent} · {frame.mode === 'pty' ? '原生终端' : 'CLI 输出'} · 只读</span>
      {end > 0 && <input aria-label="回看终端画面" type="range" min={0} max={end} value={index}
        onChange={e => { pause(); setPosition(Number(e.target.value)) }} />}
      <time>{formatTime(event.ts)}</time>
    </div>
    <pre ref={pane} className="terminal-screen" aria-label="智能体终端画面" tabIndex={0} data-mode={frame.mode}>
      {rows.map((line, i) => <Row key={i} line={line} />)}
    </pre>
  </>
}
