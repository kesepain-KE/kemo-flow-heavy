#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][string]$RepoRoot,
    [Parameter(Mandatory)][string]$Binary,
    [Parameter(Mandatory)][string]$Config,
    [Parameter(Mandatory)][string]$DataDir,
    [ValidateRange(1,65535)][int]$Port = 8790,
    [switch]$Install
)
$ErrorActionPreference = 'Stop'
$task = 'KemoFlowHeavy'
$root = (Get-Item -LiteralPath $RepoRoot).FullName
$exe = (Get-Item -LiteralPath $Binary).FullName
$file = (Get-Item -LiteralPath $Config).FullName
$data = (Get-Item -LiteralPath $DataDir).FullName
if (!(Test-Path -LiteralPath "$root\apps\studio\dist\index.html" -PathType Leaf) -or
    !(Test-Path -LiteralPath "$root\extensions\builtin" -PathType Container) -or
    !(Test-Path -LiteralPath $data -PathType Container) -or
    !(Test-Path -LiteralPath $file -PathType Leaf) -or
    !(Test-Path -LiteralPath $exe -PathType Leaf)) { throw '部署目录、配置、宿主或 Studio 产物缺失' }

$arguments = 'serve --repo-root "{0}" --config "{1}" --data-dir "{2}" --host 127.0.0.1 --port {3}' -f $root,$file,$data,$Port
$action = New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
if (!$Install) {
    return New-ScheduledTask -Action $action -Trigger $trigger -Settings $settings
}
if (!$PSCmdlet.ShouldProcess($task, "注册开机任务并启动 $exe")) { return }
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) { throw '同名任务已存在，不覆盖' }
if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { throw '端口已占用，请先检查旧宿主' }
$account = Get-Credential -Message '请使用专用、非管理员的服务账户。不是网关凭据。'
if (!$account) { throw '未提供运行账户' }
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $settings -User $account.UserName -Password $account.GetNetworkCredential().Password -RunLevel Limited | Out-Null
Start-ScheduledTask -TaskName $task
for ($i=0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    try { $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2 } catch { continue }
    if ($health.ok -and $health.product -eq 'KEMO-FLOW-HEAVY' -and (Get-ScheduledTask -TaskName $task).State -eq 'Running') {
        Write-Output "Kemo Flow Heavy 已启动，监听 127.0.0.1:$Port"
        return
    }
}
throw '任务已注册但健康检查未通过，请检查运行账号、配置、系统环境和任务计划程序日志'
