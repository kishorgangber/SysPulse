# ============================================================
# AeroFleet GPO Full Deployment Script
# Runs ON THE DOMAIN CONTROLLER via Invoke-Command
# Creates GPO, configures Scheduled Task preference, links to domain
# ============================================================

param(
    [string]$ServerIP   = "172.16.47.111",
    [string]$SharePath  = "\\172.16.47.111\Sharing\monitoring-dashboard\client",
    [string]$GPOName    = "AeroFleet Monitoring Agent",
    [string]$Domain     = "kg.local"
)

Import-Module GroupPolicy -ErrorAction Stop
Import-Module ActiveDirectory -ErrorAction Stop

Write-Host "`n[1/6] Checking if GPO '$GPOName' already exists..." -ForegroundColor Yellow
$existingGPO = Get-GPO -Name $GPOName -ErrorAction SilentlyContinue
if ($existingGPO) {
    Write-Host "      GPO already exists (ID: $($existingGPO.Id)). Will update it." -ForegroundColor Cyan
    $gpo = $existingGPO
} else {
    Write-Host "      Creating new GPO..." -ForegroundColor Yellow
    $gpo = New-GPO -Name $GPOName -Comment "AeroFleet system monitoring agent deployment"
    Write-Host "      GPO created: $($gpo.Id)" -ForegroundColor Green
}

