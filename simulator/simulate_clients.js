/* -------------------------------------------------------------
 * AEROFLEET - 500+ Client Telemetry Simulator
 * ------------------------------------------------------------- */

const SERVER_URL = 'http://localhost:3000/api/report';
const FLEET_SIZE = 500;
const REPORT_INTERVAL = 30000; // 30 seconds total cycle

// Seed static characteristics for all 500 PCs
const devices = [];
const osOptions = [
  'Windows 11 Pro v23H2',
  'Windows 11 Enterprise',
  'Windows 10 Pro',
  'Ubuntu Linux 24.04 LTS',
  'macOS Sequoia 15.0'
];

function generateStaticDevices() {
  for (let i = 1; i <= FLEET_SIZE; i++) {
    const idNum = String(i).padStart(3, '0');
    const hostname = `PC-CORP-${idNum}`;
    
    // IP Addresses
    const subnet = Math.floor(i / 250) + 10; // Subnet 192.168.10.x and 192.168.11.x
    const host = i % 254 + 1;
    const ip = `192.168.${subnet}.${host}`;

    // MAC Addresses
    const mac = `00:1A:4F:3B:${(i >> 8 & 0xFF).toString(16).padStart(2, '0').toUpperCase()}:${(i & 0xFF).toString(16).padStart(2, '0').toUpperCase()}`;

    // OS
    const os = osOptions[i % osOptions.length];

    // Total RAM (8GB, 16GB, 32GB, 64GB)
    const ramOptions = [8.0, 16.0, 32.0, 64.0];
    const ramTotal = ramOptions[i % ramOptions.length];

    // Disk drive configurations
    const diskSize = i % 2 === 0 ? 512.0 : 1024.0;
    const baseDiskPct = 40 + (i % 45); // Base usage 40% to 85%
    const diskUsed = (baseDiskPct / 100) * diskSize;

    // Wifi or Ethernet connection
    const isWifi = i % 3 !== 0; // 66% WiFi, 33% Ethernet
    const wifiSSID = isWifi ? (i % 2 === 0 ? 'HQ_Corporate_WiFi' : 'HQ_Employee_5G') : '';

    // Assign anomaly flags to specific nodes to demo warning/critical alerts
    let anomalyType = 'none';
    if (i === 12) anomalyType = 'cpu_spike';       // High CPU load
    if (i === 45) anomalyType = 'ram_leak';        // High memory usage
    if (i === 104) anomalyType = 'disk_full';      // Disk running out of space
    if (i === 203) anomalyType = 'wifi_drop';      // Weak Wi-Fi signal
    if (i === 350) anomalyType = 'offline_sim';    // Simulates an offline node (stops reporting)
    if (i === 420) anomalyType = 'intermittent';   // Intermittent spikes

    devices.push({
      hostname,
      ip_address: ip,
      mac_address: mac,
      os_name: os,
      ram_total: ramTotal,
      ram_used: (0.3 * ramTotal), // Base used: 30%
      diskSize,
      diskUsed,
      isWifi,
      wifiSSID,
      wifi_signal: isWifi ? 80 : null,
      uptime: 3600 + (i * 120),
      anomalyType,
      lastReported: 0
    });
  }
}

// Update telemetry with noise and anomalies
function generateTelemetry(device) {
  let cpu = 1 + Math.random() * 15; // Idle CPU 1-16%
  let ramPct = 30 + Math.random() * 15; // RAM usage 30-45%
  let wifiSig = device.isWifi ? (75 + Math.floor(Math.random() * 20)) : null; // Wifi signal 75-95%
  let diskPct = (device.diskUsed / device.diskSize) * 100;

  // Apply simulated anomalies
  switch (device.anomalyType) {
    case 'cpu_spike':
      // CPU spiked to critical
      cpu = 96.2 + Math.random() * 3.5;
      break;
    case 'ram_leak':
      // RAM leak simulation (97% load)
      ramPct = 96.5 + Math.random() * 2.0;
      break;
    case 'disk_full':
      // Disk full warning (>97% space taken)
      diskPct = 97.4 + Math.random() * 1.5;
      break;
    case 'wifi_drop':
      // Weak wifi connection
      wifiSig = 5 + Math.floor(Math.random() * 8);
      break;
    case 'intermittent':
      // Spikes every minute or so
      const nowMin = new Date().getMinutes();
      if (nowMin % 2 === 0) {
        cpu = 98.4;
        ramPct = 89.2;
      }
      break;
  }

  // Calculate RAM used in GB
  const ramUsed = (ramPct / 100) * device.ram_total;
  
  // Format disks info
  const diskUsedActual = (diskPct / 100) * device.diskSize;
  const disk_info = [
    {
      drive: 'C:',
      total: device.diskSize,
      used: diskUsedActual,
      percent: diskPct,
      type: 'SSD'
    }
  ];

  // Random uptime ticks
  device.uptime += 30;

  return {
    hostname: device.hostname,
    ip_address: device.ip_address,
    mac_address: device.mac_address,
    os_name: device.os_name,
    uptime: device.uptime,
    cpu_usage: cpu,
    ram_total: device.ram_total,
    ram_used: ramUsed,
    ram_percent: ramPct,
    wifi_status: device.isWifi ? 'Connected' : 'Ethernet',
    wifi_signal: wifiSig,
    wifi_ssid: device.wifiSSID,
    disk_info: disk_info
  };
}

// HTTP POST Report requester
async function postReport(payload) {
  try {
    const res = await fetch(SERVER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      console.error(`Error reporting ${payload.hostname}: Server returned ${res.status}`);
    }
  } catch (err) {
    console.error(`Error reporting ${payload.hostname}: Connection failed.`, err.message);
  }
}

// Fleet simulation loop
function startSimulation() {
  console.log(`Starting telemetry simulation for ${FLEET_SIZE} devices...`);

  // To prevent overloading the server at a single millisecond,
  // we spread the reporting of the 500 devices evenly across the 30-second window.
  // 500 devices / 30 seconds = ~16.6 devices per second (or 1 device every 60ms).
  const msInterval = REPORT_INTERVAL / FLEET_SIZE; 
  let currentIndex = 0;

  setInterval(() => {
    const device = devices[currentIndex];
    
    // Simulate offline device (PC-CORP-350 stops posting reports)
    if (device.anomalyType !== 'offline_sim') {
      const payload = generateTelemetry(device);
      postReport(payload);
    } else {
      // Offline PC does not report. It will be marked offline on server side.
    }

    currentIndex = (currentIndex + 1) % FLEET_SIZE;
  }, msInterval);
}

// Init
generateStaticDevices();
startSimulation();

console.log('=============================================================');
console.log('AEROFLEET NETWORK SIMULATOR ONLINE');
console.log(`Simulating: ${FLEET_SIZE} concurrent nodes`);
console.log(`Reporting Cycle: All nodes report once every ${REPORT_INTERVAL / 1000}s`);
console.log('Target Server Endpoint:', SERVER_URL);
console.log('Anomalies Activated:');
console.log(' - PC-CORP-012: Sustained Critical CPU Spike');
console.log(' - PC-CORP-045: Memory Leak (Critical RAM)');
console.log(' - PC-CORP-104: Low Disk Storage space on C: Drive');
console.log(' - PC-CORP-203: Extremely Weak Wifi Connection');
console.log(' - PC-CORP-350: Silent node (Offline Alert Test)');
console.log('=============================================================');
