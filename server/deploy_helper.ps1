param($pc)
$username = "kg\it.support"
$password = "741"
$passSecure = ConvertTo-SecureString $password -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential($username, $passSecure)

$destShare = "\\$pc\C$"
$destDir = "$destShare\AeroFleet"
$srcBat = "e:\Sharing\monitoring-dashboard\client\launch_agent.bat"
$srcPs1 = "e:\Sharing\monitoring-dashboard\client\agent.ps1"

try {
    # Mount share
    $netuse = cmd.exe /c "net use $destShare $password /user:$username /y 2>&1"
    if ($LASTEXITCODE -ne 0) { throw "Net use failed: $netuse" }
    
    # Copy files
    if (-not (Test-Path $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
    Copy-Item $srcBat -Destination "$destDir\launch_agent.bat" -Force -ErrorAction Stop
    Copy-Item $srcPs1 -Destination "$destDir\agent.ps1" -Force -ErrorAction Stop
    
    # Kill old running powershell agent processes on remote machine
    # Use taskkill via WMI to be aggressive
    Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList "cmd.exe /c taskkill /F /IM powershell.exe" -ComputerName $pc -Credential $cred -ErrorAction SilentlyContinue | Out-Null
    
    # Delete legacy task and watchdog task to clear stuck states
    Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList "cmd.exe /c schtasks /Delete /TN AeroFleet\WatchdogRestart /F" -ComputerName $pc -Credential $cred -ErrorAction SilentlyContinue | Out-Null
    Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList "cmd.exe /c schtasks /Delete /TN AeroFleet\MonitoringAgent /F" -ComputerName $pc -Credential $cred -ErrorAction SilentlyContinue | Out-Null
    
    # Start launch_agent.bat via WMI to re-register tasks and start agent
    $res = Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList "cmd.exe /c C:\AeroFleet\launch_agent.bat" -ComputerName $pc -Credential $cred -ErrorAction Stop
    
    cmd.exe /c "net use $destShare /delete /y" | Out-Null
    Write-Output "$pc : Success"
} catch {
    cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null
    Write-Output "$pc : Failed - $($_.Exception.Message)"
}
