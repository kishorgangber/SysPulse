import os
import sys
import time
import socket
import json
import urllib.request
import urllib.error
import subprocess
import uuid
import shutil

# Configurable reporting parameters
SERVER_URL = "http://172.16.47.111:3000/api/report"
REPORT_INTERVAL = 5  # seconds

# Attempt to import psutil, if not present try installing, otherwise flag fallback mode
FALLBACK_MODE = False
try:
    import psutil
except ImportError:
    print("psutil not found. Attempting to install...")
    try:
        subprocess.check_call([sys.executable, "-m", "pip", "install", "psutil"], 
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        import psutil
        print("Successfully installed psutil.")
    except Exception:
        print("Unable to install psutil automatically. Running in Native Windows Fallback Mode.")
        FALLBACK_MODE = True

def get_hostname():
    return socket.gethostname()

def get_ip_address():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        # Connect to a dummy external address to resolve local IP interface
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = socket.gethostbyname(get_hostname())
    finally:
        s.close()
    return ip

def get_mac_address():
    mac_num = uuid.getnode()
    mac = ':'.join(('%012X' % mac_num)[i:i+2] for i in range(0, 12, 2))
    return mac

def run_powershell(command):
    try:
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        res = subprocess.run(["powershell", "-NoProfile", "-Command", command], 
                             capture_output=True, text=True, startupinfo=startupinfo, timeout=10)
        return res.stdout.strip()
    except Exception as e:
        print(f"PowerShell Execution Error: {e}")
        return ""

def gather_metrics():
    metrics = {
        "hostname": get_hostname(),
        "ip_address": get_ip_address(),
        "mac_address": get_mac_address(),
        "os_name": sys.platform
    }

    # Determine OS Name
    if sys.platform == "win32":
        metrics["os_name"] = "Windows"
        # Try to get specific Windows version with DisplayVersion and BuildNumber
        try:
            win_ver = run_powershell("$os = Get-CimInstance Win32_OperatingSystem; $ver = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'); $dv = if ($ver.DisplayVersion) { $ver.DisplayVersion } else { $ver.ReleaseId }; \"$($os.Caption) $($dv) (Build $($os.BuildNumber))\"")
            if win_ver:
                metrics["os_name"] = win_ver.strip()
        except Exception:
            pass
    elif sys.platform == "darwin":
        metrics["os_name"] = "macOS"
    elif sys.platform == "linux":
        metrics["os_name"] = "Linux"

    # CPU, Memory, Uptime and Wifi Details
    if not FALLBACK_MODE:
        # Standard psutil extraction
        try:
            metrics["cpu_usage"] = psutil.cpu_percent(interval=0.5)
            
            mem = psutil.virtual_memory()
            metrics["ram_total"] = mem.total / (1024**3)
            metrics["ram_used"] = mem.used / (1024**3)
            metrics["ram_percent"] = mem.percent
            
            metrics["uptime"] = int(time.time() - psutil.boot_time())
        except Exception as e:
            print(f"Error gathering psutil metrics: {e}")
            metrics["cpu_usage"] = 0
            metrics["ram_total"] = 0
            metrics["ram_used"] = 0
            metrics["ram_percent"] = 0
            metrics["uptime"] = 0
    else:
        # Fallback for Windows using PowerShell
        if sys.platform == "win32":
            try:
                # CPU usage query (Sample process counter)
                cpu_out = run_powershell("(Get-Counter '\\Processor(_Total)\\% Processor Time').CounterSamples.CookedValue")
                metrics["cpu_usage"] = float(cpu_out) if cpu_out else 0.0
            except Exception:
                metrics["cpu_usage"] = 0.0

            try:
                # Memory details query (values in KB)
                mem_out = run_powershell("$m = Get-CimInstance Win32_OperatingSystem; \"$($m.TotalVisibleMemorySize),$($m.FreePhysicalMemory)\"")
                if mem_out and "," in mem_out:
                    total_kb, free_kb = map(float, mem_out.split(','))
                    total_gb = total_kb / (1024**2)
                    free_gb = free_kb / (1024**2)
                    used_gb = total_gb - free_gb
                    metrics["ram_total"] = total_gb
                    metrics["ram_used"] = used_gb
                    metrics["ram_percent"] = (used_gb / total_gb) * 100
                else:
                    metrics["ram_total"] = 0.0
                    metrics["ram_used"] = 0.0
                    metrics["ram_percent"] = 0.0
            except Exception:
                metrics["ram_total"] = 0.0
                metrics["ram_used"] = 0.0
                metrics["ram_percent"] = 0.0

            try:
                # Uptime query
                uptime_out = run_powershell("(Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime | Select-Object -ExpandProperty TotalSeconds")
                metrics["uptime"] = int(float(uptime_out)) if uptime_out else 0
            except Exception:
                metrics["uptime"] = 0
        else:
            # Fallback placeholder for other platform failures
            metrics["cpu_usage"] = 0.0
            metrics["ram_total"] = 0.0
            metrics["ram_used"] = 0.0
            metrics["ram_percent"] = 0.0
            metrics["uptime"] = 0

    # Logical Drives Disk Space (cross platform)
    disk_info = []
    try:
        if sys.platform == "win32":
            # For Windows, get all active drive letters (e.g. C:\, D:\)
            drives = []
            drives_str = run_powershell("Get-Volume | Where-Object {$_.DriveLetter} | Select-Object -ExpandProperty DriveLetter")
            if drives_str:
                drives = [f"{d.strip()}:\\" for d in drives_str.split("\n") if d.strip()]
            if not drives:
                drives = ["C:\\"]
            
            for drive in drives:
                try:
                    total, used, free = shutil.disk_usage(drive)
                    # Check disk type via PowerShell
                    disk_type = "SSD"
                    type_out = run_powershell(f"Get-PhysicalDisk | Where-Object {{$_.DeviceID -eq (Get-Partition -DriveLetter {drive[0]}).DiskNumber}} | Select-Object -ExpandProperty MediaType")
                    if type_out:
                        disk_type = type_out.strip()
                    
                    disk_info.append({
                        "drive": drive.rstrip("\\"),
                        "total": total / (1024**3),
                        "used": used / (1024**3),
                        "percent": (used / total) * 100,
                        "type": disk_type
                    })
                except Exception:
                    continue
        else:
            # Root path for Linux/Mac
            total, used, free = shutil.disk_usage("/")
            disk_info.append({
                "drive": "/",
                "total": total / (1024**3),
                "used": used / (1024**3),
                "percent": (used / total) * 100,
                "type": "SSD"
            })
    except Exception as e:
        print(f"Error gathering disk details: {e}")
    metrics["disk_info"] = disk_info

    # Wifi Connectivity Details
    wifi_status = "Disconnected"
    wifi_signal = None
    wifi_ssid = ""
    wifi_channel = None
    wifi_band = ""
    bssid = ""

    if sys.platform == "win32":
        try:
            # Execute netsh wlan
            wlan_out = run_powershell("netsh wlan show interfaces")
            if "State" in wlan_out:
                for line in wlan_out.split('\n'):
                    line = line.strip()
                    if line.startswith("State"):
                        state = line.split(":", 1)[1].strip()
                        if state.lower() == "connected":
                            wifi_status = "Connected"
                    elif "BSSID" in line and ":" in line:
                        bssid = line.split(":", 1)[1].strip()
                    elif "SSID" in line and ":" in line:
                        wifi_ssid = line.split(":", 1)[1].strip()
                    elif line.startswith("Signal"):
                        sig_str = line.split(":", 1)[1].strip().replace("%", "")
                        try:
                            wifi_signal = int(sig_str)
                        except ValueError:
                            pass
                    elif line.startswith("Channel"):
                        try:
                            wifi_channel = int(line.split(":", 1)[1].strip())
                        except ValueError:
                            pass
                    elif line.startswith("Band"):
                        wifi_band = line.split(":", 1)[1].strip()
        except Exception:
            pass

        # Vector 1: Default Gateway Router MAC Discovery (Works under SYSTEM context & bypasses Location Privacy)
        if not bssid:
            try:
                cmd = "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($r) { $n = Get-NetNeighbor -IPAddress $r.NextHop -ErrorAction SilentlyContinue | Select-Object -First 1; if ($n -and $n.LinkLayerAddress) { $n.LinkLayerAddress } }"
                gw_mac = run_powershell(cmd)
                if gw_mac and len(gw_mac.strip()) >= 12:
                    bssid = gw_mac.strip().replace('-', ':').lower()
            except Exception:
                pass

        # Fallback BSSID check if netsh show interfaces didn't report it
        if not bssid and (wifi_status == "Connected" or wifi_ssid):
            try:
                bssid_out = run_powershell("netsh wlan show networks mode=bssid")
                current_ssid = ""
                for line in bssid_out.split('\n'):
                    line = line.strip()
                    if "SSID" in line and not ("BSSID" in line) and ":" in line:
                        parts = line.split(":", 1)
                        if len(parts) > 1:
                            current_ssid = parts[1].strip()
                    elif "BSSID" in line and ":" in line:
                        parts = line.split(":", 1)
                        if len(parts) > 1:
                            found_bssid = parts[1].strip()
                            if current_ssid == wifi_ssid or not bssid:
                                bssid = found_bssid
                                if current_ssid == wifi_ssid:
                                    break
            except Exception:
                pass
    
    metrics["wifi_status"] = wifi_status
    metrics["wifi_signal"] = wifi_signal
    metrics["wifi_ssid"] = wifi_ssid
    metrics["wifi_channel"] = wifi_channel
    metrics["wifi_band"] = wifi_band
    metrics["bssid"] = bssid
    metrics["ssid"] = wifi_ssid

    # WHEA memory errors check for hardware failure forecasting
    whea_errors = 0
    if sys.platform == "win32":
        try:
            whea_out = run_powershell("Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-WHEA-Logger'; ID=@(19,47)} -ErrorAction SilentlyContinue | Measure-Object | Select-Object -ExpandProperty Count")
            if whea_out:
                whea_errors = int(whea_out.strip())
        except Exception:
            pass
    metrics["whea_ram_errors"] = whea_errors

    return metrics

def send_report(metrics):
    try:
        data = json.dumps(metrics).encode('utf-8')
        req = urllib.request.Request(
            SERVER_URL, 
            data=data, 
            headers={'Content-Type': 'application/json'}
        )
        with urllib.request.urlopen(req, timeout=5) as response:
            res_body = response.read().decode('utf-8')
            res_json = json.loads(res_body)
            return res_json.get('success', False)
    except urllib.error.URLError as e:
        print(f"Network error reporting metrics to server: {e.reason}")
        return False
    except Exception as e:
        print(f"Error sending telemetry: {e}")
        return False

def main():
    print("=" * 60)
    print("AEROFLEET MONITORING AGENT INITIATED")
    print(f"Host PC: {get_hostname()}")
    print(f"Target Server: {SERVER_URL}")
    print(f"Interval: {REPORT_INTERVAL} seconds")
    print(f"Fallback Mode: {FALLBACK_MODE}")
    print("=" * 60)

    while True:
        try:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Gathering system metrics...", end="", flush=True)
            payload = gather_metrics()
            print("Done. Sending telemetry...", end="", flush=True)
            success = send_report(payload)
            if success:
                print("Success.")
            else:
                print("Failed.")
        except KeyboardInterrupt:
            print("\nMonitoring agent stopped by user request.")
            break
        except Exception as e:
            print(f"\nLoop Exception occurred: {e}")
        
        time.sleep(REPORT_INTERVAL)

if __name__ == "__main__":
    main()
