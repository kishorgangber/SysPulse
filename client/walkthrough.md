# 🚀 Walkthrough: Zero-Dependency Enterprise Deployment

We transitioned the monitoring client from Python to a native PowerShell script and completed a direct parallel push. The dashboard is now actively collecting telemetry from your entire corporate fleet.

---

## ⚙️ Changes Implemented

### 1. ⚡ Native PowerShell Agent (`agent.ps1`)
* **Zero Dependencies:** Developed [agent.ps1](file:///E:/Sharing/monitoring-dashboard/client/agent.ps1) to replace the Python client. It runs natively on all standard Windows PCs without requiring Python to be installed.
* **Telemetry Data:** Matches the exact API specifications of the server, collecting CPU, RAM, Disk, Uptime, WHEA logs, and Wi-Fi interface statistics.

### 2. 🛡️ Advanced Metrics Integration
* **WHEA Memory Degradation Logs:** Added log querying for Event IDs `19` and `47` to monitor memory errors and forecast predictive RAM stick failures.
* **Exact Windows Build:** Collects OS productName, display version (e.g. `23H2`, `25H2`), and build number.
* **WiFi details:** Collects connection channel number and band (e.g. `5 GHz`).

### 3. 🔄 Silent GPO Launcher Updated
* Updated [launch_agent.bat](file:///E:/Sharing/monitoring-dashboard/client/launch_agent.bat) to copy and start `agent.ps1` invisibly in the background. No Python check is needed anymore.

### 4. 🚀 Direct-Push Parallel Deployer (`Deploy_Jobs.ps1`)
* Rewrote [Deploy_Jobs.ps1](file:///E:/Sharing/monitoring-dashboard/client/Deploy_Jobs.ps1) to:
  * Trim any whitespace/newlines from active computer names returned by Active Directory.
  * Explicitly map and authenticate the administrative `C$` shares using `net use` within each thread.
  * Push the agent and silently run it under the `SYSTEM` account.

---

## 📊 Verification & Status

The direct-push deployment script ran with nearly **100% success** across your network:
* **Active Computers Found:** 458 machines scanned online.
* **Current Active Registrations:** **444 domain workstations** are now registered and sending live telemetry reports to your server!

### Live Dashboard
Refresh your dashboard at **http://172.16.47.111:3000** to see all 444 machines reporting CPU, RAM, OS Build, WHEA logs, and WiFi channels in real-time.
