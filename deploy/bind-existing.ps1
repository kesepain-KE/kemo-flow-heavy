#Requires -Version 5.1
# Run once in a fresh portable app folder next to an existing config/ and data/.
[CmdletBinding()]
param([switch]$InstallShortcuts)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'kemo-desktop.exe'
$name = 'Kemo Flow Heavy.lnk'
$link = Join-Path $PSScriptRoot $name
$copies = @()
if ($InstallShortcuts) {
    foreach ($folder in 'DesktopDirectory', 'Programs') {
        $target = Join-Path ([Environment]::GetFolderPath($folder)) $name
        if (Test-Path -LiteralPath $target) {
            throw "Back up and move the existing shortcut first: $target"
        }
        $copies += $target
    }
}

# Wait for the GUI executable; only its native binding mode may create the marker and link.
& $exe --bind-existing | Out-Host
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $link -PathType Leaf)) {
    throw 'Binding failed. Check the parent config/kemo.toml, data/kemo.db, gateway credentials and app folder.'
}
foreach ($target in $copies) {
    [IO.File]::Copy($link, $target, $false)
}
Write-Output $link
