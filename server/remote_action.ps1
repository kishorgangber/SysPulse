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
    [Parameter(Mandatory=$true)][ValidateSet('clear_temp','kill_process','run_script','restart_service','install_software','uninstall_software','broadcast_message','install_patches')][string]$Action,
    [string]$Param
)

# D1: install_software/uninstall_software takes far longer than every other
# action here (a real MSI/winget install can run for minutes) - both the
# scheduled-task poll below and server.js's own execFile timeout scale up
# for just these two, everything else keeps its original short timeout.
# D2: install_patches can take even longer than a single app install (a real
# cumulative Windows Update can run 20+ minutes), so it gets the longest wait.
$resultWaitSeconds =
    if ($Action -eq 'install_patches') { 1500 }
    elseif ($Action -in @('install_software', 'uninstall_software')) { 540 }
    else { 20 }

$username = "kg\it.support"
$password = "741"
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
        'restart_service' {
            if (-not $Param -or $Param -notmatch '^[A-Za-z0-9_\-\. ]{1,64}$') {
                throw "Invalid or missing service name."
            }
            # $Param is written into a script file (not executed inline as a shell
            # string) and was already regex-validated above, so it cannot break out
            # of the quoted literal below.
            return "Restart-Service -Name '$Param' -Force -ErrorAction Stop; Write-Output `"Restarted service $Param.`""
        }
        'install_software' {
            # D1: unlike every action above, $Param here IS the real command to run,
            # not a name/key needing validation - server.js already resolved it from
            # an admin-authored software_catalog entry before ever invoking this
            # script (an admin authoring install commands is the same trust level as
            # remediation_config.json's policy rules or $ApprovedScripts above; a
            # technician can only ever pick a catalog entry BY ID, never edit its command).
            if (-not $Param) { throw "Missing install command." }
            return "$Param; Write-Output `"Install command completed.`""
        }
        'uninstall_software' {
            if (-not $Param) { throw "Missing uninstall command." }
            return "$Param; Write-Output `"Uninstall command completed.`""
        }
        'broadcast_message' {
            # D4: free-text message (server.js already length-checked it), so unlike
            # kill_process/restart_service this can't be regex-restricted to
            # alnum-only - it needs real punctuation/spaces. Escaping embedded single
            # quotes and wrapping in a single-quoted PS literal is what makes this
            # safe: single-quoted strings don't expand $variables or backticks, so
            # nothing in the message text can break out of the literal or execute.
            if (-not $Param -or $Param.Length -eq 0 -or $Param.Length -gt 500) {
                throw "Message must be between 1 and 500 characters."
            }
            $escaped = $Param -replace "'", "''"
            return "msg.exe * /TIME:60 '$escaped'; Write-Output `"Message broadcast to logged-in session(s).`""
        }
        'install_patches' {
            # D2 (gated feature, product owner approved): reuses the SAME
            # Windows Update Agent COM API agent.ps1 already uses for the
            # offline SEARCH-only patch report - extended here to actually
            # download and install. Does NOT reboot the machine even if one
            # is required - that stays a separate, deliberate admin action
            # (the existing restart_device.ps1 flow, which warns the signed-in
            # user first) rather than an automatic unannounced reboot right
            # after patching.
            return @'
try {
    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $searchResult = $searcher.Search("IsInstalled=0 and IsHidden=0")
    if ($searchResult.Updates.Count -eq 0) {
        Write-Output "No applicable updates found - nothing to install."
    } else {
        $updatesToInstall = New-Object -ComObject Microsoft.Update.UpdateColl
        foreach ($update in $searchResult.Updates) {
            if (-not $update.EulaAccepted) { $update.AcceptEula() | Out-Null }
            $updatesToInstall.Add($update) | Out-Null
        }
        $downloader = $session.CreateUpdateDownloader()
        $downloader.Updates = $updatesToInstall
        $downloader.Download() | Out-Null
        $installer = $session.CreateUpdateInstaller()
        $installer.Updates = $updatesToInstall
        $installResult = $installer.Install()
        Write-Output "Installed $($updatesToInstall.Count) update(s). Reboot required: $($installResult.RebootRequired). No automatic reboot was triggered."
    }
} catch {
    throw "Patch installation failed: $($_.Exception.Message)"
}
'@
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
    if (-not (Test-Path $remoteDir)) { New-Item -ItemType Directory -Path $remoteDir -Force -ErrorAction SilentlyContinue | Out-Null }

    # Fail fast if the machine is simply unreachable, rather than scheduling a task
    # that can never run and then waiting out the FULL poll window regardless -
    # a meaningful difference now that install/uninstall wait up to 540s, not 20s.
    if (-not (Test-Path $remoteDir)) {
        cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null
        Write-Output "FAILED: Could not reach $ComputerName (share unavailable - is the machine online and the admin share/credentials valid?)."
        exit 1
    }

    $resultFile = "action_result_$([Guid]::NewGuid().ToString('N')).txt"
    $scriptFile = "action_run_$([Guid]::NewGuid().ToString('N')).ps1"
    $wrapped = "try { `$out = & { $remoteCommand }; `$out | Out-File -FilePath 'C:\AeroFleet\$resultFile' -Encoding utf8 -Force } " +
               "catch { `"ERROR: `$(`$_.Exception.Message)`" | Out-File -FilePath 'C:\AeroFleet\$resultFile' -Encoding utf8 -Force }"
    $wrapped | Out-File -FilePath "$remoteDir\$scriptFile" -Encoding utf8 -Force

    cmd.exe /c "schtasks.exe /Create /S $ComputerName /U $username /P $password /SC ONCE /TN $taskName /TR `"powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\AeroFleet\$scriptFile`" /ST 00:00 /RU SYSTEM /RL HIGHEST /F" 2>&1 | Out-Null
    cmd.exe /c "schtasks.exe /Run /S $ComputerName /U $username /P $password /TN $taskName" 2>&1 | Out-Null

    $resultPath = "$remoteDir\$resultFile"
    $waited = 0
    while (-not (Test-Path $resultPath) -and $waited -lt $resultWaitSeconds) { Start-Sleep -Seconds 1; $waited++ }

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
