// ============================================================
// AeroFleet - Auto-remediation / policy engine (Part A1 of the $5000 upgrade plan)
//
// Reacts to conditions detected on each telemetry report by firing the SAME
// remote-action pipeline the dashboard's manual "Remote Actions" feature (A10)
// already uses - clear_temp, restart_service - instead of only alerting.
// This is the "tells you" -> "fixes it" jump the upgrade plan calls the single
// biggest value leap, so it ships deliberately conservative:
//   - Disabled by default (remediation_config.json, gitignored like alerts_config.json).
//   - Even once enabled, individual rules default to dryRun: true - they log what
//     WOULD have run (visible in the Audit Log) without touching the machine,
//     until an admin flips that specific rule live.
//   - A per-device+condition cooldown (independent of alerts.js's own cooldown)
//     stops a device stuck in a bad state from having the same fix re-run every
//     few seconds while the underlying problem persists.
//
// Only two conditions are wired up, matching the upgrade plan's own examples
// exactly - disk full and a monitored service being down. A "runaway process"
// rule was deliberately left out: telemetry only has aggregate CPU%, not a
// per-process breakdown, so there is no sound way to pick WHICH process to
// kill automatically without new agent-side plumbing.
// ============================================================

const fs = require('fs');
const path = require('path');
const telemetryDb = require('./db');

const CONFIG_PATH = path.join(__dirname, 'remediation_config.json');

const DEFAULT_CONFIG = {
  enabled: false,
  cooldownMinutes: 30,
  rules: [
    { id: 'disk-full-clear-temp', condition: 'disk_critical', action: 'clear_temp', enabled: true, dryRun: true },
    { id: 'service-down-restart', condition: 'service_down', action: 'restart_service', enabled: true, dryRun: true }
  ]
};

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    return DEFAULT_CONFIG;
  }
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
}

const lastActed = new Map(); // `${hostname}:${condition}` -> timestamp

function withinCooldown(hostname, condition, cooldownMinutes) {
  const key = `${hostname}:${condition}`;
  const last = lastActed.get(key);
  const now = Date.now();
  if (last && now - last < cooldownMinutes * 60 * 1000) return true;
  lastActed.set(key, now);
  return false;
}

// Reads the structured problems evaluateStatus() attaches to the device (see
// server.js) and returns at most one actionable {condition, param} per problem
// type, since e.g. two full drives should still only trigger clear_temp once.
function findMatches(device) {
  const problems = device.problems || [];
  const matches = [];
  if (problems.some(p => p.code === 'disk_critical')) {
    matches.push({ condition: 'disk_critical', param: undefined });
  }
  const downService = problems.find(p => p.code === 'service_down');
  if (downService) {
    matches.push({ condition: 'service_down', param: downService.name });
  }
  return matches;
}

// runRemoteAction: injected from server.js - (hostname, action, param) => Promise<{success, message}>.
// Keeps this module ignorant of execFile/PowerShell paths, same separation predictions.js
// already uses for alert dispatch (it calls into alerts.js rather than sending mail itself).
async function evaluate(device, runRemoteAction) {
  const config = loadConfig();
  if (!config.enabled) return;

  const matches = findMatches(device);
  if (matches.length === 0) return;

  for (const match of matches) {
    const rule = (config.rules || []).find(r => r.condition === match.condition && r.enabled);
    if (!rule) continue;
    if (withinCooldown(device.hostname, match.condition, config.cooldownMinutes ?? 30)) continue;

    const dryRun = rule.dryRun !== false; // default to dry-run if unset, never default to live
    if (dryRun) {
      telemetryDb.logAudit({
        username: 'system', role: 'auto-remediation', hostname: device.hostname,
        action: `dryrun:${rule.action}`, params: match.param ? { param: match.param } : undefined,
        success: true, message: `[DRY RUN] Would have run '${rule.action}' - rule '${rule.id}' matched condition '${match.condition}'. No action taken.`
      });
      continue;
    }

    try {
      const result = await runRemoteAction(device.hostname, rule.action, match.param);
      telemetryDb.logAudit({
        username: 'system', role: 'auto-remediation', hostname: device.hostname,
        action: `auto:${rule.action}`, params: match.param ? { param: match.param } : undefined,
        success: result.success, message: result.message
      });
    } catch (err) {
      telemetryDb.logAudit({
        username: 'system', role: 'auto-remediation', hostname: device.hostname,
        action: `auto:${rule.action}`, params: match.param ? { param: match.param } : undefined,
        success: false, message: err.message
      });
    }
  }
}

module.exports = { evaluate, loadConfig, saveConfig, DEFAULT_CONFIG };
