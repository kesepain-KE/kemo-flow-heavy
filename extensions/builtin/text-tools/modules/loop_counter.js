'use strict'

// 此决策没有可重试错误，使用宿主按运行、节点隔离的逻辑轮次，不依赖常驻进程内存。
module.exports = ({ inputs, config, context }) => {
  const round = context.run_vars.round
  const { start = 3, end = 5 } = config
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || start > end || end > 20) {
    throw new Error('循环分流要求 1 ≤ 起始轮次 ≤ 截止轮次 ≤ 20')
  }
  const route = round < start ? 'A' : round <= end ? 'B' : 'C'
  return {
    outputs: { text: inputs.text_in[0].value, count: round },
    control: { signal: 'route', payload: { route, count: round } },
  }
}
