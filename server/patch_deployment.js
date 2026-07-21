// ============================================================
// AeroFleet - Patch deployment & maintenance windows (Feature D2, $10,000 plan)
//
// Gated per the plan's own rule: this only ships now because patch REPORTING
// (missingUpdatesCount/rebootPending, already in extended inventory) has been
// live and trusted, and the product owner explicitly approved building the
// ACTION side. Same conservative defaults as remediation.js (A1) and D1's
// software deployment:
//   - Disabled by default (patch_config.json, gitignored).
//   - Even once enabled, installation is only allowed inside an admin-defined
//     maintenance window, if any windows are configured - not "whenever an
//     admin happens to click the button" the way D1 software installs are.
//   - Uses the SAME dayOfWeek convention as idle_assets.js's business hours
//     (JS Date.getDay(): 0=Sunday..6=Saturday), for consistency.
// ============================================================

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'patch_config.json');
const DEFAULT_CONFIG = { enabled: false, maintenanceWindows: [] };

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      enabled: !!raw.enabled,
      maintenanceWindows: Array.isArray(raw.maintenanceWindows)
        ? raw.maintenanceWindows.filter(w =>
            Number.isInteger(w.dayOfWeek) && w.dayOfWeek >= 0 && w.dayOfWeek <= 6 &&
            Number.isInteger(w.startHour) && w.startHour >= 0 && w.startHour <= 23 &&
            Number.isInteger(w.endHour) && w.endHour >= 1 && w.endHour <= 24 &&
            w.startHour < w.endHour)
        : [],
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(config) {
  const merged = {
    enabled: !!config.enabled,
    maintenanceWindows: Array.isArray(config.maintenanceWindows) ? config.maintenanceWindows : [],
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function isWithinMaintenanceWindow(config, now = new Date()) {
  if (config.maintenanceWindows.length === 0) return true; // no windows configured = unrestricted by time
  const day = now.getDay();
  const hour = now.getHours();
  return config.maintenanceWindows.some(w => w.dayOfWeek === day && hour >= w.startHour && hour < w.endHour);
}

// Central gate the install_patches action goes through before ever reaching
// remote_action.ps1 - returns null if allowed, or a user-facing reason if not.
function checkPatchDeploymentAllowed(now = new Date()) {
  const config = loadConfig();
  if (!config.enabled) {
    return 'Patch deployment is disabled - enable it in the Patch Deployment admin panel first.';
  }
  if (!isWithinMaintenanceWindow(config, now)) {
    return 'Outside all configured maintenance windows - patch installation is only allowed during a scheduled window.';
  }
  return null;
}

module.exports = { loadConfig, saveConfig, isWithinMaintenanceWindow, checkPatchDeploymentAllowed };
