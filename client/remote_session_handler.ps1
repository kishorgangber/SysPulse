# ============================================================
# AeroFleet - Remote screen session consent orchestrator (Feature D3)
#
# Launched DETACHED by agent.ps1 (still running as SYSTEM, same as agent.ps1
# itself) the moment a pending remote session shows up in a telemetry report
# response - runs independently so the 5s telemetry loop is never blocked
# waiting on a consent decision.
#
# Responsibilities, in order:
#   1. Show the REQUIRED on-screen consent prompt to the logged-in user (via
#      a scheduled task bound to their session, since a SYSTEM process can't
#      show UI directly in a user's desktop - Session 0 isolation).
#   2. Report the consent decision back to the server.
#   3. If approved: launch remote_session_runner.ps1 - the actual screen-
#      capture/input-injection loop - bound to that SAME logged-in user's
#      session (not SYSTEM), for the same reason as step 1.
#   4. Wait for the runner to finish, then clean up its scheduled task.
# ============================================================

param(
    [Parameter(Mandatory=$true)][string]$SessionId,
    [Parameter(Mandatory=$true)][string]$ServerUrl,
    [Parameter(Mandatory=$true)][string]$ApiToken,
    [string]$RequestedBy = "an administrator"
)

$ErrorActionPreference = 'Continue'
$ApiBase = $ServerUrl -replace '/api/report$', '/api'
$Headers = @{ "Authorization" = "Bearer $ApiToken" }
$LocalDir = "C:\AeroFleet"
if (-not (Test-Path $LocalDir)) { New-Item -ItemType Directory -Path $LocalDir -Force | Out-Null }

