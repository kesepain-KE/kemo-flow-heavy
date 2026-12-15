'use strict'

function readFields(inputs) {
  const values = inputs && inputs.fields
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('输入端口 fields 缺少数据')
  }
  const value = values[0] && values[0].value
  if (value == null || typeof value !== 'object') {
    throw new Error(`输入端口 fields 需要对象，实际为 ${typeof value}`)
  }
  return value
}

/**
 * 模板渲染 + 人工审批：
 * - 渲染文本由 config.prefix/suffix 包裹抽取结果；
 * - 当 config.require_approval !== false 时通过 interact 挂起运行，
 *   宿主提交批准才会返回，驳回则节点失败。
 */
module.exports = async function template({ inputs, config, interact, log }) {
  const fields = readFields(inputs)
  const prefix = typeof config?.prefix === 'string' ? config.prefix : ''
  const suffix = typeof config?.suffix === 'string' ? config.suffix : ''
  const rendered = `${prefix}${JSON.stringify(fields, null, 2)}${suffix}`

  if (config?.require_approval !== false) {
    log('info', '等待人工审批渲染结果')
    const decision = await interact(
      {
        title: '是否批准该渲染结果？',
        description: '该审批节点由 kemo.demo.json-tools 注册包提供，核心框架仅负责挂起、持久化与恢复。',
        preview: [{ type: 'markdown', content: '```json\n' + JSON.stringify(fields, null, 2) + '\n```' }],
        fields: [
          {
            id: 'approve',
            label: '渲染预览：' + rendered.slice(0, 160),
            type: 'approve_reject',
            approve_label: '批准发布',
            reject_label: '驳回',
          },
        ],
        submit_label: '提交决策',
        allow_cancel: true,
      },
      { timeoutSeconds: 180 },
    )
    if (!decision || decision.approved !== true) {
      throw new Error('人工审批未通过：渲染结果被驳回')
    }
    log('info', '人工审批通过')
  }

  return { text: rendered }
}
