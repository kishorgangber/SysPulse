# ============================================================
# AeroFleet - Remote screen view/control session runner (Feature D3)
#
# Runs INSIDE the logged-in user's session (launched by
# remote_session_handler.ps1 via a scheduled task bound to that user, NOT
# SYSTEM) - screen capture and input injection both need to operate in that
# session's actual desktop context to work at all, the same reason the
# consent dialog needed the same trick. Only ever starts after the user has
# explicitly approved the on-screen consent prompt.
#
# Protocol: plain HTTP POST, not a WebSocket - PowerShell doesn't have clean
# native WebSocket client support the way a browser does. Each frame POST's
# response carries any pending input events to inject, so one round trip
# does both jobs. This means genuine latency (typically a few hundred ms per
# round trip, not real-time) - an honest limitation of this transport choice,
# not a bug.
#
# Scope limits, stated plainly:
#   - Primary monitor only (no multi-monitor support).
#   - Keyboard: any printable Unicode character (via KEYEVENTF_UNICODE, which
#     sidesteps needing a virtual-key-code table for every possible
#     character/layout) plus a fixed set of named special keys below. No
#     modifier-key combinations (Ctrl+C etc.) - a real gap, not attempted here.
# ============================================================

param(
    [Parameter(Mandatory=$true)][string]$SessionId,
    [Parameter(Mandatory=$true)][string]$ApiBase,
    [Parameter(Mandatory=$true)][string]$ApiToken
)

$ErrorActionPreference = 'Stop'
$FrameIntervalMs = 400          # ~2.5 fps - a deliberate ceiling given the HTTP round-trip transport
$MaxSessionMinutes = 20         # hard safety cap regardless of activity
$JpegQuality = 40               # low quality keeps frame size small over the polling transport

# This script runs in its OWN process (launched via scheduled task, bound to
# the interactive user, not SYSTEM), so like remote_session_handler.ps1 it
# does not inherit agent.ps1's certificate-pinning override - must be set up
# again here or every frame-post/input-poll round trip fails TLS validation
# against the server's self-signed certificate. Must match agent.ps1's
# $PinnedCertThumbprint exactly.
$PinnedCertThumbprint = "D28D820454058129DF8225022CA1B915FBE48517"
[System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
$certValidationCallback = {
    param($sender, $cert, $chain, $sslPolicyErrors)
    return $cert.GetCertHashString() -eq $PinnedCertThumbprint
}.GetNewClosure()
[System.Net.ServicePointManager]::ServerCertificateValidationCallback = $certValidationCallback

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;

public class AeroFleetInput {
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public int type; public InputUnion U; }

    public const int INPUT_MOUSE = 0;
    public const int INPUT_KEYBOARD = 1;
    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);
}
"@

$InputSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type]"AeroFleetInput+INPUT")

# Named special keys the dashboard's keyboard capture can send - anything NOT
# in this map is treated as a single printable Unicode character instead
# (see Send-KeyEvent below), which covers the overwhelming majority of typing.
$SpecialKeyMap = @{
    'Enter' = 0x0D; 'Backspace' = 0x08; 'Tab' = 0x09; 'Escape' = 0x1B
    'ArrowUp' = 0x26; 'ArrowDown' = 0x28; 'ArrowLeft' = 0x25; 'ArrowRight' = 0x27
    'Delete' = 0x2E; 'Home' = 0x24; 'End' = 0x23; 'PageUp' = 0x21; 'PageDown' = 0x22
    ' ' = 0x20
}

# IMPORTANT: PowerShell has a well-known interop gotcha where assigning
# through a nested value-type struct chain (e.g. $input.U.mi.dx = 5) silently
# operates on a temporary COPY and never actually reaches the original -
# confirmed by direct testing before this shipped. Every function below
# builds each inner struct COMPLETELY on its own, then assigns the WHOLE
# struct to its parent in one shot - never reaches through more than one
# level to mutate a leaf field directly.

function New-MouseInputEvent([uint32]$Flags, [int]$Dx = 0, [int]$Dy = 0, [uint32]$MouseData = 0) {
    $mouseInput = New-Object "AeroFleetInput+MOUSEINPUT"
    $mouseInput.dx = $Dx
    $mouseInput.dy = $Dy
    $mouseInput.mouseData = $MouseData
    $mouseInput.dwFlags = $Flags
    $union = New-Object "AeroFleetInput+InputUnion"
    $union.mi = $mouseInput
    $inputEvent = New-Object "AeroFleetInput+INPUT"
    $inputEvent.type = [AeroFleetInput]::INPUT_MOUSE
    $inputEvent.U = $union
    return $inputEvent
}

