# ============================================================
# AeroFleet Direct Push Deployer
# Uses runspaces for high-speed concurrent deployment of the agent
# to all online domain computers over SMB (C$) and remote schtasks.
# ============================================================

$username = "kg\it.support"
$password = "00000"

Write-Host "1. Fetching active computer list from Active Directory..." -ForegroundColor Yellow
$passSecure = ConvertTo-SecureString $password -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential($username, $passSecure)

# Connect to DC to get active computers (last 30 days)
$computers = Invoke-Command -ComputerName "KG-DC.kg.local" -Credential $cred -Authentication Negotiate -ScriptBlock {
    Import-Module ActiveDirectory
    $cutoff = (Get-Date).AddDays(-30)
    Get-ADComputer -Filter { LastLogonDate -gt $cutoff -and Enabled -eq $true } | 
    # "BS" and "FACET" removed from this exclusion - confirmed legitimate workstation naming
    # series (BS1-BS50, FACETS###), not servers. Every fleet push using the old filter was
    # silently skipping them.
    Where-Object { $_.Name -notmatch "^(KG-DC|SERVER|SRV|TALLY|PATCH|MATRIX|SACHIN|BOOKENDS|MERCURY|ELEMENTS|ELEMENT|SMARTI|UCOM|GMA|NC)" } |
    Select-Object -ExpandProperty Name
}

Write-Host "Total active domain PCs found: $($computers.Count)" -ForegroundColor Green

Write-Host "2. Scanning for online computers..." -ForegroundColor Yellow
$online = @()
$pingers = @()
$batchSize = 100

for ($i = 0; $i -lt $computers.Count; $i += $batchSize) {
    $batch = $computers[$i..($i + $batchSize - 1)] | Where-Object { $_ -ne $null }
    $batchPingers = @()
    foreach ($c in $batch) {
        $p = New-Object System.Net.NetworkInformation.Ping
        $batchPingers += New-Object PSObject -Property @{
            Computer = $c
            Task = $p.SendPingAsync($c, 600)
        }
    }
    try { [System.Threading.Tasks.Task]::WaitAll($batchPingers.Task) } catch {}
    foreach ($p in $batchPingers) {
        try {
            if ($p.Task.Result.Status -eq "Success") {
                $online += $p.Computer
            }
        } catch {}
    }
}

Write-Host "Found $($online.Count) online computers." -ForegroundColor Green
if ($online.Count -eq 0) {
    Write-Host "No online computers found to deploy." -ForegroundColor Red
    exit
}

Write-Host "3. Deploying agent in parallel (max 20 concurrent threads)..." -ForegroundColor Yellow

$srcAgent = "E:\Sharing\monitoring-dashboard\client\agent.py"
$srcBat = "E:\Sharing\monitoring-dashboard\client\launch_agent.bat"

# Runspace pool initialization
$sessionState = [System.Management.Automation.InitialSessionState]::CreateDefault()
$pool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(1, 20, $sessionState, $Host)
$pool.Open()

$runspaces = @()

foreach ($pc in $online) {
    $script = {
        param($pc, $srcAgent, $srcBat, $username, $password)
        $destDir = "\\$pc\C$\AeroFleet"
        try {
            # 1. Ensure folder exists on target PC
            if (-not (Test-Path $destDir)) {
                New-Item -ItemType Directory -Path $destDir -Force | Out-Null
            }
            # 2. Copy files
            Copy-Item $srcAgent -Destination "$destDir\agent.py" -Force
            Copy-Item $srcBat -Destination "$destDir\launch_agent.bat" -Force
            
            # 3. Create remote scheduled task and run it
            $taskName = "AeroFleetAgentTrigger"
            
            # Create task running as SYSTEM (use single quotes to avoid backtick string escaping issues)
            $cmdCreate = "schtasks.exe /Create /S $pc /U $username /P $password /SC ONCE /TN $taskName /TR 'C:\AeroFleet\launch_agent.bat' /ST 00:00 /RU 'NT AUTHORITY\SYSTEM' /RL HIGHEST /F"
            $createRes = cmd.exe /c $cmdCreate 2>&1
            
            if ($createRes -match "SUCCESS") {
                # Start task
                $runRes = cmd.exe /c "schtasks.exe /Run /S $pc /U $username /P $password /TN $taskName" 2>&1
                # Delete task helper
                cmd.exe /c "schtasks.exe /Delete /S $pc /U $username /P $password /TN $taskName /F" 2>&1 | Out-Null
                
                return [PSCustomObject]@{
                    Computer = $pc
                    Status = "Success"
                    Message = "Agent deployed and started successfully."
                }
            } else {
                return [PSCustomObject]@{
                    Computer = $pc
                    Status = "Failed"
                    Message = "Failed to create remote task: $createRes"
                }
            }
        } catch {
            return [PSCustomObject]@{
                Computer = $pc
                Status = "Failed"
                Message = $_.Exception.Message
            }
        }
    }
    
    $powershell = [PowerShell]::Create().AddScript($script).AddArgument($pc).AddArgument($srcAgent).AddArgument($srcBat).AddArgument($username).AddArgument($password)
    $powershell.RunspacePool = $pool
    
    $runspaces += New-Object PSObject -Property @{
        Computer = $pc
        PowerShell = $powershell
        AsyncResult = $powershell.BeginInvoke()
    }
}

Write-Host "Monitoring progress..." -ForegroundColor Yellow

$completedCount = 0
$successCount = 0
$failedCount = 0

while ($completedCount -lt $runspaces.Count) {
    Start-Sleep -Milliseconds 500
    foreach ($r in $runspaces) {
        if ($r.AsyncResult -ne $null -and $r.AsyncResult.IsCompleted) {
            $res = $r.PowerShell.EndInvoke($r.AsyncResult)
            $r.AsyncResult = $null
            $completedCount++
            
            if ($res.Status -eq "Success") {
                $successCount++
                Write-Host "  [✔] $($r.Computer): $($res.Message)" -ForegroundColor Green
            } else {
                $failedCount++
                Write-Host "  [✘] $($r.Computer): $($res.Message)" -ForegroundColor Red
            }
            $r.PowerShell.Dispose()
        }
    }
}

$pool.Close()
$pool.Dispose()

Write-Host ""
Write-Host "=== DEPLOYMENT SUMMARY ===" -ForegroundColor Cyan
Write-Host "Total Attempted: $($runspaces.Count)"
Write-Host "Successes       : $successCount" -ForegroundColor Green
Write-Host "Failures        : $failedCount" -ForegroundColor Red
Write-Host "==========================" -ForegroundColor Cyan
