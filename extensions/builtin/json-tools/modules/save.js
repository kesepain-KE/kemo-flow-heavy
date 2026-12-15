'use strict'

const fs = require('node:fs')
const path = require('node:path')

function readText(inputs) {
  const values = inputs && inputs.text_in
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('输入端口 text_in 缺少数据')
  }
  const value = values[0] && values[0].value
  if (typeof value !== 'string') {
    throw new Error(`输入端口 text_in 需要字符串，实际为 ${typeof value}`)
  }
  return value
}

/**
 * 结果文件输出：写入执行上下文输出目录，返回 StagedFile 由内核入库为产物。
 */
module.exports = async function save({ inputs, config, context }) {
  const text = readText(inputs)
  const configured = typeof config?.file_name === 'string' ? config.file_name.trim() : ''
  const fileName = configured || 'result.md'
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new Error(`非法文件名：${fileName}`)
  }
  const outputDir = context && context.output_dir
  if (typeof outputDir !== 'string' || !outputDir) {
    throw new Error('执行上下文缺少 output_dir')
  }
  fs.mkdirSync(outputDir, { recursive: true })
  fs.writeFileSync(path.join(outputDir, fileName), text, 'utf8')
  return {
    report: {
      staged_file: fileName,
      file_name: `JSON 工具报告-${fileName}`,
      mime_type: 'text/markdown',
    },
  }
}
