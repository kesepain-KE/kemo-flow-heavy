'use strict'

/**
 * 文本工具包的回环闸门模块（Phase 1 有界回环演示）。
 *
 * 读取输入文本后返回 control 信号 `route`：
 * - payload.route 由节点配置 `route` 决定（默认 retry，与回环边 label 匹配）；
 * - 引擎据此激活对应控制边，若目标控制边声明了 loop 则触发一次有界回环。
 */
module.exports = async ({ inputs, config }) => {
  const text = inputs && inputs.text_in && inputs.text_in[0] ? inputs.text_in[0].value : null
  const route =
    config && typeof config.route === 'string' && config.route.length > 0 ? config.route : 'retry'
  return {
    outputs: {},
    control: {
      signal: 'route',
      payload: { route, seen: typeof text === 'string' ? text.length : 0 },
    },
  }
}
