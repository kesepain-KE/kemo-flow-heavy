#Requires -Version 7.4
# KEMO-FLOW-HEAVY 桌面安装器冒烟测试
#
# 用法：pwsh -File tools/e2e/desktop-install-smoke.ps1 [-Installer <setup.exe>]
#
# 覆盖：静默安装到临时目录 → 启动安装版（隔离数据目录）→ /api/health →
#       注册包聚合 → 创建并运行工作流 → 结束进程 → 静默卸载 → 校验独立配置与数据库。
param(
  [string]$Installer = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$version = (Get-Content -LiteralPath (Join-Path $root 'version.json') -Raw | ConvertFrom-Json).version
if ([string]::IsNullOrWhiteSpace($Installer)) {
  $Installer = Join-Path $root "apps\desktop\target\release\bundle\nsis\KEMO-FLOW-HEAVY_${version}_x64-setup.exe"
}
$sandbox = Join-Path ([IO.Path]::GetTempPath()) ("kemo-smoke-" + [guid]::NewGuid().ToString("N"))
$installDir = Join-Path $sandbox "KEMO-FLOW-HEAVY"
$privateDir = Join-Path $sandbox "KEMO-FLOW-HEAVY-App"
$configFile = Join-Path $privateDir "config\kemo.toml"
$database = Join-Path $privateDir "data\kemo.db"
$exe = Join-Path $installDir "kemo-desktop.exe"
$uninstaller = Join-Path $installDir "uninstall.exe"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\KEMO-FLOW-HEAVY"
$locationKey = "HKCU:\Software\KEMO-FLOW-HEAVY\KEMO-FLOW-HEAVY"
$previousLocation = (Get-Item -LiteralPath $locationKey -ErrorAction SilentlyContinue)?.GetValue("")
$proc = $null
$installed = $false
$passed = 0
$failed = 0

function Check($name, $ok, $detail = "") {
  if ($ok -eq $true) {
    $script:passed += 1
    Write-Host "PASS $name"
  } else {
    $script:failed += 1
    Write-Host "FAIL $name $detail"
  }
}

function Api($method, $path, $body = $null) {
  $params = @{
    Uri = "$base$path"
    Method = $method
    UseBasicParsing = $true
    TimeoutSec = 10
  }
  if ($null -ne $body) {
    $params.ContentType = "application/json; charset=utf-8"
    $params.Body = ([string](ConvertTo-Json $body -Depth 20))
  }
  $resp = Invoke-WebRequest @params
  return $resp.Content | ConvertFrom-Json
}

try {
  # /D 只隔离文件，不能隔离 NSIS 的当前用户注册信息。
  $autostart = (Get-Item -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue)?.GetValue('KEMO-FLOW-HEAVY')
  if ($autostart -or (Test-Path -LiteralPath $uninstallKey) -or
      (Get-Process -Name kemo-desktop -ErrorAction SilentlyContinue) -or
      (Test-Path -LiteralPath "$env:LOCALAPPDATA\KEMO-FLOW-HEAVY\kemo-desktop.exe") -or
      ($previousLocation -and (Test-Path -LiteralPath (Join-Path $previousLocation "kemo-desktop.exe")))) {
    throw "已有安装或桌面实例，请在干净的 Windows 账户运行冒烟测试"
  }
  if (!(Test-Path -LiteralPath $Installer -PathType Leaf)) { throw "找不到安装包：$Installer" }
  New-Item -ItemType Directory -Path $sandbox | Out-Null
  Write-Host "隔离验收目录：$sandbox"
  $setup = Start-Process -FilePath $Installer -ArgumentList "/S /NS /D=$installDir" -WindowStyle Hidden -PassThru -Wait
  if ($setup.ExitCode -ne 0 -or !(Test-Path -LiteralPath $exe)) { throw "安装失败：$($setup.ExitCode)" }
  $installed = $true
  Check "卸载程序存在" (Test-Path -LiteralPath $uninstaller -PathType Leaf)

  # 先让安装版在一个没有配置、没有系统 Node 的用户根下实际完成首次引导与二次启动。
  node (Join-Path $PSScriptRoot 'distribution-smoke.mjs') installed $installDir
  if ($LASTEXITCODE -ne 0) { throw '安装版首次启动验收失败' }
  Check '无配置启动、网关验证、凭据保护和重新启动' $true

  # 仅隔离子进程的用户根，不传配置或数据目录覆盖，验证 Release 的默认发现。
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { $port = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
  $base = "http://127.0.0.1:$port"
  New-Item -ItemType Directory -Path (Split-Path -Parent $configFile) | Out-Null
  Set-Content -LiteralPath $configFile -Encoding utf8 -Value @(
    '[server]', 'host = "127.0.0.1"', "port = $port", '[gateway]', 'only = false'
  )
  $configHash = (Get-FileHash -LiteralPath $configFile).Hash
  $childEnv = @{ LOCALAPPDATA = $sandbox; WEBVIEW2_USER_DATA_FOLDER = (Join-Path $sandbox "webview") }
  Get-ChildItem Env:KEMO_* | ForEach-Object { $childEnv[$_.Name] = $null }
  $childEnv['PATH'] = "$env:SystemRoot\System32"
  $proc = Start-Process -FilePath $exe -Environment $childEnv -WindowStyle Hidden -PassThru
  $healthy = $false
  for ($i = 0; $i -lt 60; $i++) {
    if ($proc.HasExited) { throw "桌面进程提前退出：$($proc.ExitCode)" }
    Start-Sleep -Milliseconds 500
    try {
      $health = Api GET "/api/health"
      if ($health.ok -eq $true) { $healthy = $true; break }
    } catch { }
  }
  Check "宿主 /api/health 就绪" $healthy
  if (-not $healthy) { throw "宿主未就绪" }
  $owner = Get-NetTCPConnection -LocalPort $port -State Listen -OwningProcess $proc.Id
  if (!$owner -or !(Test-Path -LiteralPath $database -PathType Leaf)) { throw "未使用指定端口或独立的默认数据目录" }
  Check "默认路径读取私有配置并创建数据库" ($owner.OwningProcess -eq $proc.Id)
  $health = Api GET "/api/health"
  Check "宿主版本与 version.json 一致" ($health.framework -eq $version) ($health.framework)
  Check "产品标识为 KEMO-FLOW-HEAVY" ($health.product -eq "KEMO-FLOW-HEAVY") ($health.product)

  # 3. 注册包聚合（/api/extensions 的贡献列表是数组）
  $ext = Api GET "/api/extensions"
  $counts = $ext.extensions
  Check "配置指定开发模式" ($counts.gateway_policy.mode -eq "development")
  Check "注册包聚合无错误" ($counts.errors.Count -eq 0) (($counts.errors | Select-Object -First 3) -join ";")
  Check "内置注册包 ≥ 4" ($counts.packages.Count -ge 4) $counts.packages.Count
  Check "模块 ≥ 24" ($counts.modules.Count -ge 24) $counts.modules.Count
  Check "官方适配器 ≥ 1" ($counts.api_adapters.Count -ge 1) $counts.api_adapters.Count

  # 4. 创建并运行工作流
  $created = Api POST "/api/workflows" @{ name = "desktop-smoke" }
  $workflowId = $created.workflow.id
  $revision = $created.workflow.revision
  $doc = @{
    schema_version = 1
    id = $workflowId
    name = "desktop-smoke"
    revision = $revision
    metadata = @{ description = "安装器冒烟工作流" }
    nodes = @(@{
      id = "seed"
      type = "module"
      module = "kemo.builtin.text-tools/constant"
      label = "常量输入"
      config = @{ value = "hello-desktop" }
      position = @{ x = 120; y = 160 }
    })
    edges = @()
  }
  # PUT 的 body 直接是 WorkflowDocument（不是 { document: ... } 包装）
  $saved = Api PUT "/api/workflows/$workflowId" $doc
  Check "保存工作流文档" ($saved.workflow.revision -gt $revision)
  $run = Api POST "/api/workflows/$workflowId/runs" @{}
  Check "创建运行" (-not [string]::IsNullOrEmpty($run.run_id)) $run.run_id

  $state = ""
  $report = $null
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 500
    $report = Api GET "/api/runs/$($run.run_id)"
    $state = $report.state
    if (@("succeeded", "failed", "cancelled") -contains $state) { break }
  }
  Check "工作流运行成功" ($state -eq "succeeded") $state
  $runNodes = Api GET "/api/runs/$($run.run_id)/nodes"
  Check "seed 节点执行成功" ($runNodes.nodes[0].state -eq "succeeded") ($runNodes.nodes[0].state)

  Check "安装目录没有业务配置和数据库" (!(Test-Path -LiteralPath (Join-Path $installDir "config")) -and
    !(Test-Path -LiteralPath (Join-Path $installDir "data")))
} catch {
  Check "冒烟执行无异常" $false $_.Exception.Message
  Write-Host "  位置: $($_.InvocationInfo.PositionMessage)"
  Write-Host "  栈: $($_.ScriptStackTrace)"
} finally {
  if ($proc -and !$proc.HasExited) {
    if (!$proc.CloseMainWindow() -or !$proc.WaitForExit(5000)) {
      $proc.Kill()
      $proc.WaitForExit()
    }
  }
  if ($installed) {
    if ((Get-Item -LiteralPath $installDir).Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "安装目录被重定向，停止卸载：$installDir"
    }
    $dbHash = if (Test-Path -LiteralPath $database) { (Get-FileHash -LiteralPath $database).Hash }
    $uninstall = Start-Process -FilePath $uninstaller -ArgumentList "/S" -WindowStyle Hidden -PassThru -Wait
    Check "卸载程序正常退出" ($uninstall.ExitCode -eq 0) $uninstall.ExitCode
    Check "卸载后安装目录被清理" (!(Test-Path -LiteralPath $installDir))
    Check "卸载后保留原始配置" ($configHash -and (Get-FileHash -LiteralPath $configFile).Hash -eq $configHash)
    Check "卸载后保留原始数据库" ($dbHash -and (Get-FileHash -LiteralPath $database).Hash -eq $dbHash)
    # NSIS 卸载后会记忆安装路径，不能把下一次安装指向本次临时目录。
    $key = Get-Item -LiteralPath $locationKey -ErrorAction SilentlyContinue
    if ($key -and $key.GetValue("") -eq $installDir -and !(Test-Path -LiteralPath $uninstallKey) -and $key.GetValueNames() -contains '(default)') {
      if ($previousLocation) { Set-Item -LiteralPath $locationKey -Value $previousLocation }
      elseif ($key.GetValueNames() -contains '(default)') { Remove-ItemProperty -LiteralPath $locationKey -Name "(default)" }
    }
  }
}

Write-Host ""
Write-Host "desktop-install-smoke: $passed passed, $failed failed"
if ($failed -gt 0) { exit 1 } else { exit 0 }
