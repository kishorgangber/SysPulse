# AeroFleet Agent — GPO Deployment Guide

Deploy `agent.py` silently to all domain PCs so each machine automatically starts reporting telemetry to your dashboard at `http://172.16.47.111:3000`.

---

## 📁 Files Created for You

| File | Purpose |
|---|---|
| [agent.py](file:///e:/Sharing/monitoring-dashboard/client/agent.py) | The monitoring agent (collects CPU/RAM/Disk/WiFi) |
| [launch_agent.bat](file:///e:/Sharing/monitoring-dashboard/client/launch_agent.bat) | Silent launcher — copies agent.py locally and starts it invisibly |
| [AeroFleet_Agent_Task.xml](file:///e:/Sharing/monitoring-dashboard/client/AeroFleet_Agent_Task.xml) | Windows Scheduled Task definition (persistent, survives reboots) |
| [Deploy_PreStage.ps1](file:///e:/Sharing/monitoring-dashboard/client/Deploy_PreStage.ps1) | Run once on Domain Controller to verify permissions & share |

---

## 🏗️ Architecture Overview

```
Domain Controller (GPO)
        │
        │  At PC Startup/Login
        ▼
Each Domain PC
  ├─ Reads launch_agent.bat from \\172.16.47.111\Sharing\...
  ├─ Copies agent.py to C:\AeroFleet\  (local, offline-safe)
  └─ Starts pythonw.exe silently in background
        │
        │  Every 30 seconds (HTTP POST)
        ▼
  AeroFleet Server (172.16.47.111:3000)
        │
        ▼
  Dashboard (http://172.16.47.111:3000)
```

---

## ✅ STEP 1 — Prepare the Network Share

> Do this on your **server machine (172.16.47.111)** where the dashboard runs.

### 1a. Verify the share is accessible
Your agent files are already at:
```
E:\Sharing\monitoring-dashboard\client\
```
The share path that all domain PCs will use:
```
\\172.16.47.111\Sharing\monitoring-dashboard\client\
```

### 1b. Run the pre-stage script
Open **PowerShell as Administrator** on `172.16.47.111` and run:
```powershell
cd "E:\Sharing\monitoring-dashboard\client"
Set-ExecutionPolicy -Scope Process Bypass
.\Deploy_PreStage.ps1
```

### 1c. Grant read access to "Domain Computers"
In Windows Explorer:
1. Right-click `E:\Sharing` → **Properties → Sharing → Advanced Sharing**
2. **Permissions → Add → type `Domain Computers` → Check Names → OK**
3. Give **Read** permission → OK
4. Also go to **Security tab → Edit → Add `Domain Computers` → Read & Execute** → OK

---

## ✅ STEP 2 — Open Group Policy Management Console

On your **Domain Controller**, run:
```
gpmc.msc
```

---

## ✅ STEP 3 — Create & Link a New GPO

1. Expand your domain → right-click **Group Policy Objects** → **New**
2. Name it: `AeroFleet Monitoring Agent` → **OK**
3. Right-click your **domain root** (or a specific PC OU) → **Link an Existing GPO**
4. Select `AeroFleet Monitoring Agent` → **OK**

---

## ✅ STEP 4 — Configure the GPO

### 🔵 Method A: Scheduled Task (RECOMMENDED)
*Persistent + self-healing. Restarts automatically after crashes.*

1. Right-click the GPO → **Edit**
2. Navigate to:
   ```
   Computer Configuration
    └─ Preferences
        └─ Control Panel Settings
            └─ Scheduled Tasks
   ```
3. Right-click **Scheduled Tasks** → **New → Scheduled Task (At least Windows 7)**
4. Fill in the **General** tab:
   - **Action**: `Create or Replace`
   - **Name**: `AeroFleet\MonitoringAgent`
   - **Run As**: `NT AUTHORITY\SYSTEM`
   - ✅ Run whether user is logged on or not
   - ✅ Hidden
5. **Triggers** tab → **New**:
   - Begin the task: `At startup`
   - Delay task for: `1 minute`
   - OK
6. **Actions** tab → **New**:
   - Action: `Start a program`
   - Program/script: `cmd.exe`
   - Add arguments: `/c "\\172.16.47.111\Sharing\monitoring-dashboard\client\launch_agent.bat"`
   - OK
7. **Settings** tab:
   - ✅ If the task fails, restart every `1 minute`, up to `3 times`
8. Click **OK**

---

### 🟡 Method B: Startup Script (Simpler)
*Runs once at boot. Does not auto-restart if killed.*

1. Right-click the GPO → **Edit**
2. Navigate to:
   ```
   Computer Configuration
    └─ Policies
        └─ Windows Settings
            └─ Scripts (Startup/Shutdown)
   ```
3. Double-click **Startup** → **Add → Browse**
4. Navigate to the share and select: `launch_agent.bat`
5. OK → Apply

---

## ✅ STEP 5 — Force Refresh & Verify

On a domain PC, open **CMD as Admin** and run:
```cmd
gpupdate /force
```
Then reboot. Within 60 seconds the PC will appear on your dashboard at **http://172.16.47.111:3000**.

**To check logs on the client PC:**
```
C:\AeroFleet\agent.log
```

**To verify the scheduled task is running:**
```powershell
Get-ScheduledTask -TaskPath "\AeroFleet\" -TaskName "MonitoringAgent"
```

---

## 🔧 Troubleshooting

| Problem | Solution |
|---|---|
| PC not showing on dashboard | Check `C:\AeroFleet\agent.log` on that PC |
| "Python not found" in log | Python is not installed — deploy Python via GPO or SCCM |
| Network share not accessible | Ensure `Domain Computers` has Read on the share |
| Data showing as 0% | Run `pip install psutil` once manually on that PC |
| Need to remove the agent | Run: `Unregister-ScheduledTask -TaskName "MonitoringAgent" -TaskPath "\AeroFleet\" -Confirm:$false` |

---

## 🔄 Auto-Update Behavior

When you update `agent.py` on the server at `E:\Sharing\monitoring-dashboard\client\`, **all domain PCs automatically pick up the latest version** on their next scheduled task run — because `launch_agent.bat` always copies the latest file from the network share before starting the agent.

> **No GPO changes needed for agent updates!** ✅

---

## 🐍 Python Deployment (if not already installed)

If Python is not present on domain PCs, add this block to `launch_agent.bat` before the agent launch:
```bat
where python >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
    :: Silent install of Python (place python installer in same share)
    \\172.16.47.111\Sharing\monitoring-dashboard\client\python-3.12.0.exe ^
        /quiet InstallAllUsers=1 PrependPath=1
    timeout /t 30 >nul
)
```
Download the Python `.exe` from [python.org](https://www.python.org/downloads/) and place it in the client folder.
