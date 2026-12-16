#Requires -Version 7.4
# 统一入口：准备白名单资源和内置网关信任锚，再生成 Windows 安装包和完整便携包。
param([switch]$SkipStudio)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot
$oldDigest = $env:KEMO_BUNDLED_GATEWAY_SHA256
Push-Location $root
try {
  if (!$IsWindows) { throw '桌面打包需要 Windows x64' }
  if (!$SkipStudio) { pnpm build }
  cargo build --locked --release -p kemo-cli
  $stage = node tools/distribute.mjs desktop-stage | ConvertFrom-Json
  if (!$stage.config -or $stage.digest -notmatch '^[0-9a-f]{64}$') { throw '桌面资源准备失败' }
  $env:KEMO_BUNDLED_GATEWAY_SHA256 = $stage.digest
  Push-Location apps/desktop
  try {
    pnpm dlx @tauri-apps/cli@2.13.1 build --ci --bundles nsis --config $stage.config '--' --locked
  } finally { Pop-Location }
  node tools/distribute.mjs desktop-finish $stage.dir
} finally {
  $env:KEMO_BUNDLED_GATEWAY_SHA256 = $oldDigest
  Pop-Location
}
