'use strict'

module.exports = ({ inputs, config }) => {
  const values = []
  for (const key of ['a', 'b', 'c']) {
    const text = inputs[key]?.[0]?.value
    const expected = String(config[key] ?? '').trim()
    if (typeof text !== 'string' || !text.trim() || (expected && text.trim() !== expected)) {
      return { outputs: {}, control: { signal: 'skip' } }
    }
    values.push(text)
  }
  return { outputs: { d: values.join('\n') }, control: { signal: 'release' } }
}
