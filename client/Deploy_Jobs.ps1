$username = "kg\it.support"
$password = "00000"

Write-Host "1. Fetching active computer list from Domain Controller..." -ForegroundColor Yellow
$passSecure = ConvertTo-SecureString $password -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential($username, $passSecure)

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
$computers = $computers | ForEach-Object { $_.Trim() }

Write-Host "Total active domain PCs: $($computers.Count)"

Write-Host "2. Scanning for online computers..." -ForegroundColor Yellow
$online = @()
$pingers = @()
$batchSize = 100
for ($i = 0; $i -lt $computers.Count; $i += $batchSize) {
    $batch = $computers[$i..($i + $batchSize - 1)] | Where-Object { $_ -ne $null }
    $batchPingers = @()
    foreach ($c in $batch) {
        $p = New-Object System.Net.NetworkInformation.Ping
        $batchPingers += New-Object PSObject -Property @{ Computer = $c; Task = $p.SendPingAsync($c, 600) }
    }
    try { [System.Threading.Tasks.Task]::WaitAll($batchPingers.Task) } catch {}
    foreach ($p in $batchPingers) {
        try {
            if ($p.Task.Result.Status -eq "Success") { $online += $p.Computer }
        } catch {}
    }
}
Write-Host "Found $($online.Count) online machines."

Write-Host "3. Spawning deployment jobs in parallel..." -ForegroundColor Yellow
$srcAgent = "E:\Sharing\monitoring-dashboard\client\agent.ps1"
$srcBat = "E:\Sharing\monitoring-dashboard\client\launch_agent.bat"

$jobs = @()
$maxConcurrent = 25

foreach ($pc in $online) {
    # Throttling active jobs
    while (($jobs | Where-Object { $_.State -eq "Running" }).Count -ge $maxConcurrent) {
        Start-Sleep -Milliseconds 200
    }
    
    $jobs += Start-Job -ScriptBlock {
        param($pc, $srcAgent, $srcBat, $username, $password)
        $destShare = "\\$pc\C$"
        $destDir = "$destShare\AeroFleet"
        try {
            # Authenticate the SMB share using net use
            $netUseCmd = "net use $destShare $password /user:$username /y"
            $netUseRes = cmd.exe /c $netUseCmd 2>&1
            
            if (-not (Test-Path $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
            Copy-Item $srcBat -Destination "$destDir\launch_agent.bat" -Force
            
            $taskName = "AeroFleetAgentTrigger"
            $cmdCreate = "schtasks.exe /Create /S $pc /U $username /P $password /SC ONCE /TN $taskName /TR C:\AeroFleet\launch_agent.bat /ST 00:00 /RU SYSTEM /RL HIGHEST /F"
            $createRes = cmd.exe /c $cmdCreate 2>&1
            if ($createRes -match "SUCCESS") {
                cmd.exe /c "schtasks.exe /Run /S $pc /U $username /P $password /TN $taskName" | Out-Null
                cmd.exe /c "schtasks.exe /Delete /S $pc /U $username /P $password /TN $taskName /F" | Out-Null
                cmd.exe /c "net use $destShare /delete /y" | Out-Null
                return "$pc : Success"
            } else {
                cmd.exe /c "net use $destShare /delete /y" | Out-Null
                return "$pc : Failed - task creation: $createRes"
            }
        } catch {
            cmd.exe /c "net use $destShare /delete /y" | Out-Null
            return "$pc : Failed - $($_.Exception.Message)"
        }
    } -ArgumentList $pc, $srcAgent, $srcBat, $username, $password
}

Write-Host "Waiting for all jobs to complete..." -ForegroundColor Yellow
$jobs | Wait-Job | Out-Null

Write-Host ""
Write-Host "=== RESULTS ===" -ForegroundColor Cyan
foreach ($j in $jobs) {
    $res = Receive-Job -Job $j
    if ($res -match "Success") {
        Write-Host "  [OK] $res" -ForegroundColor Green
    } else {
        Write-Host "  [FAIL] $res" -ForegroundColor Red
    }
    Remove-Job $j
}
