param([switch] $Unregister)

$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSScriptRoot
$taskName = 'WhatsApp Dots Agent'
$launcher = Join-Path $projectDirectory 'src\launch.mjs'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    throw 'The WhatsApp launcher could not be found.'
}
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask -and $existingTask.Actions.Arguments -ne ('"{0}" --no-browser' -f $launcher)) {
    throw 'A task with this name belongs to another installation.'
}
if ($Unregister) {
    if ($existingTask) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }
    return
}
if ($existingTask) { return }
$nodeExecutable = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskAction = New-ScheduledTaskAction -Execute $nodeExecutable -Argument ('"{0}" --no-browser' -f $launcher) -WorkingDirectory $projectDirectory
$taskTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$taskSettings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $taskTrigger -Principal $taskPrincipal -Settings $taskSettings
