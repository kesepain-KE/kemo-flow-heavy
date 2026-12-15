# KEMO-FLOW-HEAVY 桌面安装器冒烟测试
#
# 用法：pwsh -File tools/e2e/desktop-install-smoke.ps1 [-Installer <setup.exe>]
#
# 覆盖：静默安装到临时目录 → 启动安装版（隔离数据目录）→ /api/health →
#       注册包聚合 → 创建并运行工作流 → 结束进程 → 静默卸载 → 目录清理。
param(
  [string]$Installer = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if ([string]::IsNullOrWhiteSpace($Installer)) {
  $Installer = Join-Path $root "apps\desktop\target\release\bundle\nsis\KEMO-FLOW-HEAVY_0.1.0_x64-setup.exe"
}
$base = "http://127.0.0.1:17890"
$installDir = Join-Path $env:TEMP ("kemo-smoke-install-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$dataDir = Join-Path $env:TEMP ("kemo-smoke-data-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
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
  # 0. 前置检查
  Check "安装包存在" (Test-Path $Installer) $Installer
  $occupied = Get-NetTCPConnection -LocalPort 17890 -State Listen -ErrorAction SilentlyContinue
  Check "端口 17890 空闲" (-not $occupied) "已有监听进程：$(($occupied | Select-Object -First 1).OwningProcess)"
  if ($failed -gt 0) { throw "前置检查失败" }

  # 1. 静默安装到临时目录
  & $Installer /S "/D=$installDir"
  Start-Sleep -Seconds 3
  Check "静默安装退出后安装目录存在" (Test-Path (Join-Path $installDir "kemo-desktop.exe"))

  # 2. 启动安装版（隔离数据目录；冒烟使用开发模式，避免依赖真实网关与官方包摘要）
  $env:KEMO_DESKTOP_DATA_DIR = $dataDir
  $env:KEMO_GATEWAY_ONLY = "false"
  $proc = Start-Process -FilePath (Join-Path $installDir "kemo-desktop.exe") -PassThru
  $healthy = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $health = Api GET "/api/health"
      if ($health.ok -eq $true) { $healthy = $true; break }
    } catch { }
  }
  Check "宿主 /api/health 就绪" $healthy
  if (-not $healthy) { throw "宿主未就绪" }
  $health = Api GET "/api/health"
  Check "产品标识为 KEMO-FLOW-HEAVY" ($health.product -eq "KEMO-FLOW-HEAVY") ($health.product)

  # 3. 注册包聚合（/api/extensions 的贡献列表是数组）
  $ext = Api GET "/api/extensions"
  $counts = $ext.extensions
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

  # 5. 结束进程并卸载
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  $uninstaller = Join-Path $installDir "uninstall.exe"
  Check "卸载程序存在" (Test-Path $uninstaller)
  & $uninstaller /S
  Start-Sleep -Seconds 3
  Check "卸载后安装目录被清理" (-not (Test-Path $installDir))
  Check "隔离数据目录保留" (Test-Path $dataDir)
} catch {
  Check "冒烟执行无异常" $false $_.Exception.Message
  Write-Host "  位置: $($_.InvocationInfo.PositionMessage)"
  Write-Host "  栈: $($_.ScriptStackTrace)"
} finally {
  Remove-Item $dataDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $installDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item Env:KEMO_DESKTOP_DATA_DIR -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host "desktop-install-smoke: $passed passed, $failed failed"
if ($failed -gt 0) { exit 1 } else { exit 0 }
