# ============================================================
# AeroFleet - Remote Restart
# Schedules a remote restart on a single, explicitly allow-listed
# device (see ALLOWED hosts in server.js). Uses a delayed shutdown
# with an on-screen message rather than an instant force-restart,
# so anyone actively logged in gets a chance to save their work.
# ============================================================

param(
    [Parameter(Mandatory=$true)][string]$ComputerName,
    [int]$DelaySeconds = 60
)

$username = "kg\it.support"
$password = "00000"
$destShare = "\\$ComputerName\C$"

try {
    cmd.exe /c "net use $destShare $password /user:$username /y" 2>&1 | Out-Null

    $msg = "This PC will restart in $DelaySeconds seconds (requested via AeroFleet dashboard). Please save your work now."
    $result = cmd.exe /c "shutdown /r /m \\$ComputerName /t $DelaySeconds /c `"$msg`"" 2>&1
    $shutdownExitCode = $LASTEXITCODE

    cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null

    if ($shutdownExitCode -eq 0) {
        Write-Output "SUCCESS: Restart scheduled on $ComputerName in $DelaySeconds seconds."
    } else {
        Write-Output "FAILED: $result"
    }
} catch {
    cmd.exe /c "net use $destShare /delete /y" 2>&1 | Out-Null
    Write-Output "FAILED: $($_.Exception.Message)"
}
