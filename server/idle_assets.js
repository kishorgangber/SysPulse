// ============================================================
// AeroFleet - Idle-asset & offline-duration tracking (Feature A1,
// $10,000 development plan)
//
// Critical design rule from the plan: raw offline hours are misleading,
// because machines switched off overnight/weekends look "offline" without
// being idle. So "idleness" here is specifically OFFLINE-DURING-WORKING-HOURS,
// computed by intersecting each recorded offline incident (device_incidents,
// already built for A7/SLA) against a configurable business-hours window -
// not total offline time, which would flag nearly the entire fleet as idle
// every single night.
// ============================================================

const fs = require('fs');
const path = require('path');
const telemetryDb = require('./db');

const CONFIG_PATH = path.join(__dirname, 'business_hours_config.json');
const DEFAULT_CONFIG = { workDays: [1, 2, 3, 4, 5, 6], startHour: 9, endHour: 19 }; // Mon-Sat 9-19

function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch (err) {
    return DEFAULT_CONFIG;
  }
}

function saveConfig(config) {
  const safe = {
    workDays: Array.isArray(config.workDays) ? config.workDays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6) : DEFAULT_CONFIG.workDays,
    startHour: Number.isInteger(config.startHour) ? config.startHour : DEFAULT_CONFIG.startHour,
    endHour: Number.isInteger(config.endHour) ? config.endHour : DEFAULT_CONFIG.endHour,
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(safe, null, 2), 'utf8');
  return safe;
}

// Sums how many milliseconds of [startMs, endMs) fall inside the configured
// business-hours window, walking day-by-day (bounded: a 90-day range is at
// most ~90 iterations, trivial even across the whole fleet). Uses the
// server's local time/timezone - this is an on-prem tool, "business hours"
// means the hours where this server's own clock says the office is open.
function businessHoursOverlapMs(startMs, endMs, config) {
  if (endMs <= startMs) return 0;
  let total = 0;
  const cursor = new Date(startMs);
  cursor.setHours(0, 0, 0, 0);

  while (cursor.getTime() < endMs) {
    if (config.workDays.includes(cursor.getDay())) {
      const dayBizStart = new Date(cursor);
      dayBizStart.setHours(config.startHour, 0, 0, 0);
      const dayBizEnd = new Date(cursor);
      dayBizEnd.setHours(config.endHour, 0, 0, 0);

      const overlapStart = Math.max(startMs, dayBizStart.getTime());
      const overlapEnd = Math.min(endMs, dayBizEnd.getTime());
      if (overlapEnd > overlapStart) total += overlapEnd - overlapStart;
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  return total;
}

// Total business-hours milliseconds available in [windowStartMs, now] - the
// denominator for "offline % of working hours", so a device with zero
// business hours in the window (e.g. a brand-new device) doesn't divide by zero.
function totalBusinessHoursMs(windowStartMs, nowMs, config) {
  return businessHoursOverlapMs(windowStartMs, nowMs, config);
}

function computeIdleForDevice(hostname, windowDays, now, config) {
  const windowStartMs = now - windowDays * 24 * 60 * 60 * 1000;
  const incidents = telemetryDb.getIncidents({ hostname, sinceMs: windowStartMs })
    .filter(inc => inc.condition === 'offline');

  let offlineBusinessMs = 0;
  for (const inc of incidents) {
    const start = Math.max(inc.started_at, windowStartMs);
    const end = inc.ended_at ? Math.min(inc.ended_at, now) : now;
    offlineBusinessMs += businessHoursOverlapMs(start, end, config);
  }

  const totalBizMs = totalBusinessHoursMs(windowStartMs, now, config);
  const offlinePercent = totalBizMs > 0 ? Math.round((offlineBusinessMs / totalBizMs) * 1000) / 10 : 0;

  return {
    offlineBusinessHours: Math.round((offlineBusinessMs / (60 * 60 * 1000)) * 10) / 10,
    offlinePercent,
  };
}

// devices: live in-memory device map. Returns one row per device with 30d and
// 90d idle figures plus location/hardware specs, so a redeploy-or-sell
// decision can be made from this one screen without opening each device.
function computeIdleAssetsReport(devices, now = Date.now()) {
  const config = loadConfig();

  const rows = Object.keys(devices).map(hostname => {
    const device = devices[hostname];
    const manual = telemetryDb.getManualFields(hostname);
    const inventory = telemetryDb.getInventory(hostname);
    const idle30 = computeIdleForDevice(hostname, 30, now, config);
    const idle90 = computeIdleForDevice(hostname, 90, now, config);

    return {
      hostname,
      status: device.status,
      lastSeen: device.last_seen,
      offlineBusinessHours30d: idle30.offlineBusinessHours,
      offlinePercent30d: idle30.offlinePercent,
      offlineBusinessHours90d: idle90.offlineBusinessHours,
      offlinePercent90d: idle90.offlinePercent,
      site: manual.site,
      building: manual.building,
      floor: manual.floor,
      block: manual.block,
      desk: manual.desk,
      department: manual.department,
      manufacturer: inventory?.hardware?.manufacturer || null,
      model: inventory?.hardware?.model || null,
      cpu: inventory?.hardware?.cpu || null,
      ramGB: inventory?.ram?.totalRamGB ?? null,
    };
  });

  rows.sort((a, b) => b.offlinePercent90d - a.offlinePercent90d); // most idle first
  return { generatedAt: now, config, devices: rows };
}

module.exports = { loadConfig, saveConfig, businessHoursOverlapMs, computeIdleAssetsReport };
