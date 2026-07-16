@echo off
title AeroFleet Monitoring Dashboard Launcher
echo =============================================================
echo               AEROFLEET DASHBOARD LAUNCHER
echo =============================================================
echo.

:: Get the directory of the batch file
set "BASE_DIR=%~dp0"

echo 1. Launching Central Backend Server (Port 3000)...
start "AeroFleet Server" cmd /k "cd /d \"%BASE_DIR%server\" && node server.js"

:: echo 2. Launching 500-PC Fleet Simulator...
:: start "AeroFleet Simulator" cmd /k "cd /d \"%BASE_DIR%simulator\" && node simulate_clients.js"

echo 3. Launching Local Host Agent...
start "AeroFleet Local Agent" cmd /k "cd /d \"%BASE_DIR%client\" && python agent.py"

echo.
echo All services launched! Opening dashboard in browser...
timeout /t 2 >nul
start "" "http://localhost:3000"
exit
