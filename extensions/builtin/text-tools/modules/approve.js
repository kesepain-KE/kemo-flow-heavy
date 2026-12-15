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
module.exports = async function approve({ inputs, interact, log }) {
  const text = readText(inputs, 'text_in')
  log('info', `等待人工审批：${text.slice(0, 80)}`)
  const decision = await interact(
    {
      title: '是否批准该文本？',
      description: 'KEMO-FLOW-HEAVY Phase 1 人工交互演示：运行会挂起，等待宿主提交决策。',
      fields: [
        {
          id: 'approve',
          label: `待审批内容：${text.slice(0, 120)}`,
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
  const approved = isApproved(decision)
  log('info', approved ? '人工审批通过' : '人工审批被驳回')
  return { text_out: `${approved ? '已批准' : '已驳回'}：${text}` }
}