function New-KeyboardInputEvent([uint16]$Vk = 0, [uint16]$Scan = 0, [uint32]$Flags = 0) {
    $keyInput = New-Object "AeroFleetInput+KEYBDINPUT"
    $keyInput.wVk = $Vk
    $keyInput.wScan = $Scan
    $keyInput.dwFlags = $Flags
    $union = New-Object "AeroFleetInput+InputUnion"
    $union.ki = $keyInput
    $inputEvent = New-Object "AeroFleetInput+INPUT"
    $inputEvent.type = [AeroFleetInput]::INPUT_KEYBOARD
    $inputEvent.U = $union
    return $inputEvent
}

function Send-MouseMove([double]$NormX, [double]$NormY) {
    $absX = [int](($NormX) * 65535)
    $absY = [int](($NormY) * 65535)
    $flags = [AeroFleetInput]::MOUSEEVENTF_MOVE -bor [AeroFleetInput]::MOUSEEVENTF_ABSOLUTE
    $inputEvent = New-MouseInputEvent -Flags $flags -Dx $absX -Dy $absY
    [AeroFleetInput]::SendInput(1, @($inputEvent), $InputSize) | Out-Null
}

function Send-MouseButton([string]$Button, [bool]$IsDown) {
    $flag = switch ("$Button|$IsDown") {
        'left|True'    { [AeroFleetInput]::MOUSEEVENTF_LEFTDOWN }
        'left|False'   { [AeroFleetInput]::MOUSEEVENTF_LEFTUP }
        'right|True'   { [AeroFleetInput]::MOUSEEVENTF_RIGHTDOWN }
        'right|False'  { [AeroFleetInput]::MOUSEEVENTF_RIGHTUP }
        'middle|True'  { [AeroFleetInput]::MOUSEEVENTF_MIDDLEDOWN }
        'middle|False' { [AeroFleetInput]::MOUSEEVENTF_MIDDLEUP }
        default        { $null }
    }
    if ($null -eq $flag) { return }
    $inputEvent = New-MouseInputEvent -Flags $flag
    [AeroFleetInput]::SendInput(1, @($inputEvent), $InputSize) | Out-Null
}

function Send-MouseWheel([double]$DeltaY) {
    # Windows wheel delta is inverted vs. browser deltaY.
    $inputEvent = New-MouseInputEvent -Flags ([AeroFleetInput]::MOUSEEVENTF_WHEEL) -MouseData ([uint32]([int](-1 * $DeltaY)))
    [AeroFleetInput]::SendInput(1, @($inputEvent), $InputSize) | Out-Null
}

function Send-KeyEvent([string]$Key, [bool]$IsDown) {
    if ($SpecialKeyMap.ContainsKey($Key)) {
        $flags = if ($IsDown) { 0 } else { [AeroFleetInput]::KEYEVENTF_KEYUP }
        $inputEvent = New-KeyboardInputEvent -Vk $SpecialKeyMap[$Key] -Flags $flags
    } elseif ($Key.Length -eq 1) {
        # Single printable character - inject via Unicode mode, which sidesteps
        # needing a virtual-key/scan-code table for every possible character
        # or keyboard layout.
        $flags = [AeroFleetInput]::KEYEVENTF_UNICODE -bor $(if ($IsDown) { 0 } else { [AeroFleetInput]::KEYEVENTF_KEYUP })
        $inputEvent = New-KeyboardInputEvent -Scan ([uint16][char]$Key) -Flags $flags
    } else {
        return # unrecognized multi-character key name (e.g. an unmapped special key) - silently ignored, not a crash
    }
    [AeroFleetInput]::SendInput(1, @($inputEvent), $InputSize) | Out-Null
}

