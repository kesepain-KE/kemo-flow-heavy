param([Parameter(Mandatory)][string]$App)
$ErrorActionPreference = 'Stop'
$exe = Join-Path $App 'kemo-desktop.exe'
$output = & $exe --bind-existing 2>&1
$code = $LASTEXITCODE
if ($code -ne 0) {
    $output | ForEach-Object { Write-Host $_ }
    throw "kemo-desktop --bind-existing failed with exit code $code"
}
$name = 'Kemo Flow Heavy.lnk'
$path = Join-Path $App $name
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
if ($link.TargetPath -ne $exe -or $link.WorkingDirectory -ne $App -or $link.Arguments) {
    throw 'Expected a direct link to the desktop executable'
}
$item = (New-Object -ComObject Shell.Application).Namespace($App).ParseName($name)
if ($item.ExtendedProperty('System.AppUserModel.ID') -cne 'com.kemo.flowheavy.Portable') {
    throw 'Unexpected taskbar AppUserModelID'
}
