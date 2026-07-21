// ============================================================
// AeroFleet - Demo mode synthetic fleet (Feature B6, $10,000 plan)
//
// Generates a believable fleet (varied hostnames, statuses, hardware) plus
// backfilled history so every chart/sparkline shipped this project has real
// data to draw on instead of an empty state. Deliberately isolated from real
// data: db.js and fleet_health.js both point at telemetry_demo.db instead of
// telemetry_history.db when AEROFLEET_DEMO_MODE=true (see their own DB_PATH
// comments), and server.js skips loadDatabase/saveDatabase entirely in demo
// mode - synthetic data never touches devices_db.json and never persists
// between restarts (a fresh demo fleet every time is a feature, not a bug).
// ============================================================

const DEPARTMENTS = ['SALES', 'ACCT', 'ENG', 'HR', 'MKT', 'OPS', 'SUPPORT', 'EXEC', 'LEGAL', 'IT'];
const OS_OPTIONS = ['Windows 11 Pro 23H2', 'Windows 11 Enterprise 23H2', 'Windows 10 Pro 22H2'];
const CPU_MODELS = ['Intel Core i5-1240P', 'Intel Core i7-1265U', 'AMD Ryzen 5 5600U', 'Intel Core i5-12500', 'Intel Core i7-13700'];
const MANUFACTURERS = ['Dell Inc.', 'HP Inc.', 'Lenovo', 'Microsoft Corporation'];
const MODELS_BY_MANUFACTURER = {
  'Dell Inc.': ['Latitude 5440', 'OptiPlex 7010', 'Precision 3660'],
  'HP Inc.': ['EliteBook 840 G10', 'ProDesk 400 G9', 'ZBook Firefly 14'],
  'Lenovo': ['ThinkPad T14', 'ThinkCentre M70q', 'ThinkPad X1 Carbon'],
  'Microsoft Corporation': ['Surface Laptop 5', 'Surface Pro 9'],
};
const SOFTWARE_CATALOG = [
  'Google Chrome', 'Microsoft 365 Apps', 'Adobe Acrobat Reader DC', 'Zoom', 'Slack',
  'Microsoft Teams', '7-Zip', 'Notepad++', 'VLC Media Player', 'Microsoft Edge',
];
const SITES = ['HQ - Downtown', 'Riverside Branch', 'North Distribution Center'];

function pick(arr) { return arr[Math.floor(deterministicRandom() * arr.length)]; }
function randInt(min, max) { return Math.floor(deterministicRandom() * (max - min + 1)) + min; }
function randFloat(min, max, decimals = 1) { return parseFloat((deterministicRandom() * (max - min) + min).toFixed(decimals)); }

// Demo data uses a seeded PRNG (not Math.random) so a given run is
// reproducible for support/debugging purposes rather than different on every
// call within the same process lifetime.
let seed = 42;
function deterministicRandom() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}

function macFor(index) {
  const hex = index.toString(16).padStart(6, '0').toUpperCase();
  return `AC:DE:48:${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}`;
}

function generateDiskInfo(healthTarget) {
  let percent;
  if (healthTarget === 'disk_critical') percent = randFloat(96, 99);
  else if (healthTarget === 'disk_warning') percent = randFloat(89, 95);
  else percent = randFloat(20, 75);
  const total = pick([256, 512, 1024]);
  const used = parseFloat((total * percent / 100).toFixed(1));
  return [{ drive: 'C:', total, used, percent, type: pick(['SSD', 'SSD', 'HDD']) }];
}

