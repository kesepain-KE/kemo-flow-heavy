'use strict'

const el = id => document.getElementById(id)
const invoke = window.__TAURI__?.core?.invoke
function statusText(text, error = false) {
  el('result').dataset.error = String(error)
  el('result').textContent = text
}

async function connect(save) {
  if (!el('setup').reportValidity() || el('fields').disabled) return
  const local = el('local').checked
  el('fields').disabled = true
  statusText(local ? '正在准备工作台…' : '正在验证网关…')
  try {
    const count = await invoke('connect', {
      url: local ? '' : el('url').value.trim(), key: local ? '' : el('key').value,
      directory: el('directory').value, local, save,
    })
    statusText(save ? '正在打开工作台…' : '连接成功 · ' + count + ' 个可用模型')
    if (!save) el('fields').disabled = false
  } catch (error) {
    statusText(String(error), true)
    el('fields').disabled = false
  }
}

el('setup').oninput = () => statusText('')
el('local').onchange = () => {
  const local = el('local').checked
  el('gateway').hidden = el('test').hidden = el('url').disabled = el('key').disabled = local
  el('warning').hidden = !local
  if (local) el('key').value = ''
}
el('test').onclick = () => connect(false)
el('setup').onsubmit = event => { event.preventDefault(); void connect(true) }
if (invoke) {
  invoke('defaults').then(({ url, directory, allow_local }) => {
    el('url').value = url
    el('directory').value = directory
    el('mode').hidden = !allow_local
    el('fields').disabled = false
  }).catch(error => statusText(String(error), true))
} else {
  statusText('请在桌面安装版中进行首次设置。', true)
}
