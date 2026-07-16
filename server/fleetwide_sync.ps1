# ============================================================
# AeroFleet - Recurring Fleet-Wide Agent Sync
# Pushes the current client/launch_agent.bat and client/agent.ps1
# to every active domain computer's local C:\AeroFleet folder and
# triggers one run, so any machine running an outdated or broken
# launcher (e.g. missing self-healing watchdog) gets caught and
# corrected automatically on a recurring schedule - no manual
# intervention needed. Targets the FULL active AD computer list
# (not a ping pre-filter) since a single ICMP ping can miss
# machines that are genuinely online; SMB reachability during the
# actual push is the real, authoritative test.
# ============================================================

$username = "kg\it.support"
$password = "00000"
$passSecure = ConvertTo-SecureString $password -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential($username, $passSecure)

$logFile = Join-Path $PSScriptRoot "fleetwide_sync.log"
function Log($msg) {
    $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $msg"
    Add-Content -Path $logFile -Value $line -Encoding utf8
}

Log "=== Fleet-wide sync starting ==="

try {
    $computers = Invoke-Command -ComputerName "KG-DC.kg.local" -Credential $cred -Authentication Negotiate -ScriptBlock {
        Import-Module ActiveDirectory
        $cutoff = (Get-Date).AddDays(-30)
        # NOTE: "BS" and "FACET" were previously excluded here on the assumption they were
        # server naming prefixes, like KG-DC/SERVER/SRV. They are not - BS* and FACETS* are
        # real workstation naming series (confirmed: 43 legitimate BS* machines in AD, only
        # 1 had ever gotten the agent because every fleet-wide push used this same filter).
        # Only genuine infrastructure/server prefixes remain excluded below.
        Get-ADComputer -Filter { LastLogonDate -gt $cutoff -and Enabled -eq $true } |
        Where-Object { $_.Name -notmatch "^(KG-DC|SERVER|SRV|TALLY|PATCH|MATRIX|SACHIN|BOOKENDS|MERCURY|ELEMENTS|ELEMENT|SMARTI|UCOM|GMA|NC)" } |
        Select-Object -ExpandProperty Name
    } -ErrorAction Stop
    $computers = $computers | ForEach-Object { $_.Trim() } | Sort-Object -Unique
} catch {
    Log "ERROR: Failed to query AD computer list: $($_.Exception.Message)"
    exit 1
}

Log "Active AD computers: $($computers.Count)"

$srcBat = Join-Path $PSScriptRoot "..\client\launch_agent.bat"
$srcPs1 = Join-Path $PSScriptRoot "..\client\agent.ps1"

$jobs = @()
$maxConcurrent = 15

foreach ($pc in $computers) {
    while (($jobs | Where-Object { $_.State -eq "Running" }).Count -ge $maxConcurrent) {
        Start-Sleep -Milliseconds 150
    }
    $jobs += Start-Job -ScriptBlock {
        param($pc, $srcBat, $srcPs1, $username, $password)
        $destShare = "\\$pc\C$"
        $destDir = "$destShare\AeroFleet"
        try {
            cmd.exe /c "net use $destShare $password /user:$username /y" 2>&1 | Out-Null
            if (-not (Test-Path $destDir)) { New-Item -ItemType Directory -Path $destDir -Force -ErrorAction Stop | Out-Null }
            Copy-Item $srcBat -Destination "$destDir\launch_agent.bat" -Force -ErrorAction Stop
            Copy-Item $srcPs1 -Destination "$destDir\agent.ps1" -Force -ErrorAction Stop

            $taskName = "AeroFleetFullSync"
            $cmdCreate = "schtasks.exe /Create /S $pc /U $username /P $password /SC ONCE /TN $taskName /TR C:\AeroFleet\launch_agent.bat /ST 00:00 /RU SYSTEM /RL HIGHEST /F"
            $createRes = cmd.exe /c $cmdCreate 2>&1
            if ($createRes -match "SUCCESS") {
                cmd.exe /c "schtasks.exe /Run /S $pc /U $username /P $password /TN $taskName" | Out-Null
                Start-Sleep -Seconds 8
                cmd.exe /c "schtasks.exe /Delete /S $pc /U $username /P $password /TN $taskName /F" | Out-Null
                cmd.exe /c "net use $destShare /delete /y" | Out-Null
                return "$pc : Success"
            } else {
                cmd.exe /c "net use $destShare /delete /y" | Out-Null
                return "$pc : Failed - $createRes"
            }
        } catch {
            cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null
            return "$pc : Failed - $($_.Exception.Message)"
        }
    } -ArgumentList $pc, $srcBat, $srcPs1, $username, $password
}

$jobs | Wait-Job -Timeout 1200 | Out-Null
$results = @()
foreach ($j in $jobs) {
    $r = Receive-Job -Job $j -ErrorAction SilentlyContinue
    if (-not $r) { $r = "unknown : Timed out" }
    $results += $r
    Remove-Job $j -Force
}

$successCount = ($results | Where-Object { $_ -match ": Success" }).Count
$failCount = ($results | Where-Object { $_ -match ": Failed" }).Count
Log "Sync complete. Success: $successCount | Failed: $failCount"
Log "=== Fleet-wide sync finished ==="
