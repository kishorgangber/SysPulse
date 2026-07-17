# ============================================================
# AeroFleet - Remote Actions (Feature A10)
# Executes one of a small, fixed set of maintenance actions on a single
# device, using the same push-and-run pattern as fleetwide_sync.ps1 /
# discover_non_domain.ps1: copy a small script to the target's C$ share,
# trigger it via a one-shot scheduled task (so it runs as SYSTEM, not
# under this session's credentials), then clean up.
#
# "Run an approved script" is a fixed allowlist of maintenance commands
# below, not arbitrary code - the dashboard can only ever select a script
# BY KEY. Every invocation (success or failure) is audit-logged by the
# caller (server.js), independent of what this script returns.
# ============================================================

param(
    [Parameter(Mandatory=$true)][string]$ComputerName,
    [Parameter(Mandatory=$true)][ValidateSet('clear_temp','kill_process','run_script')][string]$Action,
    [string]$Param
)

$username = "kg\it.support"
$password = "00000"
$destShare = "\\$ComputerName\C$"
$remoteDir = "$destShare\AeroFleet"
$taskName = "AeroFleetRemoteAction"

# Fixed allowlist for run_script - the dashboard only ever sends a KEY (validated
# server-side against this same set of names), never free-text code.
$ApprovedScripts = @{
    'flush_dns'       = 'ipconfig /flushdns | Out-Null; Write-Output "DNS cache flushed."'
    'restart_spooler' = 'Restart-Service -Name Spooler -Force; Write-Output "Print Spooler restarted."'
    'disk_cleanup'    = 'Start-Process -FilePath cleanmgr.exe -ArgumentList "/sagerun:1" -Wait -WindowStyle Hidden; Write-Output "Disk Cleanup ran."'
    'clear_wu_cache'  = 'Stop-Service wuauserv -Force -ErrorAction SilentlyContinue; Remove-Item "C:\Windows\SoftwareDistribution\Download\*" -Recurse -Force -ErrorAction SilentlyContinue; Start-Service wuauserv -ErrorAction SilentlyContinue; Write-Output "Windows Update cache cleared."'
}

function Build-RemoteCommand {
    param([string]$Action, [string]$Param)
    switch ($Action) {
        'clear_temp' {
            return 'Remove-Item "C:\Windows\Temp\*" -Recurse -Force -ErrorAction SilentlyContinue; ' +
                   'Get-ChildItem "C:\Users\*\AppData\Local\Temp" -ErrorAction SilentlyContinue | ' +
                   'Remove-Item -Recurse -Force -ErrorAction SilentlyContinue; Write-Output "Temp files cleared."'
        }
        'kill_process' {
            if (-not $Param -or $Param -notmatch '^[A-Za-z0-9_\-\. ]{1,64}$') {
                throw "Invalid or missing process name."
            }
            # Get-Process -Name doesn't take a .exe suffix - strip it so both "notepad"
            # and "notepad.exe" (what users actually see in Task Manager) work.
            $Param = $Param -replace '\.exe$', ''
            # $Param is embedded in a script we WRITE to a file (not a shell string we
            # execute inline), and was already regex-validated above (alnum/-/./space
            # only), so it cannot break out of the quoted literal below.
            return "`$stopped = @(Get-Process -Name '$Param' -ErrorAction SilentlyContinue); " +
                   "`$stopped | Stop-Process -Force -ErrorAction SilentlyContinue; " +
                   "Write-Output `"Stopped `$(`$stopped.Count) instance(s) of $Param.`""
        }
        'run_script' {
            if (-not $ApprovedScripts.ContainsKey($Param)) {
                throw "Unknown approved script key: '$Param'."
            }
            return $ApprovedScripts[$Param]
        }
    }
}

try {
    $remoteCommand = Build-RemoteCommand -Action $Action -Param $Param
} catch {
    Write-Output "FAILED: $($_.Exception.Message)"
    exit 1
}

try {
    cmd.exe /c "net use $destShare $password /user:$username /y" 2>&1 | Out-Null
    if (-not (Test-Path $remoteDir)) { New-Item -ItemType Directory -Path $remoteDir -Force | Out-Null }

    $resultFile = "action_result_$([Guid]::NewGuid().ToString('N')).txt"
    $scriptFile = "action_run_$([Guid]::NewGuid().ToString('N')).ps1"
    $wrapped = "try { `$out = & { $remoteCommand }; `$out | Out-File -FilePath 'C:\AeroFleet\$resultFile' -Encoding utf8 -Force } " +
               "catch { `"ERROR: `$(`$_.Exception.Message)`" | Out-File -FilePath 'C:\AeroFleet\$resultFile' -Encoding utf8 -Force }"
    $wrapped | Out-File -FilePath "$remoteDir\$scriptFile" -Encoding utf8 -Force

    cmd.exe /c "schtasks.exe /Create /S $ComputerName /U $username /P $password /SC ONCE /TN $taskName /TR `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\AeroFleet\$scriptFile`" /ST 00:00 /RU SYSTEM /RL HIGHEST /F" 2>&1 | Out-Null
    cmd.exe /c "schtasks.exe /Run /S $ComputerName /U $username /P $password /TN $taskName" 2>&1 | Out-Null

    $resultPath = "$remoteDir\$resultFile"
    $waited = 0
    while (-not (Test-Path $resultPath) -and $waited -lt 20) { Start-Sleep -Seconds 1; $waited++ }

    $output = if (Test-Path $resultPath) { (Get-Content $resultPath -Raw).Trim() } else { $null }

    cmd.exe /c "schtasks.exe /Delete /S $ComputerName /U $username /P $password /TN $taskName /F" 2>&1 | Out-Null
    Remove-Item "$remoteDir\$scriptFile" -Force -ErrorAction SilentlyContinue
    if (Test-Path $resultPath) { Remove-Item $resultPath -Force -ErrorAction SilentlyContinue }
    cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null

    if ($null -eq $output) {
        Write-Output "FAILED: No response from $ComputerName within timeout - action may not have completed."
    } elseif ($output -like "ERROR:*") {
        Write-Output "FAILED: $output"
    } else {
        Write-Output "SUCCESS: $output"
    }
} catch {
    cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null
    Write-Output "FAILED: $($_.Exception.Message)"
}