// Returns `count` synthetic devices shaped exactly like a real /api/report
// payload (minus status/alert_msg - the caller runs the same evaluateStatus()
// used for real telemetry, so demo devices are classified by the identical
// rules real ones are, not a separate hardcoded label).
function generateSyntheticDevices(count = 55) {
  const devices = [];
  const now = Date.now();

  // Fixed proportions: mostly healthy, a handful of warnings, a couple of
  // critical machines, one or two offline - a believable fleet mix, not a
  // uniform random scatter that would look artificial in the demo.
  const targets = [];
  for (let i = 0; i < count; i++) {
    const roll = i / count;
    if (roll < 0.70) targets.push('healthy');
    else if (roll < 0.88) targets.push(pick(['cpu_warning', 'ram_warning', 'disk_warning', 'service_warning']));
    else if (roll < 0.96) targets.push(pick(['cpu_critical', 'ram_critical', 'disk_critical', 'whea_critical']));
    else targets.push('offline');
  }

  for (let i = 0; i < count; i++) {
    const dept = pick(DEPARTMENTS);
    const hostname = `${dept}-PC-${String(i + 1).padStart(3, '0')}`;
    const target = targets[i];
    const manufacturer = pick(MANUFACTURERS);

    const cpu_usage = target === 'cpu_critical' ? randFloat(95, 99)
      : target === 'cpu_warning' ? randFloat(85, 94)
      : randFloat(5, 55);
    const ram_percent = target === 'ram_critical' ? randFloat(90, 99)
      : target === 'ram_warning' ? randFloat(80, 89)
      : randFloat(25, 70);
    const whea_ram_errors = target === 'whea_critical' ? randInt(1, 6) : 0;
    const services = target === 'service_warning'
      ? [{ name: 'Spooler', status: 'Stopped' }]
      : [{ name: 'Spooler', status: 'Running' }];

    const device = {
      id: hostname,
      hostname,
      ip_address: `10.20.${randInt(1, 8)}.${randInt(2, 250)}`,
      mac_address: macFor(i + 1),
      os_name: pick(OS_OPTIONS),
      uptime: randInt(3600, 60 * 60 * 24 * 12),
      cpu_usage,
      ram_total: pick([8, 16, 32]),
      ram_used: 0,
      ram_percent,
      wifi_status: pick(['Connected', 'Connected', 'Connected', 'Disconnected']),
      wifi_signal: randInt(20, 95),
      wifi_ssid: 'CorpWiFi-5G',
      wifi_channel: pick([36, 40, 44, 149]),
      wifi_band: '5GHz',
      whea_ram_errors,
      disk_info: generateDiskInfo(target),
      services,
      last_seen: target === 'offline' ? now - (randInt(2, 48) * 60 * 60 * 1000) : now,
      // Not part of a real payload - demo_data-only fields the caller strips
      // before inserting into the live devices map, used only for backfill.
      _manufacturer: manufacturer,
      _model: pick(MODELS_BY_MANUFACTURER[manufacturer]),
      _cpuModel: pick(CPU_MODELS),
      _site: pick(SITES),
    };
    device.ram_used = parseFloat((device.ram_total * device.ram_percent / 100).toFixed(1));
    devices.push(device);
  }
  return devices;
}

// Extended inventory (hardware/security/software/patches) - shown in the
// device drawer's Extended Inventory tab and read by reports.js/baseline.js
// for compliance scoring. Field names/shapes match agent.ps1's real
// $inventory payload exactly (see client/agent.ps1's extended-report
// section), not a simplified guess - so compliance scoring and baseline
// drift checks classify demo devices the same way they'd classify real ones.
function generateInventoryFor(device) {
  const missingUpdatesCount = device.status === 'critical' ? randInt(3, 9) : device.status === 'warning' ? randInt(1, 3) : 0;
  const isCompliant = device.status === 'online';
  return {
    hostname: device.hostname,
    hardware: {
      manufacturer: device._manufacturer,
      model: device._model,
      serial: `SN${randInt(100000, 999999)}`,
      cpu: device._cpuModel,
      motherboard: `${device._manufacturer} Board`,
      biosVersion: '2.14.0',
    },
    age: { biosReleaseDate: `${2020 + randInt(0, 5)}-0${randInt(1, 9)}-15` },
    ram: {
      totalSlots: 2, populatedSlots: device.ram_total >= 32 ? 2 : 1,
      totalRamGB: device.ram_total, maxSupportedRamGB: 64,
    },
    disks: [{ name: device._model + ' NVMe', temperatureC: randInt(28, 45), wearPercent: randInt(0, 8), readErrorsTotal: 0, powerOnHours: randInt(500, 9000) }],
    battery: { present: false },
    security: {
      bitlocker: [{ drive: 'C:', protectionStatus: isCompliant ? 'On' : pick(['On', 'Off']), volumeStatus: 'FullyEncrypted' }],
      antivirusProducts: ['Windows Defender Antivirus'],
      firewall: { Domain: true, Private: true, Public: isCompliant || deterministicRandom() > 0.2 },
      localAdmins: ['Administrator', dept_admin_for(device.hostname)],
    },
    software: SOFTWARE_CATALOG.slice(0, randInt(4, SOFTWARE_CATALOG.length)).map(name => ({ name, version: '1.0', publisher: 'Various' })),
    patches: { rebootPending: device.status === 'critical', missingUpdatesCount },
  };
}

function dept_admin_for(hostname) {
  return `${hostname.split('-')[0].toLowerCase()}.admin`;
}

