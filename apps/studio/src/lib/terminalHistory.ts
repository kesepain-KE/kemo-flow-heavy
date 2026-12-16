export type Segment = [text: string, foreground: number, background: number, flags: number]
export type Screen = { mode: 'pipe' | 'pty'; lines: Segment[][] }

function text(line: Segment[]) {
  return line.map(run => run[0]).join('').trimEnd()
}

// TUI 会原地重绘进度、输入区和状态栏。只有从顶部滚出画面的行才进入历史。
function displaced(previous: string[], current: string[], mode: Screen['mode']) {
  const start = current.findIndex(line => line.trim())
  if (start < 0) return 0
  let best = 0
  let matches = 0
  for (let offset = 0; offset + start < previous.length; offset++) {
    if (previous[offset + start] !== current[start]) continue
    let count = 0
    for (let i = start; i < current.length && previous[offset + i] === current[i]; i++) {
      if (current[i].trim()) count++
    }
    if (count > matches) {
      best = offset
      matches = count
    }
  }
  if (matches) return best

  // 首行本身也可能在重绘（例如启动图标、逐字输出）。
  const old = previous[start]
  if (old && (old.startsWith(current[start]) || current[start].startsWith(old))) return 0
  if (mode === 'pipe') return previous.length
  if (current.slice(start + 1, start + 6).some((line, i) => line.trim() && previous[start + 1 + i] === line)) return 0

  // 两次采样间整屏换页：保留旧内容，去掉底部输入框及其状态提示。
  const bar = previous.findIndex((line, i) => i >= previous.length - 6 && /^[─━]{2}/.test(line.trim()))
  let end = bar < 0 ? previous.length : bar
  while (end > 0 && !previous[end - 1].trim()) end--
  return end
}

export function terminalHistory(screens: Screen[]) {
  const rows: Segment[][] = []
  const offsets: number[] = []
  let previous: string[] = []
  for (const [index, screen] of screens.entries()) {
    const current = screen.lines.map(text)
    if (index) {
      const count = displaced(previous, current, screen.mode)
      rows.push(...screens[index - 1].lines.slice(0, count))
    }
    offsets.push(rows.length)
    previous = current
  }
  return { rows, offsets }
}