# This script is launched as a SEPARATE process from agent.ps1 (detached via
# Start-Process), so it does NOT inherit agent.ps1's certificate-pinning
# override even though both run as SYSTEM - .NET's ServerCertificateValidationCallback
# is process-wide, not machine-wide. Without this block every Invoke-RestMethod
# call below fails TLS trust validation against the server's self-signed cert.
# Must match agent.ps1's $PinnedCertThumbprint exactly.
$PinnedCertThumbprint = "D28D820454058129DF8225022CA1B915FBE48517"
[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
$certValidationCallback = {
    param($sender, $cert, $chain, $sslPolicyErrors)
    return $cert.GetCertHashString() -eq $PinnedCertThumbprint
}.GetNewClosure()
[System.Net.ServicePointManager]::ServerCertificateValidationCallback = $certValidationCallback

function Get-CurrentInteractiveUser {
    # Win32_ComputerSystem.UserName is unreliable under RDP/Fast User Switching
    # (it can report stale or empty values), so prefer the owner of the
    # explorer.exe process actually running in a logged-on desktop session -
    # that only exists when someone is genuinely interactively logged in.
    try {
        $explorerProcs = Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" -ErrorAction Stop
        foreach ($proc in $explorerProcs) {
            $ownerInfo = Invoke-CimMethod -InputObject $proc -MethodName GetOwner -ErrorAction Stop
            if ($ownerInfo.ReturnValue -eq 0 -and $ownerInfo.User) {
                $domain = if ($ownerInfo.Domain) { $ownerInfo.Domain } else { $env:COMPUTERNAME }
                return "$domain\$($ownerInfo.User)"
            }
        }
    } catch { }

    # Fall back to Win32_ComputerSystem.UserName if explorer.exe enumeration
    # didn't turn up anything (e.g. WMI access issue) - better than nothing.
    try {
        $username = (Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).UserName
        if ($username) { return $username }
    } catch { }

    return $null
}

function Show-ConsentPrompt {
    param([string]$RequestedBy, [string]$CurrentUser, [int]$TimeoutSeconds = 30)

    $resultFile = Join-Path $LocalDir "consent_result_$([Guid]::NewGuid().ToString('N')).txt"
    $promptScript = Join-Path $LocalDir "consent_prompt_$([Guid]::NewGuid().ToString('N')).ps1"
    $taskName = "AeroFleetConsent_$([Guid]::NewGuid().ToString('N').Substring(0,8))"

    # Single-quoted-style construction (backtick-escaped $ inside the here-
    # string) so $RequestedBy is embedded as plain text, not re-interpreted -
    # it's admin-username text, not attacker input, but there's no reason to
    # take a chance either.
    $safeRequestedBy = $RequestedBy -replace '"', "'"
    $promptBody = @"
Add-Type -AssemblyName System.Windows.Forms
`$result = [System.Windows.Forms.MessageBox]::Show(
    "IT Administrator ($safeRequestedBy) has requested a remote support session on this computer.``n``nThey will be able to VIEW YOUR SCREEN and CONTROL your mouse/keyboard if you allow this.``n``nAllow remote access?",
    "AeroFleet Remote Support Request",
    [System.Windows.Forms.MessageBoxButtons]::YesNo,
    [System.Windows.Forms.MessageBoxIcon]::Warning
)
`$result.ToString() | Out-File -FilePath '$resultFile' -Encoding utf8 -Force
"@
    $promptBody | Out-File -FilePath $promptScript -Encoding utf8 -Force

    try {
        schtasks.exe /Create /TN $taskName /TR "powershell.exe -NoProfile -WindowStyle Normal -ExecutionPolicy Bypass -File `"$promptScript`"" /SC ONCE /ST 00:00 /RU $CurrentUser /IT /F | Out-Null
        schtasks.exe /Run /TN $taskName | Out-Null

        $waited = 0
        while (-not (Test-Path $resultFile) -and $waited -lt $TimeoutSeconds) {
            Start-Sleep -Seconds 1
            $waited++
        }

        if (Test-Path $resultFile) {
            $response = (Get-Content $resultFile -Raw).Trim()
            return $response -eq 'Yes'
        }
        return $false # timeout with no response = decline, fail safe
    } finally {
        schtasks.exe /Delete /TN $taskName /F 2>$null | Out-Null
        Remove-Item $promptScript -Force -ErrorAction SilentlyContinue
        Remove-Item $resultFile -Force -ErrorAction SilentlyContinue
    }
}

function Report-Consent([bool]$Consent) {
    try {
        $body = ConvertTo-Json @{ consent = $Consent }
        Invoke-RestMethod -Uri "$ApiBase/remote-session/$SessionId/consent" -Method Post -Headers $Headers -Body $body -ContentType "application/json" -TimeoutSec 10 | Out-Null
    } catch {
        Write-Output "Failed to report consent decision: $($_.Exception.Message)"
    }
}

# --- Main ---
$currentUser = Get-CurrentInteractiveUser
if (-not $currentUser) {
    Write-Output "No interactive user logged in - cannot request consent. Declining session $SessionId."
    Report-Consent -Consent $false
    exit 0
}

$consentGiven = Show-ConsentPrompt -RequestedBy $RequestedBy -CurrentUser $currentUser
Report-Consent -Consent $consentGiven

if (-not $consentGiven) {
    Write-Output "Remote session $SessionId declined or timed out."
    exit 0
}

Write-Output "Remote session $SessionId approved by user - starting runner for $currentUser."

# The runner script must already be present locally (deployed alongside
# agent.ps1 - see docs/admin-guide.md's deployment section). This handler
# does not fetch it over the network itself, consistent with agent.ps1's own
# "staging + verify before trusting" update model rather than pulling and
# running a fresh copy on every session.
$runnerScript = Join-Path $LocalDir "remote_session_runner.ps1"
if (-not (Test-Path $runnerScript)) {
    Write-Output "FAILED: remote_session_runner.ps1 not found at $runnerScript - deploy it alongside agent.ps1 first."
    exit 1
}

$runnerTaskName = "AeroFleetRemoteRunner_$($SessionId.Substring(0,8))"
$runnerArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runnerScript`" -SessionId $SessionId -ApiBase `"$ApiBase`" -ApiToken `"$ApiToken`""

schtasks.exe /Create /TN $runnerTaskName /TR "powershell.exe $runnerArgs" /SC ONCE /ST 00:00 /RU $currentUser /IT /F | Out-Null
schtasks.exe /Run /TN $runnerTaskName | Out-Null

# Wait for the runner to finish (it runs for the session's duration, capped
# at 20 minutes internally) before cleaning up its scheduled task.
Start-Sleep -Seconds 5
$maxWaitSeconds = 21 * 60
$waited = 0
while ($waited -lt $maxWaitSeconds) {
    $stillRunning = schtasks.exe /Query /TN $runnerTaskName /FO LIST 2>$null | Select-String "Status:\s+Running"
    if (-not $stillRunning) { break }
    Start-Sleep -Seconds 15
    $waited += 15
}
schtasks.exe /Delete /TN $runnerTaskName /F 2>$null | Out-Null

Write-Output "Remote session $SessionId handler finished."
# SIG # Begin signature block
# MIIGEAYJKoZIhvcNAQcCoIIGATCCBf0CAQExDzANBglghkgBZQMEAgEFADB5Bgor
# BgEEAYI3AgEEoGswaTA0BgorBgEEAYI3AgEeMCYCAwEAAAQQH8w7YFlLCE63JNLG
# KX7zUQIBAAIBAAIBAAIBAAIBADAxMA0GCWCGSAFlAwQCAQUABCA2WiJJQ+nsNP4g
# 0U4pWRuTnzFeJGJM8IRYPVCMTQolzKCCA1wwggNYMIICQKADAgECAhBNs6ZaLKPA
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
# IIAGuqwTNudJtnQ8IK8do0oUo5UrUPJ1GYqCxRzSvQLYMA0GCSqGSIb3DQEBAQUA
# BIIBAAd9Piqu8nv4zWtDIUy81ozWluvB3WUiUSbA6qTP1zGtUpZpLRKZ+wVLU5GG
# UTSxdBk2TbliNr51ZGvllBaGjDPBA/9IP9evk13YOjskIGQRssX2MFd44FonvtpP
# 9OuLVD0aD0RI2c+MhZEP7wTUFTHI7nkWussv2kwYwLe8TJi5sMLZjh+1xyKrQGDg
# CI0rJEJ5Evx2J8Px/WIBCGjHFD7xFm6UCaCEqtfqvdf20glawpxO1baZoY6gUXDs
# xzlNJsShIt6nrAmAwE1hnGEQOPCypH77E/SE1RusOBd5w/TKM5wtCKIerhsjduzC
# Abu2DxpAp/2xXHaot5SJw6Oyzsk=
# SIG # End signature block
