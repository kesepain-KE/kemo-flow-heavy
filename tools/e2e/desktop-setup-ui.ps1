# 只操作本次隔离进程的可访问性树，不依赖调试端口、焦点、鼠标坐标或剪贴板。
param([int]$ProcessId, [string]$Gateway, [string]$DataDir, [string]$Config)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$element = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]::Descendants
function Find-Control([string]$id) {
  $condition = [System.Windows.Automation.PropertyCondition]::new($element::AutomationIdProperty, $id)
  $window.FindFirst($scope, $condition)
}
function Fill([string]$id, [string]$text) {
  $item = Find-Control $id
  $item.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($text)
}
function Click-Button([string]$id) {
  $item = Find-Control $id
  $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Wait-Result([string]$expected) {
  $until = [datetime]::UtcNow.AddSeconds(18)
  do {
    Start-Sleep -Milliseconds 150
    $result = Find-Control 'result'
    $text = ($result.FindAll($scope, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }) -join ''
    if ($text.Contains($expected) -and (Find-Control 'test').Current.IsEnabled) { return }
  } while ([datetime]::UtcNow -lt $until)
  throw "引导反馈与预期不符：$text"
}
$until = [datetime]::UtcNow.AddSeconds(90)
do {
  Start-Sleep -Milliseconds 250
  $proc = Get-Process -Id $ProcessId
  if ($proc.ProcessName -ne 'kemo-desktop') { throw '不是桌面验收进程' }
  if ($proc.MainWindowHandle -ne 0) {
    $window = $element::FromHandle($proc.MainWindowHandle)
    if ((Find-Control 'url').Current.IsEnabled) { break }
  }
} while ([datetime]::UtcNow -lt $until)
if (!$window -or !(Find-Control 'url').Current.IsEnabled) {
  $handle = if ($proc) { $proc.MainWindowHandle } else { 0 }
  $name = if ($window) { $window.Current.Name } else { '<no window>' }
  throw "首次引导未就绪：进程=$($proc.Id) 窗口=$handle 标题=$name"
}
Fill 'url' $Gateway
Fill 'directory' $DataDir
Fill 'key' 'invalid-smoke-key'
Click-Button 'test'
Wait-Result '无法读取模型列表'
if (Test-Path -LiteralPath $Config) { throw '失败的连接不应写配置' }
Fill 'key' 'demo-gateway-key'
Click-Button 'test'
Wait-Result '3 个可用模型'
if (Test-Path -LiteralPath $Config) { throw '测试连接不应写配置' }
Click-Button 'start'
