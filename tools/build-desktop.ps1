# 构建 KEMO-FLOW-HEAVY Windows 安装器（Tauri 2 + NSIS）
#
# 用法：
#   pwsh -File tools/build-desktop.ps1              # 构建 Studio + 安装器
#   pwsh -File tools/build-desktop.ps1 -SkipStudio  # 仅重建桌面端（Studio 产物已就绪）
#
# 前置：Node.js/pnpm、Rust MSVC 工具链；首次构建需联网（npm 源 + Tauri CLI 下载 NSIS）。
param(
  [switch]$SkipStudio,
  [string]$Bundles = "nsis"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  if (-not $SkipStudio) {
    Write-Host "[build-desktop] 构建 Studio 前端 → apps/studio/dist"
    pnpm --filter "@kemo/studio" build
    if ($LASTEXITCODE -ne 0) { throw "Studio 构建失败（exit $LASTEXITCODE）" }
  }

  Write-Host "[build-desktop] 构建 Tauri 桌面端与 NSIS 安装器"
  Push-Location (Join-Path $root "apps/desktop")
  try {
    pnpm dlx "@tauri-apps/cli@2" build --bundles $Bundles
    if ($LASTEXITCODE -ne 0) { throw "Tauri 构建失败（exit $LASTEXITCODE）" }
  } finally {
    Pop-Location
  }

  $bundleDir = Join-Path $root "apps/desktop/target/release/bundle/nsis"
  $installer = Get-ChildItem $bundleDir -Filter "*-setup.exe" -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  Write-Host "[build-desktop] 完成"
  Write-Host "  便携版：apps/desktop/target/release/kemo-desktop.exe"
  if ($installer) {
    Write-Host "  安装器：$($installer.FullName)"
    Write-Host "  大小：  $([math]::Round($installer.Length / 1MB, 2)) MB"
  } else {
    Write-Host "  安装器：未找到（检查上面的 Tauri 输出）"
    exit 1
  }
} finally {
  Pop-Location
}
