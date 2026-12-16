'use strict'

const fs = require('node:fs')
const path = require('node:path')

module.exports = function markdown(context, name, text) {
  fs.writeFileSync(path.join(context.output_dir, name), text.trim() + '\n', 'utf8')
  return { staged_file: name, file_name: name, mime_type: 'text/markdown' }
}
