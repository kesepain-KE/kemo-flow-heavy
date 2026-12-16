'use strict'

const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const markdown = require('./markdown')

module.exports = function convert({ inputs, context }) {
  const source = inputs.source?.[0]?.value
  if (!/\.docx$/i.test(source?.file_name ?? '')) {
    throw new Error('请选择 .docx 文档；旧版 .doc 请先用 Word 另存为 .docx。')
  }
  const asset = context.assets?.[source.asset_id]
  if (!asset?.path) throw new Error('宿主未提供 Word 文件，请更新宿主并重新上传。')
  if (asset.size_bytes > 16 * 1024 * 1024) throw new Error('Word 文档超过 16 MiB，请拆分或压缩图片。')

  // 不把用户文件名或路径传给转换器；沙箱禁止读取文档引用的本机资源。
  const result = spawnSync('pandoc', [
    '+RTS', '-M256m', '-RTS', '--sandbox', '-f', 'docx', '-t', 'gfm-raw_html', '--wrap=none',
  ], {
    input: fs.readFileSync(asset.path), windowsHide: true, timeout: 25000, maxBuffer: 1024 * 1024,
  })
  if (result.error?.code === 'ENOENT') throw new Error('未找到 Pandoc，请安装后重启宿主。')
  if (result.error?.code === 'ETIMEDOUT') throw new Error('Word 转换超时，请拆分文档。')
  if (result.error || result.status !== 0) throw new Error('Word 转换失败，请确认文件未加密、未损坏且内容不过大。')
  const text = result.stdout.toString('utf8').replaceAll('\r\n', '\n').trim()
  if (!text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').trim()) throw new Error('未读到正文，暂不支持纯扫描件。')
  if (text.length > 40000) throw new Error('正文超过 4 万字符，请分章处理；未发送给模型。')
  return { text, file: markdown(context, '原文.md', text) }
}
