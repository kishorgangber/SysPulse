# ============================================================
# AeroFleet Monitoring Agent (Native PowerShell Edition)
# Zero dependencies. Requires NO Python installation.
# Works out-of-the-box on all Windows domain computers.
# ============================================================

$ServerURL = "https://172.16.47.111:3443/api/report"
$IntervalSec = 5
$HeartbeatFile = "C:\AeroFleet\heartbeat.txt"

# Shared bearer token, authenticates this agent to the server over TLS. Protected by
# two things: it only reaches real machines via the code-signed agent distribution
# channel (see launch_agent.bat's signature check), and travels encrypted in transit.
$ApiToken = "***REMOVED-EXPOSED-AGENT-TOKEN***"

# Pinned server TLS certificate thumbprint - the agent trusts this SPECIFIC self-signed
# certificate and rejects anything else, including a validly-issued cert from a
# different source. This is real pinning, not a blanket "ignore all SSL errors" bypass,
# so a man-in-the-middle presenting any other certificate is refused.
$PinnedCertThumbprint = "D28D820454058129DF8225022CA1B915FBE48517"

[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
$certValidationCallback = {
    param($sender, $cert, $chain, $sslPolicyErrors)
    return $cert.GetCertHashString() -eq $PinnedCertThumbprint
}.GetNewClosure()
[System.Net.ServicePointManager]::ServerCertificateValidationCallback = $certValidationCallback

Write-Host "AeroFleet PowerShell Agent Started. Reporting to $ServerURL every $IntervalSec seconds."

# ============================================================
# Extended Inventory (Phase 2) - hardware/security/software/patch data.
# This runs on a SEPARATE, much slower cadence than the fast telemetry loop
# above, because several of these queries (esp. Windows Update search) are
# too slow/unreliable to run every 5 seconds without degrading the fast path
# that Phase 0/1 depend on. Every individual section is wrapped in its own
# try/catch so one failing query (e.g. no battery, BitLocker unavailable)
# never blocks the rest of the report.
# ============================================================
$ExtendedIntervalHours = 4
$ExtendedURL = $ServerURL -replace '/api/report$', '/api/report-extended'
$script:LastExtendedRun = [DateTime]::MinValue  # forces an immediate first run at startup

function Get-ExtendedInventory {
    $hostname = $env:COMPUTERNAME
    $inventory = @{ hostname = $hostname }

    # --- B4: Hardware asset register ---
    try {
        $cs = Get-WmiObject Win32_ComputerSystem
        $bios = Get-WmiObject Win32_BIOS
        $cpu = Get-WmiObject Win32_Processor | Select-Object -First 1
        $board = Get-WmiObject Win32_BaseBoard
        $inventory.hardware = @{
            manufacturer = $cs.Manufacturer
            model        = $cs.Model
            serial       = $bios.SerialNumber
            cpu          = $cpu.Name
            motherboard  = "$($board.Manufacturer) $($board.Product)"
            biosVersion  = $bios.SMBIOSBIOSVersion
        }
        # --- B5: Machine age (BIOS release date is a far better manufacture-date
        # proxy than OS install date, which just reflects the last reimage) ---
        try {
            $inventory.age = @{
                biosReleaseDate = $bios.ConverttoDateTime($bios.ReleaseDate).ToString('yyyy-MM-dd')
            }
        } catch { $inventory.age = @{ biosReleaseDate = $null } }
    } catch { $inventory.hardware = @{ error = $_.Exception.Message } }

    # --- B6: RAM slots / upgrade headroom ---
    try {
        $dimms = @(Get-WmiObject Win32_PhysicalMemory)
        $memArray = Get-WmiObject Win32_PhysicalMemoryArray | Select-Object -First 1
        $inventory.ram = @{
            totalSlots        = $memArray.MemoryDevices
            populatedSlots    = $dimms.Count
            totalRamGB        = [math]::Round((($dimms | Measure-Object -Property Capacity -Sum).Sum) / 1GB, 1)
            maxSupportedRamGB = [math]::Round($memArray.MaxCapacity / 1MB, 1)
        }
    } catch { $inventory.ram = @{ error = $_.Exception.Message } }

    # --- B1: SMART disk health ---
    $disks = @()
    try {
        foreach ($disk in @(Get-PhysicalDisk)) {
            $entry = @{ name = $disk.FriendlyName }
            try {
                $rel = $disk | Get-StorageReliabilityCounter
                $entry.temperatureC = $rel.Temperature
                $entry.wearPercent = $rel.Wear
                $entry.readErrorsTotal = $rel.ReadErrorsTotal
                $entry.powerOnHours = $rel.PowerOnHours
            } catch { $entry.reliabilityError = $_.Exception.Message }
            $disks += $entry
        }
    } catch { }
    $inventory.disks = $disks

    # --- B3: Battery health (gracefully absent on desktops) ---
    $battery = Get-WmiObject Win32_Battery -ErrorAction SilentlyContinue
    if (-not $battery) {
        $inventory.battery = @{ present = $false }
    } else {
        try {
            $designCap = Get-WmiObject -Namespace "root\wmi" -Class BatteryStaticData -ErrorAction Stop
            $fullCap = Get-WmiObject -Namespace "root\wmi" -Class BatteryFullChargedCapacity -ErrorAction Stop
            $wearPct = [math]::Round((1 - ($fullCap.FullChargedCapacity / $designCap.DesignedCapacity)) * 100, 1)
            $cycles = $null
            try { $cycles = (Get-WmiObject -Namespace "root\wmi" -Class BatteryCycleCount -ErrorAction Stop).CycleCount } catch {}
            $inventory.battery = @{
                present               = $true
                designCapacityMWh     = $designCap.DesignedCapacity
                fullChargeCapacityMWh = $fullCap.FullChargedCapacity
                wearPercent           = $wearPct
                cycleCount            = $cycles
            }
        } catch {
            $inventory.battery = @{ present = $true; error = $_.Exception.Message }
        }
    }

    # --- A6: Security posture ---
    $security = @{}
    try {
        $bl = @(Get-BitLockerVolume -ErrorAction Stop)
        $security.bitlocker = $bl | ForEach-Object { @{ drive = $_.MountPoint; protectionStatus = "$($_.ProtectionStatus)"; volumeStatus = "$($_.VolumeStatus)" } }
    } catch { $security.bitlocker = @() }
    try {
        $av = @(Get-CimInstance -Namespace "root\SecurityCenter2" -ClassName AntiVirusProduct -ErrorAction Stop)
        $security.antivirusProducts = $av | ForEach-Object { $_.displayName }
    } catch { $security.antivirusProducts = @() }
    try {
        $fw = Get-NetFirewallProfile -ErrorAction Stop
        $security.firewall = @{}
        foreach ($p in $fw) { $security.firewall[$p.Name] = ($p.Enabled -eq 1 -or $p.Enabled -eq $true) }
    } catch { $security.firewall = @{} }
    try {
        $admins = @(Get-LocalGroupMember -Group "Administrators" -ErrorAction Stop)
        $security.localAdmins = $admins | ForEach-Object { $_.Name }
    } catch { $security.localAdmins = @() }
    $inventory.security = $security

    # --- A7: Software inventory ---
    try {
        $paths = @(
            "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*",
            "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
        )
        $sw = Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -and $_.DisplayName.Trim() -ne "" } |
            Select-Object @{n='name';e={$_.DisplayName}}, @{n='version';e={$_.DisplayVersion}}, @{n='publisher';e={$_.Publisher}} |
            Sort-Object name -Unique
        $inventory.software = @($sw)
    } catch { $inventory.software = @() }

    # --- A5: Patch / Windows Update compliance ---
    $patches = @{}
    try {
        $rebootPending = (Test-Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending") -or
                         (Test-Path "HKLM:\SOFTWARE\Microsoft\WindowsUpdate\Auto Update\RebootRequired")
        $patches.rebootPending = $rebootPending
    } catch { $patches.rebootPending = $null }
    try {
        $lastHotfix = Get-HotFix | Sort-Object InstalledOn -Descending | Select-Object -First 1
        $patches.lastHotfixId = $lastHotfix.HotFixID
        $patches.lastHotfixDate = if ($lastHotfix.InstalledOn) { $lastHotfix.InstalledOn.ToString('yyyy-MM-dd') } else { $null }
    } catch { }
    try {
        # Online=$false searches Windows' own locally-cached update scan results rather
        # than reaching out to Windows Update/WSUS live - far faster and more reliable
        # across a fleet where not every machine has a clean path to an update server,
        # at the cost of relying on Windows' own last background scan being reasonably
        # current (which it manages on its own schedule regardless of this agent).
        $updateSession = New-Object -ComObject Microsoft.Update.Session
        $updateSearcher = $updateSession.CreateUpdateSearcher()
        $updateSearcher.Online = $false
        $result = $updateSearcher.Search("IsInstalled=0 and IsHidden=0")
        $patches.missingUpdatesCount = $result.Updates.Count
        $patches.searchMethod = "offline-cache"
    } catch {
        $patches.missingUpdatesCount = $null
        $patches.searchMethod = "failed"
    }
    $inventory.patches = $patches

    return $inventory
}

# Silently ensure Location framework services are active for non-interactive SYSTEM session
try {
    Set-ItemProperty -Path "HKLM:\SYSTEM\CurrentControlSet\Services\lfsvc\Service\Configuration" -Name "Status" -Value 1 -PropertyType DWord -Force -ErrorAction SilentlyContinue
    Set-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\location" -Name "Value" -Value "Allow" -PropertyType String -Force -ErrorAction SilentlyContinue
    Set-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\location\NonPackaged" -Name "Value" -Value "Allow" -PropertyType String -Force -ErrorAction SilentlyContinue
    Set-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Sensor\Overrides\{BFA79484-7B47-4831-9BA0-5A0594246548}" -Name "SensorPermission" -Value 1 -PropertyType DWord -Force -ErrorAction SilentlyContinue
    Start-Service -Name "lfsvc" -ErrorAction SilentlyContinue
} catch {}

while ($true) {
    try {
        $hostname = $env:COMPUTERNAME

        # 1. Gather Network Info (IP & MAC)
        $adapter = Get-WmiObject Win32_NetworkAdapterConfiguration | Where-Object { $_.IPEnabled } | Select-Object -First 1
        $ip_address = if ($adapter) { $adapter.IPAddress[0] } else { "N/A" }
        $mac_address = if ($adapter) { $adapter.MACAddress } else { "N/A" }

        # 2. Gather OS Info
        $os = Get-WmiObject Win32_OperatingSystem | Select-Object -First 1
        $displayVersion = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion" -ErrorAction SilentlyContinue).DisplayVersion
        if (-not $displayVersion) {
            $displayVersion = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion" -ErrorAction SilentlyContinue).ReleaseId
        }
        $os_name = "$($os.Caption) $($displayVersion) (Build $($os.BuildNumber))"

        # 3. CPU Usage
        $cpu = (Get-WmiObject Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
        $cpu_usage = if ($cpu) { [double]$cpu } else { 0.0 }

        # 4. RAM Usage
        $total_kb = $os.TotalVisibleMemorySize
        $free_kb = $os.FreePhysicalMemory
        $ram_total = [double]($total_kb / (1024*1024))
        $ram_used = [double](($total_kb - $free_kb) / (1024*1024))
        $ram_percent = [double](($ram_used / $ram_total) * 100)

        # 5. Uptime
        $uptime_sec = (Get-Date) - [Management.ManagementDateTimeConverter]::ToDateTime($os.LastBootUpTime)
        $uptime = [int]$uptime_sec.TotalSeconds

        # 6. Wi-Fi Details
        $wifi_status = "Disconnected"
        $wifi_signal = $null
        $wifi_ssid = ""
        $wifi_channel = $null
        $wifi_band = ""

        # Try netsh first (works on standard Windows 10/11 with location permission active)
        $wlan = netsh wlan show interfaces
        foreach ($line in $wlan) {
            $line = $line.Trim()
            if ($line -like "State*connected") { $wifi_status = "Connected" }
            elseif ($line -like "SSID*") { 
                if ($line -notlike "BSSID*") {
                    $wifi_ssid = ($line -split ":", 2)[1].Trim()
                }
            }
            elseif ($line -like "Signal*") {
                $wifi_signal = [int](($line -split ":", 2)[1].Trim().Replace("%", ""))
            }
            elseif ($line -like "Channel*") {
                $wifi_channel = [int](($line -split ":", 2)[1].Trim())
            }
            elseif ($line -like "Band*") {
                $wifi_band = ($line -split ":", 2)[1].Trim()
            }
        }

        # Fallback Wi-Fi Status & SSID check using Get-NetConnectionProfile (bypasses Windows 11 SYSTEM geolocation blocks)
        if ($wifi_status -eq "Disconnected") {
            $activeProfiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue
            foreach ($profile in $activeProfiles) {
                if ($profile.InterfaceAlias -like "*Wi-Fi*" -or $profile.InterfaceAlias -like "*Wireless*") {
                    $wifi_status = "Connected"
                    
                    # Try to extract the SSID from the network description signatures first
                    $signatures = Get-ChildItem "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\NetworkList\Signatures\Unmanaged" -ErrorAction SilentlyContinue
                    if (-not $signatures) {
                        $signatures = Get-ChildItem "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\NetworkList\Signatures\Managed" -ErrorAction SilentlyContinue
                    }
                    $sig_ssid = ""
                    if ($signatures) {
                        $sig_ssid = ($signatures | ForEach-Object { Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue } | Where-Object { $_.Description } | Select-Object -ExpandProperty Description -ErrorAction SilentlyContinue | Select-Object -First 1)
                    }
                    
                    $wifi_ssid = if ($sig_ssid) { $sig_ssid } else { $profile.Name }
                }
            }
        }

        # Fallback calculation of Wi-Fi Band if not reported by driver/OS
        if (-not $wifi_band -and $wifi_channel) {
            if ($wifi_channel -le 14) {
                $wifi_band = "2.4 GHz"
            } elseif ($wifi_channel -ge 36) {
                $wifi_band = "5 GHz"
            }
        }

        # 7. Drive Storage Info
        $disk_info = @()
        $disks = Get-WmiObject Win32_LogicalDisk -Filter "DriveType=3"
        foreach ($d in $disks) {
            $total = [double]($d.Size / (1024*1024*1024))
            $free = [double]($d.FreeSpace / (1024*1024*1024))
            $used = $total - $free
            $percent = 0.0
            if ($total -gt 0) {
                $percent = ($used / $total) * 100
            }
            
            # Determine SSD/HDD (works in Win 8 / Server 2012+)
            $driveLetter = $d.DeviceID.Replace(":", "")
            $disk_type = "SSD"
            $mediaType = Get-PhysicalDisk | Where-Object { $_.DeviceID -eq (Get-Partition -DriveLetter $driveLetter -ErrorAction SilentlyContinue).DiskNumber } -ErrorAction SilentlyContinue | Select-Object -ExpandProperty MediaType -ErrorAction SilentlyContinue
            if ($mediaType) {
                $disk_type = $mediaType
            }
            
            $disk_info += @{
                drive = $d.DeviceID
                total = $total
                used = $used
                percent = $percent
                type = $disk_type
            }
        }

        # 8. WHEA Errors
        $whea_errors = 0
        try {
            $whea_out = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-WHEA-Logger'; ID=@(19,47)} -ErrorAction SilentlyContinue | Measure-Object | Select-Object -ExpandProperty Count
            if ($whea_out) { $whea_errors = [int]$whea_out }
        } catch {}

        # 9. Build Payload
        $payload = @{
            hostname = $hostname
            ip_address = $ip_address
            mac_address = $mac_address
            os_name = $os_name
            uptime = $uptime
            cpu_usage = $cpu_usage
            ram_total = $ram_total
            ram_used = $ram_used
            ram_percent = $ram_percent
            wifi_status = $wifi_status
            wifi_signal = $wifi_signal
            wifi_ssid = $wifi_ssid
            wifi_channel = $wifi_channel
            wifi_band = $wifi_band
            whea_ram_errors = $whea_errors
            disk_info = $disk_info
        }

        $json = ConvertTo-Json $payload -Depth 4
        
        # 10. Post Payload
        $headers = @{ "Content-Type" = "application/json"; "Authorization" = "Bearer $ApiToken" }
        Invoke-RestMethod -Uri $ServerURL -Method Post -Body $json -Headers $headers -TimeoutSec 10 | Out-Null
        Write-Host "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] Telemetry sent successfully." -ForegroundColor Green
    }
    catch {
        Write-Host "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] Telemetry send failed: $($_.Exception.Message)" -ForegroundColor Red
    }

    # Heartbeat: only reached if this iteration completed (didn't hang inside the
    # try block above). launch_agent.bat uses this file's age to tell a genuinely
    # hung agent process apart from one that's alive and simply between reports.
    try { Get-Date -Format "o" | Out-File -FilePath $HeartbeatFile -Force -ErrorAction SilentlyContinue } catch {}

    # Extended inventory (Phase 2) - runs on its own slow cadence, entirely separate
    # from the fast telemetry above. Wrapped so a failure here never affects the main
    # loop's heartbeat or reporting cadence.
    if (((Get-Date) - $script:LastExtendedRun).TotalHours -ge $ExtendedIntervalHours) {
        try {
            $extendedPayload = Get-ExtendedInventory
            $extendedJson = ConvertTo-Json $extendedPayload -Depth 6
            $headers2 = @{ "Content-Type" = "application/json"; "Authorization" = "Bearer $ApiToken" }
            Invoke-RestMethod -Uri $ExtendedURL -Method Post -Body $extendedJson -Headers $headers2 -TimeoutSec 60 | Out-Null
            Write-Host "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] Extended inventory sent successfully." -ForegroundColor Cyan
        } catch {
            Write-Host "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] Extended inventory send failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
        $script:LastExtendedRun = Get-Date
    }

    Start-Sleep -Seconds $IntervalSec

}

# SIG # Begin signature block
# MIIGEAYJKoZIhvcNAQcCoIIGATCCBf0CAQExDzANBglghkgBZQMEAgEFADB5Bgor
# BgEEAYI3AgEEoGswaTA0BgorBgEEAYI3AgEeMCYCAwEAAAQQH8w7YFlLCE63JNLG
# KX7zUQIBAAIBAAIBAAIBAAIBADAxMA0GCWCGSAFlAwQCAQUABCAEDLZegvQmYby7
# DZ7ky3KRVel4/HxhziTW97/9om1W1aCCA1wwggNYMIICQKADAgECAhBNs6ZaLKPA
# gkEaihEv6qknMA0GCSqGSIb3DQEBCwUAMEQxCzAJBgNVBAYTAklOMRQwEgYDVQQK
# DAtLRyBJbnRlcm5hbDEfMB0GA1UEAwwWQWVyb0ZsZWV0IENvZGUgU2lnbmluZzAe
# Fw0yNjA3MTYxMDQ3NTRaFw0zMTA3MTYxMDU3NTNaMEQxCzAJBgNVBAYTAklOMRQw
# EgYDVQQKDAtLRyBJbnRlcm5hbDEfMB0GA1UEAwwWQWVyb0ZsZWV0IENvZGUgU2ln
# bmluZzCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAK6w1iZkr0b71P0S
# CkGGcM8/RXxr3LWJJ7WyoikJDyleK2v1txtPRplNwljzEaYvQ+A2rHOqkgdJW0ac
# IE/hlXsZph/f6esZZl4Vo3rZ/ARzqPisIY99cReeWlhA4F8f5y1o3oElsFLQxs8u
# nZZaiQk/Cxv0+ZqjhxqKau49JFvdNXBP6HAkPK+rpwaPfGsw58OAwWOEJQ24y1vW
# 2WJ0lu79JT/JmIU8lO0WZLOkoutP3xeqZ7O+ibGN8wHBIRYv6do/jK7eRsn+nWCW
# DlOhgGMshiyF5IBdwqeJ10PYicQ0/sBH/KgRg0yldNtnFiKg7GSpu1X7fjvYQo4v
# FuGDZUUCAwEAAaNGMEQwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUF
# BwMDMB0GA1UdDgQWBBSNsu8FfeKJ2TLHr9CyKY5QWvNDiDANBgkqhkiG9w0BAQsF
# AAOCAQEAlQACRiSgPKuB++f+xxv5GI8mAPi30EzDbbdTRoVderImxt8D9a+OOrxE
# krWc8XON7M9/VVRRcAsTqQHmNMAqbpk97e3rnGCHX4Gf6YozlF3cY21fRwxaetTK
# kFkalZTiz8FkA4N/DLJgChrvLmWKBOBdt+YTuKsOireqy3JnG7NmQOE98qwpZiWT
# WEI2vfCO4SUrk4F+uEyK5QrBUGXUOdamdkOluzWJD15H1XLZvRXUYrDqGQwX+Obc
# +Y8SVzMQ6dO+qEm9M5gb44UTfu3ZrJkgjNAuP9A1iJs2glCLklqyhJHtVgX0HTLa
# jD6cImcyqlogriLVH6IbU+d0tqbCBzGCAgowggIGAgEBMFgwRDELMAkGA1UEBhMC
# SU4xFDASBgNVBAoMC0tHIEludGVybmFsMR8wHQYDVQQDDBZBZXJvRmxlZXQgQ29k
# ZSBTaWduaW5nAhBNs6ZaLKPAgkEaihEv6qknMA0GCWCGSAFlAwQCAQUAoIGEMBgG
# CisGAQQBgjcCAQwxCjAIoAKAAKECgAAwGQYJKoZIhvcNAQkDMQwGCisGAQQBgjcC
# AQQwHAYKKwYBBAGCNwIBCzEOMAwGCisGAQQBgjcCARUwLwYJKoZIhvcNAQkEMSIE
# INItOilAWIG/kfbQMquOqIUuSg5ghqn7YTHBdGuxwGGdMA0GCSqGSIb3DQEBAQUA
# BIIBABN8hT4YSf3rDPja1NYrhNQWcrNZ3BvLEaX1K5XRoj0dkqu1xOrBeCtO0j9k
# 9A9Qr/17xIb4LIMP02+sLK3QsUsT8NO51b4u5j1xdfH4BSV5RJv6kPIusrqR83FP
# puBBdZiCFLTioKVKY4nLQWMHVaY8A2TR6Xq0WDZN8Mn1KXou72XMB0JB4IsYDGhh
# zQFaTmHsHBUJqUn6XNoocu3HG17jrXGtMH+gXMobM60qBjFGaVpv1pEX6xH3tWiT
# JoiIuyO1OJtrmEuRqm0//64JQLZXA6RA5AjAjl5d8C/Pq5drlTfWseV16d5LDeQt
# 04ZEl9OEsMciLjEMAErJZqeJs+Y=
# SIG # End signature block