function Get-ScreenJpegBytes {
    $screenW = [AeroFleetInput]::GetSystemMetrics(0)
    $screenH = [AeroFleetInput]::GetSystemMetrics(1)
    $bitmap = New-Object System.Drawing.Bitmap $screenW, $screenH
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.CopyFromScreen(0, 0, 0, 0, (New-Object System.Drawing.Size $screenW, $screenH))
        $encoderParams = New-Object System.Drawing.Imaging.EncoderParameters 1
        $encoderParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]$JpegQuality)
        $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
        $stream = New-Object System.IO.MemoryStream
        $bitmap.Save($stream, $jpegCodec, $encoderParams)
        return $stream.ToArray()
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

function Invoke-PendingInput($events) {
    foreach ($event in $events) {
        try {
            switch ($event.type) {
                'mousemove' { Send-MouseMove -NormX $event.x -NormY $event.y }
                'mousedown' { Send-MouseMove -NormX $event.x -NormY $event.y; Send-MouseButton -Button $event.button -IsDown $true }
                'mouseup'   { Send-MouseButton -Button $event.button -IsDown $false }
                'wheel'     { Send-MouseWheel -DeltaY $event.deltaY }
                'keydown'   { Send-KeyEvent -Key $event.key -IsDown $true }
                'keyup'     { Send-KeyEvent -Key $event.key -IsDown $false }
            }
        } catch {
            Write-Output "Input injection error ($($event.type)): $($_.Exception.Message)"
        }
    }
}

# --- Main loop ---
$headers = @{ "Authorization" = "Bearer $ApiToken" }
$frameUrl = "$ApiBase/remote-session/$SessionId/frame"
$endUrl = "$ApiBase/remote-session/$SessionId/agent-end"
$startTime = Get-Date
$endReason = "Session duration cap reached."

while (((Get-Date) - $startTime).TotalMinutes -lt $MaxSessionMinutes) {
    try {
        $jpegBytes = Get-ScreenJpegBytes
        $response = Invoke-RestMethod -Uri $frameUrl -Method Post -Body $jpegBytes -Headers $headers -ContentType "image/jpeg" -TimeoutSec 10
        if ($response.pendingInput) { Invoke-PendingInput $response.pendingInput }
    } catch {
        # A 404 means the session has ended (admin ended it, or it was swept
        # as stale) - anything else is a transient network error, worth a
        # couple of retries before giving up rather than ending on one blip.
        if ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 404) {
            $endReason = "Session ended (server no longer recognizes it)."
            break
        }
        Write-Output "Frame post failed: $($_.Exception.Message)"
    }
    Start-Sleep -Milliseconds $FrameIntervalMs
}

try {
    Invoke-RestMethod -Uri $endUrl -Method Post -Headers $headers -Body (ConvertTo-Json @{ reason = $endReason }) -ContentType "application/json" -TimeoutSec 10 | Out-Null
} catch { }

Write-Output "Remote session $SessionId runner exiting: $endReason"
# SIG # Begin signature block
# MIIGEAYJKoZIhvcNAQcCoIIGATCCBf0CAQExDzANBglghkgBZQMEAgEFADB5Bgor
# BgEEAYI3AgEEoGswaTA0BgorBgEEAYI3AgEeMCYCAwEAAAQQH8w7YFlLCE63JNLG
# KX7zUQIBAAIBAAIBAAIBAAIBADAxMA0GCWCGSAFlAwQCAQUABCDaO06HIFERJe2M
# V0lq2T4B/Hlb4Qwh83f1LfjnTvDi5aCCA1wwggNYMIICQKADAgECAhBNs6ZaLKPA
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
# IB+hTqOmxnfDQfZ0y4r6dfBpP2bVwbl1576XYB+5kTclMA0GCSqGSIb3DQEBAQUA
# BIIBAEHuNBciPT6aRbMIimAb1PvQhDlUnu3epxIdB59PUGaHhYObs/qDfTSuItlx
# X77C4gvb9aepnRER89V1q1kuYgNJ+iOzZ8P33Y3mIlOhyIX3vevFQrr2lff+8lFf
# NqwjuFUTkiQX7BwwQheOsjk1WYo+5jXr5WsEifMJkRj1FsYB7sBoLR3YGwF35Xp9
# Tw/O7K3f35QWRxnnvvxvt2z4KPOaO54VM/ayH46LPmN5HAhS2Q4dlextEeGQG4fn
# PncSbP85bP2pAMC7Tq0y9N+54ZvqyLB9wCKbDfFteg+Nwedz3fdKrF0pCLphCAjW
# K6d/0MDqaVFKc8xHbeOwgBwpNaQ=
# SIG # End signature block