// Backfills telemetry_raw (getHistory() prefers raw data for anything inside
// the 7-day raw-retention window - see db.js's getHistory - so without this,
// the device-detail trend chart's 1h/24h/7d range pills would come back
// empty for demo devices even with telemetry_hourly fully populated),
// telemetry_hourly (per-device sparklines and the 30d trend range), and
// fleet_health_snapshots (fleet-wide trend chart) for the last `days` days -
// so every chart shipped this project has something real to draw when the
// demo is opened cold. None of this data exists until this function runs.
function backfillHistory(telemetryDb, fleetHealth, devices, days = 14) {
  const now = Date.now();
  const hourMs = 60 * 60 * 1000;
  const RAW_WINDOW_DAYS = 7; // matches db.js's RAW_RETENTION_MS
  const upsertHourly = telemetryDb.db.prepare(`
    INSERT OR REPLACE INTO telemetry_hourly (hostname, hour_ts, avg_cpu, max_cpu, avg_ram, max_ram, avg_disk, max_disk, min_wifi_signal, sample_count, max_whea_errors)
    VALUES (@hostname, @hour_ts, @avg_cpu, @max_cpu, @avg_ram, @max_ram, @avg_disk, @max_disk, @min_wifi_signal, @sample_count, @max_whea_errors)
  `);
  const insertRaw = telemetryDb.db.prepare(`
    INSERT INTO telemetry_raw (hostname, ts, cpu_usage, ram_percent, disk_percent, wifi_signal, status)
    VALUES (@hostname, @ts, @cpu_usage, @ram_percent, @disk_percent, @wifi_signal, @status)
  `);

  for (const device of devices) {
    if (device.status === 'offline') continue; // no history for a machine that's never reported
    const baseCpu = device.cpu_usage;
    const baseRam = device.ram_percent;
    const baseDisk = device.disk_info[0]?.percent ?? 40;
    // Gentle wander around the device's current reading, not flat-lined.
    const wobble = () => (deterministicRandom() - 0.5) * 12;

    for (let h = days * 24; h >= 0; h--) {
      const hourTs = Math.floor((now - h * hourMs) / hourMs) * hourMs;
      upsertHourly.run({
        hostname: device.hostname,
        hour_ts: hourTs,
        avg_cpu: Math.max(1, Math.min(100, baseCpu + wobble())),
        max_cpu: Math.max(1, Math.min(100, baseCpu + wobble() + 5)),
        avg_ram: Math.max(1, Math.min(100, baseRam + wobble())),
        max_ram: Math.max(1, Math.min(100, baseRam + wobble() + 5)),
        avg_disk: Math.max(1, Math.min(100, baseDisk + wobble() / 3)),
        max_disk: Math.max(1, Math.min(100, baseDisk + wobble() / 3 + 2)),
        min_wifi_signal: device.wifi_signal,
        sample_count: 12,
        max_whea_errors: device.whea_ram_errors,
      });

      // One raw point per hour within the raw-retention window - plenty for
      // a chart to draw, no need to match the real 5s agent cadence.
      if (h <= RAW_WINDOW_DAYS * 24) {
        insertRaw.run({
          hostname: device.hostname,
          ts: hourTs,
          cpu_usage: Math.max(1, Math.min(100, baseCpu + wobble())),
          ram_percent: Math.max(1, Math.min(100, baseRam + wobble())),
          disk_percent: Math.max(1, Math.min(100, baseDisk + wobble() / 3)),
          wifi_signal: device.wifi_signal,
          status: device.status,
        });
      }
    }
  }

  // Fleet-wide snapshot every 5 minutes for the last `days` days - matches
  // the real recorder's cadence so the fleet trend chart's range pills all
  // have plausible density regardless of which one a viewer picks.
  const fiveMinMs = 5 * 60 * 1000;
  const totalPoints = Math.floor((days * 24 * 60) / 5);
  for (let p = totalPoints; p >= 0; p--) {
    const ts = now - p * fiveMinMs;
    // Vary the mix slightly over time so the chart isn't a flat line.
    const jitter = () => Math.round((deterministicRandom() - 0.5) * 3);
    const counts = { online: 0, warning: 0, critical: 0, offline: 0 };
    for (const device of devices) counts[device.status] = (counts[device.status] || 0) + 1;
    const online = Math.max(0, counts.online + jitter());
    const warning = Math.max(0, counts.warning + jitter());
    const critical = Math.max(0, counts.critical + Math.round(jitter() / 2));
    const offline = Math.max(0, counts.offline);
    fleetHealth.recordSnapshot(
      Object.fromEntries(
        [...Array(online)].map((_, i) => [`h${i}`, { status: 'online' }])
          .concat([...Array(warning)].map((_, i) => [`w${i}`, { status: 'warning' }]))
          .concat([...Array(critical)].map((_, i) => [`c${i}`, { status: 'critical' }]))
          .concat([...Array(offline)].map((_, i) => [`o${i}`, { status: 'offline' }]))
      ),
      ts
    );
  }
}

module.exports = { generateSyntheticDevices, generateInventoryFor, backfillHistory };
