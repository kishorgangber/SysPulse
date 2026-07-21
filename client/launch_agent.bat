@echo off
:: ============================================================
:: AeroFleet Agent Silent Launcher (PowerShell Edition)
:: Runs agent.ps1 silently in background (no console window).
:: Designed for GPO Startup Script / Scheduled Task deployment.
:: Zero installation requirements, works on all Windows PCs.
:: Self-healing: registers local watchdog task if needed.
:: ============================================================
setlocal

:: --- CONFIGURATION ---
set "AGENT_SHARE=\\172.16.47.111\Sharing\monitoring-dashboard\client"
set "LOCAL_DIR=C:\AeroFleet"
set "AGENT_FILE=agent.ps1"
set "LOG_FILE=%LOCAL_DIR%\agent.log"
set "TASK_NAME=AeroFleet\MonitoringAgent"

:: Ensure local directory exists
if not exist "%LOCAL_DIR%" mkdir "%LOCAL_DIR%"

:: Pull the latest agent.ps1 from the network share into a STAGING file - never the
:: live local copy directly - so a tampered or unsigned file on the share can never
:: overwrite the last-known-good agent before it's verified. Retries via PowerShell
:: since cmd's "if exist \\unc\path" against a UNC path can spuriously fail on
:: transient SMB session setup delays where Copy-Item with retries succeeds.
:: NOTE: the staging file MUST keep a literal ".ps1" extension - Windows' Authenticode
:: signature verification for PowerShell scripts is extension-dependent (the embedded
:: signature block is only recognized on files ending in .ps1), so naming it e.g.
:: "agent.ps1.new" makes Get-AuthenticodeSignature fail with "UnknownError: the form
:: specified for the subject is not one supported" even on a byte-identical, validly
:: signed file. Confirmed by testing.
set "STAGING_FILE=%LOCAL_DIR%\agent_staged.ps1"
if exist "%STAGING_FILE%" del /F /Q "%STAGING_FILE%" >nul 2>&1

powershell.exe -NoProfile -WindowStyle Hidden -Command ^
  "$src='%AGENT_SHARE%\%AGENT_FILE%'; $dst='%STAGING_FILE%'; for ($i=0; $i -lt 4; $i++) { try { Copy-Item -Path $src -Destination $dst -Force -ErrorAction Stop; exit 0 } catch { Start-Sleep -Seconds 3 } }; exit 1" >nul 2>&1
set "COPY_RESULT=%ERRORLEVEL%"

if not exist "%STAGING_FILE%" goto :skip_signature_check

:: Signature check: only a staged file whose Authenticode signature chains to our
:: trusted AeroFleet code-signing certificate (distributed to Trusted Publisher/Root
:: fleet-wide) replaces the running local copy. This is the actual fix for "whoever
:: can write to the share gets code execution across the fleet" - a tampered or
:: unsigned file is rejected and discarded, never executed.
powershell.exe -NoProfile -Command "$sig = Get-AuthenticodeSignature '%STAGING_FILE%'; if ($sig.Status -eq 'Valid') { exit 0 } else { exit 1 }" >nul 2>&1
set "SIG_RESULT=%ERRORLEVEL%"

if %SIG_RESULT% EQU 0 goto :accept_staged_agent

echo [%DATE% %TIME%] WARNING: Rejected agent.ps1 from share - invalid/untrusted signature ^(sig result %SIG_RESULT%^). Keeping current local copy. >> "%LOG_FILE%"
del /F /Q "%STAGING_FILE%" >nul 2>&1
goto :skip_signature_check

:accept_staged_agent
move /Y "%STAGING_FILE%" "%LOCAL_DIR%\%AGENT_FILE%" >nul 2>&1
echo [%DATE% %TIME%] agent.ps1 updated - signature verified. >> "%LOG_FILE%"

:skip_signature_check

:: D3 (gated feature, product owner approved): remote screen view/control's
:: two supporting scripts get the SAME staging + Authenticode verification
:: agent.ps1 above already gets - they run as SYSTEM/user-context scripts
:: capable of real screen capture and input injection, same trust bar as
:: agent.ps1 itself, so an unsigned or tampered copy on the share must be
:: rejected the same way. Missing on the share is tolerated (not every
:: deployment has consented to enabling D3) - only an INVALID SIGNATURE on a
:: file that IS present gets rejected.
call :StageAndVerifyFile "remote_session_handler.ps1"
call :StageAndVerifyFile "remote_session_runner.ps1"

:: Safety check - if agent.ps1 still doesn't exist locally, we can't continue
if not exist "%LOCAL_DIR%\%AGENT_FILE%" (
    echo [%DATE% %TIME%] ERROR: agent.ps1 not found locally and share unreachable ^(copy result %COPY_RESULT%^). >> "%LOG_FILE%"
    goto :register_watchdog
)

:: Check if agent is already running AND healthy - only skip restart if both are true.
:: A process can exist but be hung (blocked inside a WMI call, never reporting again);
:: the heartbeat file (touched by agent.ps1 once per completed cycle) catches that case
:: since a hung process stops updating it, unlike a plain process-existence check.
powershell.exe -Command "$running = Get-CimInstance Win32_Process -Filter 'Name = ''powershell.exe''' -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*agent.ps1*' }; $hb = 'C:\AeroFleet\heartbeat.txt'; $fresh = (Test-Path $hb) -and ((Get-Date) - (Get-Item $hb).LastWriteTime -lt (New-TimeSpan -Minutes 3)); if ($running -and $fresh) { exit 0 } else { exit 1 }" >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo [%DATE% %TIME%] AeroFleet agent already running and healthy - skipping restart. >> "%LOG_FILE%"
    goto :register_watchdog
)

