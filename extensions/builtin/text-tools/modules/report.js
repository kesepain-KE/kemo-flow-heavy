'use strict'

const fs = require('node:fs')
const path = require('node:path')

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

/**
 * 文本报告：把输入文本写成 Markdown 报告，作为 file 端口产物。
 * StagedFile 的 staged_file 必须相对 context.output_dir。
 */
module.exports = async function report({ inputs, context, log }) {
  const text = readText(inputs, 'text_in')
  const outputDir = context && context.output_dir
  if (!outputDir) {
    throw new Error('缺少 context.output_dir')
  }
  fs.mkdirSync(outputDir, { recursive: true })

  const now = new Date().toISOString()
  const content = [
    '# KEMO-FLOW-HEAVY 运行报告',
    '',
    `- 生成时间：${now}`,
    `- 输入字符数：${text.length}`,
    '',
    '## 输入文本',
    '',
    '```text',
    text,
    '```',
    '',
  ].join('\n')

  const fileName = 'report.md'
  fs.writeFileSync(path.join(outputDir, fileName), content, 'utf8')
  if (typeof log === 'function') {
    log('info', `报告已写入 ${fileName}`)
  }

  return {
    report: {
      staged_file: fileName,
      file_name: 'kemo-flow-report.md',
      mime_type: 'text/markdown',
    },
  }
}

