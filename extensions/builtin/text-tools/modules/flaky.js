'use strict'

/**
 * 可注入瞬时失败的模块（Phase 2 故障恢复 fixture）。
 *
 * `config.behavior.fail_times` 由执行器 runner 在调用本函数前消费：
 * 当 attempt <= fail_times 时 runner 直接返回可重试错误，用于验证
 * 内核的 max_retries / 指数退避逻辑。
 */
module.exports = async ({ inputs }) => {
  const values = inputs.text_in ?? []
  const text = values.length > 0 ? values[0].value : ''
  return { text: `稳定输出：${String(text ?? '')}` }
}
