'use strict'

function readText(inputs, port) {
  const values = inputs && inputs[port]
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`输入端口 ${port} 缺少数据`)
  }
  return values[0] && values[0].value
}

function isApproved(decision) {
  if (decision == null) return false
  if (decision.approved === true) return true
  if (decision.approved === false) return false
  const value = decision.value
  return value === 'approve' || value === 'approved' || value === 'yes'
}

/**
 * Echo Agent 运行器：演示通过注册包提供 Agent 执行逻辑的最小运行器。
 * 它复用 Executor Protocol（hello/execute/result），由宿主按 runtime.execution 拉起。
 *
 * Phase 3「Agent 节点内交互」：当模块节点 config.confirm === true 时，
 * 运行器在节点执行过程中调用 interact() 挂起等待人工决策（复用人工决策交互协议），
 * 决策返回后继续执行。核心运行时与前端均无需为 Agent 增加任何专用逻辑。
 */
module.exports = async function echoAgent({ inputs, config_inputs: configInputs, config, log, interact }) {
  const text = readText(inputs, 'text_in')
  if (typeof text !== 'string') throw new Error('text_in 需要字符串')
  const model = configInputs && configInputs.model
  const modelName =
    model && typeof model.model === 'string' ? model.model : 'kemo-local'
  const confirm = config != null && config.confirm === true
  log('info', `echo-agent 启动（model=${modelName}，confirm=${confirm}）`)
  log('info', `步骤 1/${confirm ? '3' : '2'}：读取输入 ${text.length} 字符`)

  if (confirm) {
    log('info', '步骤 2/3：Agent 节点内请求人工确认')
    const decision = await interact(
      {
        title: config.title || 'Agent 节点内交互：是否继续？',
        description:
          config.description ||
          'KEMO-FLOW-HEAVY Phase 3 演示：Agent 运行器在节点执行过程中请求人工确认，运行挂起等待决策后继续。',
        fields: [
          {
            id: 'approve',
            label: `待确认内容：${text.slice(0, 120)}`,
            type: 'approve_reject',
            approve_label: '继续执行',
            reject_label: '终止本次 Agent',
          },
        ],
        submit_label: '提交决策',
        allow_cancel: true,
      },
      { timeoutSeconds: 120 },
    )
    const approved = isApproved(decision)
    log('info', approved ? 'Agent 节点内交互已批准' : 'Agent 节点内交互被驳回')
    const summary = `[${modelName}] ${approved ? '已确认' : '已驳回'}: ${text}`
    log('info', `步骤 3/3：生成输出 ${summary.length} 字符`)
    return { summary }
  }

  const summary = `[${modelName}] echo: ${text}`
  log('info', `步骤 2/2：生成输出 ${summary.length} 字符`)
  return { summary }
}