Write-Host "`n[2/6] Linking GPO to domain root..." -ForegroundColor Yellow
$domainDN = (Get-ADDomain).DistinguishedName
try {
    New-GPLink -Name $GPOName -Target $domainDN -LinkEnabled Yes -ErrorAction Stop
    Write-Host "      GPO linked to $domainDN" -ForegroundColor Green
} catch {
    if ($_.Exception.Message -match "already") {
        Write-Host "      GPO link already exists." -ForegroundColor Cyan
        Set-GPLink -Name $GPOName -Target $domainDN -LinkEnabled Yes
    } else {
        Write-Host "      Warning: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

Write-Host "`n[3/6] Building Scheduled Task XML preference..." -ForegroundColor Yellow

# Build the GPO Scheduled Task XML (GPP format)
$taskXml = @"
<?xml version="1.0" encoding="utf-8"?>
<ScheduledTasks clsid="{CC63F200-7309-4ba0-B154-A71CD118DBCC}">
  <TaskV2 clsid="{D8896631-B747-47a7-84A6-C155337F3BC8}"
          name="AeroFleet\MonitoringAgent"
          image="0"
          changed="2024-01-01 00:00:00"
          uid="{$(New-Guid)}"
          userContext="0"
          removePolicy="0">
    <Properties action="C"
                name="AeroFleet\MonitoringAgent"
                runAs="NT AUTHORITY\System"
                logonType="S4U">
      <Task version="1.3">
        <RegistrationInfo>
          <Description>AeroFleet Monitoring Agent - Reports CPU, RAM, Disk, WiFi to central dashboard</Description>
          <URI>\AeroFleet\MonitoringAgent</URI>
        </RegistrationInfo>
        <Principals>
          <Principal id="Author">
            <UserId>NT AUTHORITY\System</UserId>
            <LogonType>S4U</LogonType>
            <RunLevel>HighestAvailable</RunLevel>
          </Principal>
        </Principals>
        <Settings>
          <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
          <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
          <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
          <AllowHardTerminate>true</AllowHardTerminate>
          <StartWhenAvailable>true</StartWhenAvailable>
          <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
          <AllowStartOnDemand>true</AllowStartOnDemand>
          <Enabled>true</Enabled>
          <Hidden>true</Hidden>
          <Priority>7</Priority>
          <RestartOnFailure>
            <Interval>PT1M</Interval>
            <Count>3</Count>
          </RestartOnFailure>
          <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
        </Settings>
        <Triggers>
          <BootTrigger>
            <Enabled>true</Enabled>
            <Delay>PT1M</Delay>
          </BootTrigger>
          <TimeTrigger>
            <StartBoundary>2024-01-01T00:05:00</StartBoundary>
            <Repetition>
              <Interval>PT10M</Interval>
              <StopAtDurationEnd>false</StopAtDurationEnd>
            </Repetition>
            <Enabled>true</Enabled>
          </TimeTrigger>
        </Triggers>
        <Actions>
          <Exec>
            <Command>cmd.exe</Command>
            <Arguments>/c "\\$ServerIP\Sharing\monitoring-dashboard\client\launch_agent.bat" >> "C:\AeroFleet\gpo_task.log" 2>&amp;1</Arguments>
          </Exec>
        </Actions>
      </Task>
    </Properties>
  </TaskV2>
</ScheduledTasks>
"@

Write-Host "`n[4/6] Writing Scheduled Task preference to GPO registry..." -ForegroundColor Yellow

# Find the GPO's machine preferences folder in SYSVOL
$gpoId       = $gpo.Id.ToString("B").ToUpper()
$sysvolPath  = "\\$Domain\SYSVOL\$Domain\Policies\$gpoId\Machine\Preferences\ScheduledTasks"

if (-not (Test-Path $sysvolPath)) {
    New-Item -Path $sysvolPath -ItemType Directory -Force | Out-Null
    Write-Host "      Created directory: $sysvolPath" -ForegroundColor Green
}

$xmlFile = Join-Path $sysvolPath "ScheduledTasks.xml"
$taskXml | Out-File -FilePath $xmlFile -Encoding UTF8 -Force
Write-Host "      Wrote ScheduledTasks.xml to: $xmlFile" -ForegroundColor Green

Write-Host "`n[5/6] Enabling Computer Configuration > Preferences extension..." -ForegroundColor Yellow
# Set the GPO extension GUIDs so Group Policy client knows to process Scheduled Tasks prefs
$gpoPath = "\\$Domain\SYSVOL\$Domain\Policies\$gpoId\Machine"
$gptIni  = Join-Path $gpoPath "..\..\$gpoId\GPT.INI"
if (Test-Path $gptIni) {
    $content = Get-Content $gptIni -Raw
    $taskExtGuid  = "[{AADCED64-746C-4633-A97C-D61349046527}{CAB54552-DEEA-4691-817E-ED4A4D1AFC72}]"
    if ($content -notmatch "AADCED64") {
        # Append to gpcmachineextensionnames
        $content = $content -replace "(gpcmachineextensionnames=\[?[^\]]*\]?)", "`$1$taskExtGuid"
        $content | Set-Content $gptIni -Force
        Write-Host "      GPT.INI extension GUIDs updated." -ForegroundColor Green
    } else {
        Write-Host "      GPT.INI extension GUIDs already set." -ForegroundColor Cyan
    }

    # Update Active Directory object gPCMachineExtensionNames attribute
    try {
        $gpoDn = "LDAP://CN=$gpoId,CN=Policies,CN=System,$domainDN"
        $gpoObj = [ADSI]$gpoDn
        $extVal = "[{35378EAC-683F-11D2-A89A-00C04FBBCFA2}{D02B1F72-3407-48AE-BA88-E52372CA646F}][{AADCED64-746C-4633-A97C-D61349046527}{CAB54552-DEEA-4691-817E-ED4A4D1AFC72}]"
        $gpoObj.Put("gPCMachineExtensionNames", $extVal)
        $gpoObj.SetInfo()
        Write-Host "      Active Directory GPC extension names updated." -ForegroundColor Green
    } catch {
        Write-Host "      Warning: Failed to update AD GPC extension names: $_" -ForegroundColor Yellow
    }
}

Write-Host "`n[6/6] Forcing GPO version increment (triggers client refresh)..." -ForegroundColor Yellow
Set-GPRegistryValue -Name $GPOName -Key "HKLM\Software\AeroFleet" -ValueName "DeployedAt" -Type String -Value (Get-Date -Format "yyyy-MM-dd HH:mm:ss") | Out-Null
Write-Host "      Version incremented." -ForegroundColor Green

Write-Host "`n============================================================" -ForegroundColor Cyan
Write-Host "  DEPLOYMENT COMPLETE!" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  GPO Name : $GPOName" -ForegroundColor White
Write-Host "  GPO ID   : $($gpo.Id)" -ForegroundColor White
Write-Host "  Linked to: $domainDN" -ForegroundColor White
Write-Host ""
Write-Host "  All domain PCs will receive this GPO on next:" -ForegroundColor White
Write-Host "  - Reboot  (Boot trigger fires agent after 1 min)" -ForegroundColor White
Write-Host "  - Or run 'gpupdate /force' on any PC to test now" -ForegroundColor White
Write-Host "============================================================`n" -ForegroundColor Cyan
