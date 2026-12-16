import fs from 'node:fs'

export const executablePath = [
  process.env.CHROME_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find(candidate => candidate && fs.existsSync(candidate))
if (!executablePath) throw new Error('未找到浏览器，请设置 CHROME_PATH 指向 Chrome 或 Edge 可执行文件')