:: Kill any stale orphan instances before starting fresh
powershell.exe -Command "Get-CimInstance Win32_Process -Filter 'Name = ''powershell.exe''' -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*agent.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

:: Launch agent.ps1 as its OWN independent scheduled task, not via "start /B" directly.
:: A "start /B"-spawned child is placed in the SAME job object Task Scheduler assigns
:: to whatever invoked launch_agent.bat (WatchdogRestart, a remote push, etc). The
:: instant that caller task's own action process exits, Windows tears down its job
:: object - killing the still-running detached agent along with it. Confirmed by
:: testing: agent.ps1 reported exactly once then vanished when launched this way from
:: a one-shot remote task, but ran indefinitely once given its own independent task.
set "AGENT_TASK=AeroFleet-AgentProcess"
schtasks /Query /TN "%AGENT_TASK%" >nul 2>&1
if %ERRORLEVEL% EQU 0 schtasks /Delete /TN "%AGENT_TASK%" /F >nul 2>&1
schtasks /Create /TN "%AGENT_TASK%" /TR "powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass -File \"%LOCAL_DIR%\%AGENT_FILE%\"" /SC ONSTART /RU SYSTEM /RL HIGHEST /F >nul 2>&1
schtasks /Run /TN "%AGENT_TASK%" >nul 2>&1

:: Clean up old legacy task names if they exist
schtasks /Query /TN "AeroFleet\MonitoringAgent" >nul 2>&1
if %ERRORLEVEL% EQU 0 schtasks /Delete /TN "AeroFleet\MonitoringAgent" /F >nul 2>&1
schtasks /Query /TN "AeroFleet-MonitoringAgent" >nul 2>&1
if %ERRORLEVEL% EQU 0 schtasks /Delete /TN "AeroFleet-MonitoringAgent" /F >nul 2>&1
schtasks /Query /TN "AeroFleet\AgentProcess" >nul 2>&1
if %ERRORLEVEL% EQU 0 schtasks /Delete /TN "AeroFleet\AgentProcess" /F >nul 2>&1
schtasks /Query /TN "AeroFleet\WatchdogRestart" >nul 2>&1
if %ERRORLEVEL% EQU 0 schtasks /Delete /TN "AeroFleet\WatchdogRestart" /F >nul 2>&1

echo [%DATE% %TIME%] AeroFleet PowerShell agent launched successfully. >> "%LOG_FILE%"

:register_watchdog
:: Register a local repeating task (every 5 min) as self-healing watchdog.
:: Always delete and recreate the task here to clear any "Running" lockups and apply latest paths.
schtasks /Query /TN "AeroFleet-WatchdogRestart" >nul 2>&1
if %ERRORLEVEL% EQU 0 schtasks /Delete /TN "AeroFleet-WatchdogRestart" /F >nul 2>&1
schtasks /Create /TN "AeroFleet-WatchdogRestart" /SC MINUTE /MO 5 /TR "cmd.exe /c \"%LOCAL_DIR%\launch_agent.bat\"" /RU SYSTEM /RL HIGHEST /F >nul 2>&1
echo [%DATE% %TIME%] AeroFleet watchdog task registered/refreshed - runs every 5 min. >> "%LOG_FILE%"

exit /b 0

:: ============================================================
:: D3: stage-copy-then-verify-then-replace for a supporting script, same
:: discipline as agent.ps1's own update block above. %~1 is the bare filename
:: (e.g. "remote_session_handler.ps1"), resolved against %AGENT_SHARE% and
:: %LOCAL_DIR%. A file simply absent from the share is left alone (not every
:: deployment enables D3); only a file that IS present but fails signature
:: verification is rejected.
:: ============================================================
:StageAndVerifyFile
setlocal
set "TARGET_FILE=%~1"
set "STAGE_PATH=%LOCAL_DIR%\staged_%TARGET_FILE%"
if exist "%STAGE_PATH%" del /F /Q "%STAGE_PATH%" >nul 2>&1

powershell.exe -NoProfile -WindowStyle Hidden -Command ^
  "$src='%AGENT_SHARE%\%TARGET_FILE%'; $dst='%STAGE_PATH%'; if (-not (Test-Path $src)) { exit 2 }; for ($i=0; $i -lt 4; $i++) { try { Copy-Item -Path $src -Destination $dst -Force -ErrorAction Stop; exit 0 } catch { Start-Sleep -Seconds 3 } }; exit 1" >nul 2>&1
set "STAGE_RESULT=%ERRORLEVEL%"

if not exist "%STAGE_PATH%" goto :stagefile_done

powershell.exe -NoProfile -Command "$sig = Get-AuthenticodeSignature '%STAGE_PATH%'; if ($sig.Status -eq 'Valid') { exit 0 } else { exit 1 }" >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    move /Y "%STAGE_PATH%" "%LOCAL_DIR%\%TARGET_FILE%" >nul 2>&1
    echo [%DATE% %TIME%] %TARGET_FILE% updated - signature verified. >> "%LOG_FILE%"
) else (
    echo [%DATE% %TIME%] WARNING: Rejected %TARGET_FILE% from share - invalid/untrusted signature. Keeping current local copy if any. >> "%LOG_FILE%"
    del /F /Q "%STAGE_PATH%" >nul 2>&1
)

:stagefile_done
endlocal
exit /b 0
