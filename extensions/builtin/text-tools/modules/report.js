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
module.exports = async function report({ inputs, context, log, config = {} }) {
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

  const explicit = String(config.file_name ?? '').trim()
  const source = String(inputs.source_name?.[0]?.value ?? '').trim()
  const base = explicit ? explicit.replace(/\.md$/i, '') : path.parse(source).name
  const stem = Array.from(base.replace(/[^\p{L}\p{N} _().·-]+/gu, '-').replace(/^[. ]+|[. ]+$/g, '')).slice(0, 48).join('') || '文本报告'
  const date = new Date(now)
  const stamp = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString().slice(0, 23).replace('T', ' ').replace(/[:.]/g, '-')
  const fileName = 'report.md'
  fs.writeFileSync(path.join(outputDir, fileName), content, 'utf8')
  if (typeof log === 'function') {
    log('info', `报告已写入 ${fileName}`)
  }

  return {
    report: {
      staged_file: fileName,
      file_name: stem + " (" + stamp + ").md",
      mime_type: 'text/markdown',
    },
  }
}

