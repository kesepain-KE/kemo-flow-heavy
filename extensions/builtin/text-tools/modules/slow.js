'use strict'

/**
 * 慢模块（Phase 2 资源调度 fixture）。
 *
 * `config.ms` 控制延迟（0–5000ms）；配合模块清单的
 * `limits.max_concurrency: 1` 用于验证内核的模块级并发治理。
 */
module.exports = async ({ inputs, config }) => {
  const values = inputs.text_in ?? []
  const text = values.length > 0 ? values[0].value : ''
  const ms = Math.max(0, Math.min(5000, Number(config?.ms ?? 150) || 0))
  await new Promise((resolve) => setTimeout(resolve, ms))
  return { text: String(text ?? '') }
}
