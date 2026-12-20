param([Parameter(Mandatory)][string]$App)
$ErrorActionPreference = 'Stop'
& (Join-Path $App 'bind-existing.ps1')
$name = 'Kemo Flow Heavy.lnk'
$path = Join-Path $App $name
$link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
if ($link.TargetPath -ne (Join-Path $App 'kemo-desktop.exe') -or $link.WorkingDirectory -ne $App -or $link.Arguments) {
  throw 'Expected a direct link to the desktop executable'
}
$item = (New-Object -ComObject Shell.Application).Namespace($App).ParseName($name)
if ($item.ExtendedProperty('System.AppUserModel.ID') -cne 'com.kemo.flowheavy.Portable') {
  throw 'Unexpected taskbar AppUserModelID'
}
