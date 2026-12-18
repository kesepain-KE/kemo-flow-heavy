'use strict'

function readText(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`输入端口 ${port} 缺少数据`)
  }
  const value = values[0] && values[0].value
  if (typeof value !== 'string') {
    throw new Error(`输入端口 ${port} 需要字符串，实际为 ${typeof value}`)
  }
  return value
}

function isApproved(decision) {
  if (decision == null) return false
  if (decision.approved === true) return true
  if (decision.approved === false) return false
  const value = decision.value
  return value === 'approve' || value === 'approved' || value === 'yes'
}

/**
 * 人工审批（decision）：运行挂起为 waiting_interaction，
 * 宿主接收用户决策后再继续执行。
 */
module.exports = async function approve({ inputs, interact, log, config = {} }) {
  const text = readText(inputs, 'text_in')
  log('info', '等待人工审批')
  const digest = require('node:crypto').createHash('sha256').update(text).digest('hex')
  const decision = await interact(
    {
      title: config.mode === 'opinion' ? '收集意见' : '是否批准该文本？',
      description: config.mode === 'opinion' ? '仅收集意见，驳回也将继续。' : '驳回将阻止依赖本节点的下游执行。',
      fields: [
        {
          id: 'approve',
          label: `SHA-256：${digest}\n${text}`,
          type: 'approve_reject',
          approve_label: '批准',
          reject_label: '驳回',
        },
      ],
      submit_label: '提交决策',
      allow_cancel: true,
    },
    { timeoutSeconds: 120 },
  )
  const approved = config.mode === 'opinion' ? isApproved(decision) : (
    decision?.approved === true &&
    (!('approve' in decision) || decision.approve === true) &&
    (!('value' in decision) || ['yes', 'approve', 'approved'].includes(decision.value)) &&
    ['approve', 'approved'].every(k => !Object.hasOwn(decision.values ?? {}, k) || decision.values[k] === true)
  )
  log('info', approved ? '人工审批通过' : '人工审批被驳回')
  if (config.mode !== 'opinion' && !approved) {
    throw new Error('未获明确授权，已阻止后续执行')
  }
  return { text_out: `${approved ? '已批准' : '已驳回'}：${text}` }
}
