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

:: Try to copy latest agent.ps1 from network share - retries via PowerShell since
:: cmd's "if exist \\unc\path" against a UNC path can spuriously fail on transient
:: SMB session setup delays where Copy-Item with retries succeeds.
powershell.exe -NoProfile -WindowStyle Hidden -Command ^
  "$src='%AGENT_SHARE%\%AGENT_FILE%'; $dst='%LOCAL_DIR%\%AGENT_FILE%'; for ($i=0; $i -lt 4; $i++) { try { Copy-Item -Path $src -Destination $dst -Force -ErrorAction Stop; exit 0 } catch { Start-Sleep -Seconds 3 } }; exit 1" >nul 2>&1
set "COPY_RESULT=%ERRORLEVEL%"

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

:: Launch agent.ps1 invisibly in the background
start "AeroFleet-Agent" /B /LOW powershell.exe -WindowStyle Hidden -ExecutionPolicy Bypass -File "%LOCAL_DIR%\%AGENT_FILE%"

echo [%DATE% %TIME%] AeroFleet PowerShell agent launched successfully. >> "%LOG_FILE%"

:register_watchdog
:: Register a local repeating task (every 5 min) as self-healing watchdog
:: This ensures the agent restarts even if the GPO boot trigger doesn't repeat
:: NOTE: literal parentheses are not allowed unescaped in echo text inside this
:: if-block - cmd.exe's paren-counting parser treats them as nested block
:: markers and silently aborts the rest of the script. Always use ^( ^) here.
schtasks /Query /TN "AeroFleet\WatchdogRestart" >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    schtasks /Create /TN "AeroFleet\WatchdogRestart" /SC MINUTE /MO 5 /TR "cmd.exe /c \"%LOCAL_DIR%\launch_agent.bat\"" /RU SYSTEM /RL HIGHEST /F >nul 2>&1
    echo [%DATE% %TIME%] AeroFleet watchdog task registered - runs every 5 min. >> "%LOG_FILE%"
)

exit /b 0
