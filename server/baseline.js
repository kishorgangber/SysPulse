// ============================================================
// AeroFleet - Configuration / baseline drift detection (Feature A6)
//
// An admin defines a 'gold' baseline - required software, disallowed software,
// expected service state, and (optionally) a baseline OS build - and every
// device is checked against it. Deliberately does NOT re-check BitLocker/AV/
// firewall/patch status: that's already Feature A3's job (the Compliance &
// Audit pack). This feature is about STANDARDISATION (does every machine look
// like it's supposed to), not the security-posture attestation A3 covers -
// keeping them separate avoids two features disagreeing about the same fact.
//
// All three checks reuse data already flowing in:
//   - required/disallowed software -> the A7 software inventory
//   - service state -> the A1 $MonitoredServices telemetry (device.services)
//   - OS build -> the os_name string already in every report
// So, like the rest of this upgrade phase, this is synthesis on top of existing
// plumbing, not a new agent capability.
// ============================================================

const fs = require('fs');
const path = require('path');
const telemetryDb = require('./db');
const alerts = require('./alerts');

const CONFIG_PATH = path.join(__dirname, 'baseline_config.json');

const DEFAULT_CONFIG = {
  requiredSoftware: [],
  disallowedSoftware: [],
  expectedServices: [],
  baselineOsBuild: null
};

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
    requiredSoftware: Array.isArray(config.requiredSoftware) ? config.requiredSoftware : [],
    disallowedSoftware: Array.isArray(config.disallowedSoftware) ? config.disallowedSoftware : [],
    expectedServices: Array.isArray(config.expectedServices) ? config.expectedServices : [],
    baselineOsBuild: config.baselineOsBuild || null
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(safe, null, 2), 'utf8');
  return safe;
}

function matches(name, pattern) {
  return !!name && name.toLowerCase().includes(pattern.toLowerCase());
}

function computeDriftForDevice(device, inv, config) {
  const findings = [];
  const software = inv && Array.isArray(inv.software) ? inv.software : null;

  if (software) {
    for (const req of config.requiredSoftware) {
      if (!software.some(sw => matches(sw.name, req.matchPattern))) {
        findings.push({ type: 'missing_required_software', label: req.name, detail: `Required software '${req.name}' not found.` });
      }
    }
    for (const dis of config.disallowedSoftware) {
      if (software.some(sw => matches(sw.name, dis.matchPattern))) {
        findings.push({ type: 'disallowed_software_present', label: dis.name, detail: `Disallowed software '${dis.name}' is installed.` });
      }
    }
  }

  if (Array.isArray(device.services)) {
    for (const expected of config.expectedServices) {
      const actual = device.services.find(s => s.name === expected.name);
      if (actual && actual.status !== expected.expectedState) {
        findings.push({
          type: 'service_state_drift', label: expected.name,
          detail: `Service '${expected.name}' expected ${expected.expectedState}, found ${actual.status}.`
        });
      }
    }
  }

  if (config.baselineOsBuild && device.os_name && !device.os_name.includes(config.baselineOsBuild)) {
    findings.push({
      type: 'os_build_drift', label: 'OS Build',
      detail: `Expected an OS build containing '${config.baselineOsBuild}', reported '${device.os_name}'.`
    });
  }

  return findings;
}

// devices: live in-memory device map from server.js.
function computeFleetDrift(devices) {
  const config = loadConfig();
  const hasAnyBaseline = config.requiredSoftware.length || config.disallowedSoftware.length ||
    config.expectedServices.length || config.baselineOsBuild;

  const results = Object.keys(devices).map(hostname => {
    const device = devices[hostname];
    const inv = telemetryDb.getInventory(hostname);
    const findings = computeDriftForDevice(device, inv, config);
    return { hostname, hasInventory: !!inv, findings, drifted: findings.length > 0 };
  });

  const summary = {
    hasAnyBaseline: !!hasAnyBaseline,
    totalDevices: results.length,
    driftedCount: results.filter(r => r.drifted).length,
    compliantCount: results.filter(r => !r.drifted).length
  };

  return { config, results, summary };
}

// Daily digest (not per-device alerts, and not hourly-repeating) so a baseline with
// many drifted machines doesn't spam one email per device per hour - one summary a
// day is plenty to act on, same reasoning as licenses.js's renewal check.
let lastCheckedDate = null;
function checkDrift(devices) {
  const today = new Date().toISOString().slice(0, 10);
  if (lastCheckedDate === today) return;
  lastCheckedDate = today;

  const { summary, results } = computeFleetDrift(devices);
  if (!summary.hasAnyBaseline || summary.driftedCount === 0) return;

  const driftedHostnames = results.filter(r => r.drifted).map(r => r.hostname);
  const syntheticDevice = {
    hostname: 'Configuration Baseline',
    ip_address: 'N/A',
    status: 'baseline-drift',
    alert_msg: `${summary.driftedCount} of ${summary.totalDevices} device(s) have drifted from the configured baseline: ${driftedHostnames.slice(0, 20).join(', ')}${driftedHostnames.length > 20 ? `, and ${driftedHostnames.length - 20} more` : ''}.`
  };
  telemetryDb.logAlertHistory(syntheticDevice.hostname, 'baseline-drift', syntheticDevice.alert_msg);
  alerts.notifyStatusChange(syntheticDevice, 'baseline-drift').catch(() => {});

  return { checked: summary.totalDevices, drifted: summary.driftedCount };
}

module.exports = { loadConfig, saveConfig, computeFleetDrift, checkDrift };
