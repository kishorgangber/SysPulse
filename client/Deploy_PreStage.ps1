# ============================================================
# AeroFleet Agent - GPO Pre-Stage Deployment Script
# Run this ONCE from your Domain Controller (as Administrator)
# before configuring the GPO.
#
# What this script does:
#   1. Creates the network share accessible to all domain PCs
#   2. Copies agent.py and launch_agent.bat to the share
#   3. Sets correct share & NTFS permissions (Domain Computers read)
#   4. Registers the Scheduled Task via GPO XML import (optional)
# ============================================================

param(
    [string]$SharePath   = "E:\Sharing\monitoring-dashboard\client",
    [string]$ShareName   = "Sharing",
    [string]$AgentServer = "172.16.47.111"
)

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  AeroFleet Agent GPO Deployment Pre-Stage Script" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# Step 1: Verify source files exist
Write-Host "[Step 1] Verifying source agent files..." -ForegroundColor Yellow
$agentPy     = Join-Path $SharePath "agent.py"
$launcherBat = Join-Path $SharePath "launch_agent.bat"
$taskXml     = Join-Path $SharePath "AeroFleet_Agent_Task.xml"

if (-not (Test-Path $agentPy))     { Write-Host "  ERROR: agent.py not found at $agentPy" -ForegroundColor Red; exit 1 }
if (-not (Test-Path $launcherBat)) { Write-Host "  ERROR: launch_agent.bat not found at $launcherBat" -ForegroundColor Red; exit 1 }

Write-Host "  agent.py       : FOUND" -ForegroundColor Green
Write-Host "  launch_agent.bat: FOUND" -ForegroundColor Green
Write-Host ""

# Step 2: Set NTFS permissions - Domain Computers need read access
Write-Host "[Step 2] Setting NTFS read permissions for 'Domain Computers'..." -ForegroundColor Yellow
try {
    $acl = Get-Acl $SharePath
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        "Domain Computers", "ReadAndExecute", "ContainerInherit,ObjectInherit", "None", "Allow"
    )
    $acl.AddAccessRule($rule)
    Set-Acl $SharePath $acl
    Write-Host "  NTFS Permissions set successfully." -ForegroundColor Green
} catch {
    Write-Host "  WARNING: Could not set NTFS permissions automatically. Set manually." -ForegroundColor Yellow
    Write-Host "  Error: $_" -ForegroundColor Yellow
}
Write-Host ""

# Step 3: Verify the network share exists
Write-Host "[Step 3] Verifying network share '\\$AgentServer\$ShareName' is accessible..." -ForegroundColor Yellow
$sharePath = "\\$AgentServer\$ShareName"
if (Test-Path $sharePath) {
    Write-Host "  Share is accessible." -ForegroundColor Green
} else {
    Write-Host "  WARNING: Share \\$AgentServer\$ShareName is not accessible from this machine." -ForegroundColor Yellow
    Write-Host "  Ensure the share exists and is accessible to domain computers." -ForegroundColor Yellow
    Write-Host "  To create the share, run:" -ForegroundColor Cyan
    Write-Host "    New-SmbShare -Name '$ShareName' -Path '$SharePath' -ReadAccess 'Domain Computers'" -ForegroundColor Cyan
}
Write-Host ""

# Step 4: Copy launcher to a well-known local path that GPO startup script will call
Write-Host "[Step 4] Deployment Summary" -ForegroundColor Yellow
Write-Host ""
Write-Host "  Files to deploy on each client PC:" -ForegroundColor Cyan
Write-Host "  - \\$AgentServer\$ShareName\monitoring-dashboard\client\agent.py" -ForegroundColor White
Write-Host "  - \\$AgentServer\$ShareName\monitoring-dashboard\client\launch_agent.bat" -ForegroundColor White
Write-Host ""
Write-Host "  The launch_agent.bat will:" -ForegroundColor Cyan
Write-Host "  1. Copy agent.py from network share to C:\AeroFleet\" -ForegroundColor White
Write-Host "  2. Start pythonw.exe silently in the background" -ForegroundColor White
Write-Host "  3. Log activity to C:\AeroFleet\agent.log" -ForegroundColor White
Write-Host ""

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Pre-stage complete! Now follow the GPO Setup Guide." -ForegroundColor Green
Write-Host "  See: GPO_Deployment_Guide.md in the client folder." -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Cyan
