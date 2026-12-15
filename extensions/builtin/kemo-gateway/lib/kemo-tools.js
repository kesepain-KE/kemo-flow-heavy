'use strict'

/**
 * 注册包内置工具集：给 Kemo Gateway 对话节点提供可被模型调用的本地工具。
 *
 * 工具完全在注册包内实现（不修改核心框架）：
 * - `kemo_now`  取当前时间；
 * - `kemo_math` 计算四则运算表达式（白名单解析，不使用 eval）；
 * - `kemo_echo` 回显文本。
 *
 * 工具定义遵循 Kemo Protocol 2.0 的 function 工具结构：
 * `{type:"function", name, description, parameters:<JSON Schema>, strict:true}`。
 */

const TOOL_SPECS = {
  kemo_now: {
    description: '返回当前本地时间（ISO 8601 带时区偏移与 IANA 时区名）。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    run() {
      const now = new Date()
      const offsetMinutes = -now.getTimezoneOffset()
      const sign = offsetMinutes >= 0 ? '+' : '-'
      const abs = Math.abs(offsetMinutes)
      const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
      let zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      return `${now.toISOString()} (本地时间 ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')} ${offset} ${zone})`
    },
  },
  kemo_math: {
    description: '计算一个只包含数字、括号与 + - * / % 的四则运算表达式，返回数值结果。',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '例如 (12+3)*4/2' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
    run(args) {
      const expression = args && typeof args.expression === 'string' ? args.expression : ''
      if (!expression.trim()) throw new Error('kemo_math 需要 expression 参数')
      const tokens = tokenizeExpression(expression)
      const value = evaluateTokens(tokens)
      if (!Number.isFinite(value)) throw new Error('kemo_math 计算结果不是有限数值')
      return String(value)
    },
  },
  kemo_echo: {
    description: '原样回显给定的文本，用于确认参数传递。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '需要回显的文本' } },
      required: ['text'],
      additionalProperties: false,
    },
    run(args) {
      const text = args && typeof args.text === 'string' ? args.text : ''
      return text
    },
  },
}

function tokenizeExpression(expression) {
  const tokens = []
  let index = 0
  while (index < expression.length) {
    const ch = expression[index]
    if (/\s/.test(ch)) {
      index += 1
      continue
    }
    if (/[0-9.]/.test(ch)) {
      let value = ''
      while (index < expression.length && /[0-9.]/.test(expression[index])) {
        value += expression[index]
        index += 1
      }
      if ((value.match(/\./g) || []).length > 1) throw new Error('kemo_math 表达式含非法数字')
      tokens.push(Number(value))
      continue
    }
    if ('+-*/%()'.includes(ch)) {
      tokens.push(ch)
      index += 1
      continue
    }
    throw new Error(`kemo_math 表达式含不支持的字符：${ch}`)
  }
  return tokens
}

/** 递归下降：expr := term (('+'|'-') term)*；term := factor (('*'|'/'|'%') factor)*。 */
function evaluateTokens(tokens) {
  let position = 0
  const peek = () => tokens[position]
  const next = () => tokens[position++]

  function parseExpression() {
    let value = parseTerm()
    while (peek() === '+' || peek() === '-') {
      const operator = next()
      const right = parseTerm()
      value = operator === '+' ? value + right : value - right
    }
    return value
  }

  function parseTerm() {
    let value = parseFactor()
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const operator = next()
      const right = parseFactor()
      if (operator === '*') value *= right
      else if (operator === '/') value /= right
      else value %= right
    }
    return value
  }

  function parseFactor() {
    const token = peek()
    if (token === '-') {
      next()
      return -parseFactor()
    }
    if (token === '+') {
      next()
      return parseFactor()
    }
    if (token === '(') {
      next()
      const value = parseExpression()
      if (next() !== ')') throw new Error('kemo_math 表达式括号不匹配')
      return value
    }
    if (typeof token === 'number') {
      next()
      return token
    }
    throw new Error('kemo_math 表达式不完整')
  }

  const result = parseExpression()
  if (position !== tokens.length) throw new Error('kemo_math 表达式存在多余内容')
  return result
}

/** 解析逗号/空白分隔的工具名列表，返回去重后的规范名。 */
function parseToolNames(value) {
  if (typeof value !== 'string') return []
  const names = value
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const unique = []
  for (const name of names) {
    if (!unique.includes(name)) unique.push(name)
  }
  return unique
}

/** 把工具名列表解析为 Protocol 2.0 的 function 定义数组；未知名直接报错。 */
function resolveToolDefinitions(names) {
  return names.map((name) => {
    const spec = TOOL_SPECS[name]
    if (!spec) {
      throw new Error(`未知的内置工具：${name}（可用：${Object.keys(TOOL_SPECS).join('、')}）`)
    }
    return {
      type: 'function',
      name,
      description: spec.description,
      parameters: spec.parameters,
      strict: true,
    }
  })
}

/** 执行一次工具调用，返回 { text, is_error }。 */
function runTool(name, arguments_) {
  const spec = TOOL_SPECS[name]
  if (!spec) {
    return { text: `未知的内置工具：${name}`, is_error: true }
  }
  try {
    const text = spec.run(arguments_ && typeof arguments_ === 'object' ? arguments_ : {})
    return { text: String(text), is_error: false }
  } catch (error) {
    return { text: error && error.message ? error.message : String(error), is_error: true }
  }
}

module.exports = {
  TOOL_SPECS,
  parseToolNames,
  resolveToolDefinitions,
  runTool,
}
