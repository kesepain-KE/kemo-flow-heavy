'use strict'

/**
 * 文本工具包的路由分支模块（Phase 1 控制流演示）。
 *
 * 返回 control 信号 `route`，payload.route 为 left/right；
 * 引擎根据控制边的 label 键激活对应分支，另一分支节点将被标记为 skipped。
 */
module.exports = async ({ config }) => {
  const route =
    config && typeof config.route === 'string' && config.route.length > 0 ? config.route : 'left'
  return {
    control: {
      signal: 'route',
      payload: { route },
    },
  }
}
