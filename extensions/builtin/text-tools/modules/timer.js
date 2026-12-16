'use strict'

// 时间计划由宿主持有。手动试跑与定时启动都只发送一次信号。
module.exports = () => ({
  outputs: { time: new Date().toISOString() },
  control: { signal: 'release' },
})
