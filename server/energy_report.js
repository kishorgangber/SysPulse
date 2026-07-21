// ============================================================
// AeroFleet - Energy & cost reporting (Feature D6, $10,000 plan)
//
// Honest about what's measured vs estimated: no agent here meters actual
// power draw - that needs specialized hardware (smart PDUs, per-outlet
// meters) this project doesn't have. What IS real: how many hours each
// device actually reported telemetry (i.e. was powered on) over the window,
// from telemetry_hourly. Wattage-per-hour and $/kWh are admin-configurable
// ASSUMPTIONS applied on top of that real on/off signal, not measurements -
// the report is explicit about this distinction rather than presenting an
// estimate as metered fact.
// ============================================================

const fs = require('fs');
const path = require('path');
const telemetryDb = require('./db');

const CONFIG_PATH = path.join(__dirname, 'energy_config.json');
const DEFAULT_CONFIG = {
  costPerKwh: 0.15,
  activeWattsPerDevice: 65, // typical office desktop while powered on and reporting
  offWattsPerDevice: 2,     // most desktops still draw a couple watts of standby power when "off"
};

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(fields) {
  const merged = { ...loadConfig(), ...fields };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

// devices: live in-memory device map from server.js (used only for the full
// hostname list, so a device with zero reporting hours in the window still
// shows up as "fully off" rather than being silently omitted).
function computeEnergyReport(devices, windowDays = 30) {
  const config = loadConfig();
  const sinceMs = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const totalWindowHours = windowDays * 24;

  const hoursOnByHost = {};
  for (const row of telemetryDb.getHourlyReportCounts(sinceMs)) {
    hoursOnByHost[row.hostname] = row.hours_on;
  }

  const perDevice = Object.keys(devices).map(hostname => {
    const hoursOn = Math.min(totalWindowHours, hoursOnByHost[hostname] || 0);
    const hoursOff = totalWindowHours - hoursOn;
    const kWh = (hoursOn * config.activeWattsPerDevice + hoursOff * config.offWattsPerDevice) / 1000;
    const estimatedCost = kWh * config.costPerKwh;
    return {
      hostname,
      hoursOn,
      hoursOff,
      estimatedKwh: Math.round(kWh * 100) / 100,
      estimatedCost: Math.round(estimatedCost * 100) / 100,
    };
  }).sort((a, b) => b.estimatedCost - a.estimatedCost);

  const totals = perDevice.reduce((acc, d) => ({
    kWh: acc.kWh + d.estimatedKwh,
    cost: acc.cost + d.estimatedCost,
  }), { kWh: 0, cost: 0 });

  return {
    windowDays,
    config,
    totals: {
      estimatedKwh: Math.round(totals.kWh * 100) / 100,
      estimatedCost: Math.round(totals.cost * 100) / 100,
    },
    devices: perDevice,
  };
}

module.exports = { loadConfig, saveConfig, computeEnergyReport };
