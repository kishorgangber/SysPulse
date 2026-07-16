# ============================================================
# AeroFleet - Non-Domain Device Discovery
# Finds devices connected to the corporate Wi-Fi / network that
# are NOT domain-joined, by cross-referencing DHCP leases against
# the Active Directory computer list. Read-only: no deployment,
# no changes to any device. Writes a JSON snapshot the dashboard
# server reads and serves via /api/non-domain-devices.
# ============================================================

param(
    [string]$DomainController = "KG-DC.kg.local",
    [string]$DhcpScopeId = "172.16.32.0",
    [string]$OutFile = (Join-Path $PSScriptRoot "non_domain_devices.json")
)

$username = "kg\it.support"
$password = "00000"
$passSecure = ConvertTo-SecureString $password -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential($username, $passSecure)

try {
    $remoteData = Invoke-Command -ComputerName $DomainController -Credential $cred -Authentication Negotiate -ArgumentList $DhcpScopeId -ScriptBlock {
        param($ScopeId)
        Import-Module ActiveDirectory -ErrorAction Stop
        Import-Module DhcpServer -ErrorAction Stop

        $computers = Get-ADComputer -Filter { Enabled -eq $true } | Select-Object -ExpandProperty Name
        $leases = Get-DhcpServerv4Lease -ScopeId $ScopeId -ErrorAction Stop |
            Select-Object IPAddress, HostName, ClientId, LeaseExpiryTime

        [PSCustomObject]@{
            Computers = $computers
            Leases    = $leases
        }
    } -ErrorAction Stop
} catch {
    Write-Error "Discovery failed: $($_.Exception.Message)"
    exit 1
}

$adComputers = $remoteData.Computers | ForEach-Object { $_.Trim().ToUpper() }

# Device-type exclusion: phones, tablets, VoIP handsets, signage, network gear, Macs -
# these can't run the Windows PowerShell agent and aren't meaningful "PC" candidates.
$excludePatterns = 'iPhone|iPad|Android|OnePlus|Redmi|Xiaomi|Samsung|Galaxy|OPPO|Vivo|Realme|Moto|Pixel|Huawei|Honor|Nokia|SM-|CPH|RMX|POCO|Nord|TECNO|Infinix|iQOO|Echo|FireTV|Roku|Chromecast|PS4|PS5|Xbox|^TAB|Tablet|GRP26|GRP16|GXP16|GXV3|Grandstream|Yealink|SIP-T|Interactive Signage|^FFB[0-9]|Hub[0-9]Sw|Switch|^AP-|Printer|EPSON|Canon|HPLaser|MFP-|^V[0-9]{4}$|^I[0-9]{4}$|-s-|''s-|iMac|MacBook|Archer_|itel-'

# Naming pattern used by this org's managed fleet (see AD computer names) - devices matching
# this pattern but missing from AD are very likely company assets that fell off the domain.
$companyPattern = '^(KG|GC|WLSRT|FACET|BS)'

# Windows auto-generates hostnames in these forms on setup - phones/tablets never get named
# this way, so a match here is a strong, naming-convention-independent signal of a real PC.
$windowsAutoNamePattern = '^(DESKTOP|LAPTOP|LAP)-'

$candidates = @()
foreach ($lease in $remoteData.Leases) {
    $shortName = ($lease.HostName -replace '\.kg\.local$', '').ToUpper()
    if ([string]::IsNullOrWhiteSpace($shortName) -or $shortName -eq 'BAD_ADDRESS') { continue }
    if ($adComputers -contains $shortName) { continue }          # domain-joined, already monitored
    if ($shortName -match $excludePatterns) { continue }         # phone/tablet/VoIP/signage/etc.

    $category = if ($shortName -match $companyPattern) { 'company' } else { 'other' }
    $strongPcSignal = ($category -eq 'company') -or ($shortName -match $windowsAutoNamePattern)

    $candidates += [PSCustomObject]@{
        hostname       = $shortName
        ip_address     = $lease.IPAddress.ToString()
        mac_address    = ($lease.ClientId -replace '-', ':').ToUpper()
        category       = $category
        lease_expiry   = $lease.LeaseExpiryTime.ToString("yyyy-MM-dd HH:mm:ss")
        strongPcSignal = $strongPcSignal
    }
}

# Hostname patterns alone still let phones through (e.g. a phone just named after its
# owner, like "Ken" or "Jeetu"). For anything without a strong PC naming signal, confirm
# it's actually a PC via ping TTL: Windows defaults to TTL 128, while Android/iOS/Linux
# (i.e. virtually every phone) defaults to TTL 64. Unreachable ambiguous devices are
# dropped rather than guessed at, since the user explicitly does not want phones showing up.
$devices = @()
foreach ($c in $candidates) {
    if ($c.strongPcSignal) {
        $devices += $c | Select-Object hostname, ip_address, mac_address, category, lease_expiry
        continue
    }

    $ttl = $null
    try {
        $reply = Get-CimInstance -Query "SELECT * FROM Win32_PingStatus WHERE Address = '$($c.ip_address)' AND Timeout = 800" -ErrorAction Stop
        if ($reply -and $reply.StatusCode -eq 0) { $ttl = $reply.ResponseTimeToLive }
    } catch {}

    if ($ttl -ne $null -and $ttl -ge 100) {
        $devices += $c | Select-Object hostname, ip_address, mac_address, category, lease_expiry
    }
    # else: no reply, or TTL indicates a non-Windows device (phone/tablet/etc.) - excluded
}

$output = [PSCustomObject]@{
    generated_at = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    total        = $devices.Count
    devices      = $devices
}

$json = $output | ConvertTo-Json -Depth 6
# Write plain UTF-8 without a BOM - Out-File -Encoding utf8 in Windows PowerShell 5.1
# always prepends a BOM, which breaks Node's JSON.parse on the reading side.
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "Wrote $($devices.Count) non-domain devices to $OutFile"
