// ============================================================
// AeroFleet - Predictive failure score (Feature B1)
//
// One 0-100 risk score per device, combining signals already collected by the
// agent - SMART disk wear/read-errors/temperature (B1's own inventory section),
// machine age (BIOS release date, B5), WHEA RAM errors (already live telemetry),
// and battery wear on laptops (B3) - so, per the upgrade plan, this is synthesis
// on top of existing plumbing, not a new agent capability.
//
// Distinct from Feature A9 (predictive early-warning): A9 looks at TRENDS over
// time (disk filling up, RAM climbing) to warn about capacity/usage problems.
// This is a snapshot HARDWARE risk score - is the physical machine itself
// heading toward failure - so the two don't overlap or double-count.
//
// Each contributing factor is capped independently so no single bad signal (e.g.
// one already-ancient machine) can single-handedly blow the score to 100 and
// drown out everything else - a deliberately readable, explainable score rather
// than a black box, same philosophy as sla.js's reliability formula.
// ============================================================

const telemetryDb = require('./db');
const alerts = require('./alerts');

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

function ageYearsFromBiosDate(biosReleaseDate) {
  if (!biosReleaseDate) return null;
  const releaseMs = new Date(biosReleaseDate + 'T00:00:00Z').getTime();
  if (Number.isNaN(releaseMs)) return null;
  return (Date.now() - releaseMs) / YEAR_MS;
}

function computeFailureScore(hostname, device, inv) {
  const factors = [];
  let score = 0;
  let signalsAvailable = 0;

  const disks = inv && Array.isArray(inv.disks) ? inv.disks : [];

  const wearValues = disks.map(d => d.wearPercent).filter(v => typeof v === 'number');
  if (wearValues.length > 0) {
    signalsAvailable++;
    const maxWear = Math.max(...wearValues);
    const pts = Math.min(35, maxWear * 0.35);
    score += pts;
    if (maxWear >= 20) factors.push({ factor: 'disk_wear', detail: `Highest disk wear: ${maxWear}% of estimated life used.`, points: Math.round(pts) });
  }

  const readErrorValues = disks.map(d => d.readErrorsTotal).filter(v => typeof v === 'number');
  if (readErrorValues.length > 0) {
    signalsAvailable++;
    const maxReadErrors = Math.max(...readErrorValues);
    const pts = Math.min(20, maxReadErrors * 2);
    score += pts;
    if (maxReadErrors > 0) factors.push({ factor: 'disk_read_errors', detail: `${maxReadErrors} cumulative disk read error(s) reported.`, points: Math.round(pts) });
  }

  const tempValues = disks.map(d => d.temperatureC).filter(v => typeof v === 'number');
  if (tempValues.length > 0) {
    signalsAvailable++;
    const maxTemp = Math.max(...tempValues);
    const pts = Math.min(15, Math.max(0, (maxTemp - 45) * 1.5));
    score += pts;
    if (maxTemp > 45) factors.push({ factor: 'disk_temperature', detail: `Highest disk temperature: ${maxTemp}°C.`, points: Math.round(pts) });
  }

  const ageYears = inv && inv.age ? ageYearsFromBiosDate(inv.age.biosReleaseDate) : null;
  if (ageYears !== null) {
    signalsAvailable++;
    const pts = Math.min(20, Math.max(0, (ageYears - 3) * 5));
    score += pts;
    if (ageYears >= 4) factors.push({ factor: 'machine_age', detail: `Machine is approximately ${ageYears.toFixed(1)} years old.`, points: Math.round(pts) });
  }

  if (device) {
    signalsAvailable++;
    const whea = device.whea_ram_errors || 0;
    const pts = Math.min(25, whea * 5);
    score += pts;
    if (whea > 0) factors.push({ factor: 'whea_errors', detail: `${whea} WHEA memory hardware error(s) detected.`, points: Math.round(pts) });
  }

  if (inv && inv.battery && inv.battery.present && typeof inv.battery.wearPercent === 'number') {
    signalsAvailable++;
    const pts = Math.min(15, Math.max(0, inv.battery.wearPercent * 0.15));
    score += pts;
    if (inv.battery.wearPercent >= 30) factors.push({ factor: 'battery_wear', detail: `Battery wear: ${inv.battery.wearPercent}% capacity lost.`, points: Math.round(pts) });
  }

  const riskScore = signalsAvailable > 0 ? Math.round(Math.min(100, score)) : null;
  let riskBand = null;
  if (riskScore !== null) {
    if (riskScore >= 70) riskBand = 'Critical';
    else if (riskScore >= 45) riskBand = 'High';
    else if (riskScore >= 20) riskBand = 'Moderate';
    else riskBand = 'Low';
  }

  return {
    hostname,
    riskScore,
    riskBand,
    factors: factors.sort((a, b) => b.points - a.points),
    signalsAvailable,
    ageYears: ageYears !== null ? Math.round(ageYears * 10) / 10 : null
  };
}

// devices: live in-memory device map from server.js.
function computeFleetFailureScores(devices) {
  return Object.keys(devices)
    .map(hostname => computeFailureScore(hostname, devices[hostname], telemetryDb.getInventory(hostname)))
    .sort((a, b) => (b.riskScore ?? -1) - (a.riskScore ?? -1)); // worst first; no-data devices sort last, not "safe"
}

// Daily digest, same reasoning as licenses.js/baseline.js - one summary a day for
// any device that has crossed into Critical, not a re-alert on every hourly check.
let lastCheckedDate = null;
function checkFailureRisk(devices) {
  const today = new Date().toISOString().slice(0, 10);
  if (lastCheckedDate === today) return;
  lastCheckedDate = today;

  const scores = computeFleetFailureScores(devices);
  const critical = scores.filter(s => s.riskBand === 'Critical');
  if (critical.length === 0) return;

  const syntheticDevice = {
    hostname: 'Predictive Failure Score',
    ip_address: 'N/A',
    status: 'failure-risk',
    alert_msg: `${critical.length} device(s) at Critical hardware-failure risk: ${critical.map(s => `${s.hostname} (${s.riskScore})`).slice(0, 20).join(', ')}${critical.length > 20 ? `, and ${critical.length - 20} more` : ''}.`
  };
  telemetryDb.logAlertHistory(syntheticDevice.hostname, 'failure-risk', syntheticDevice.alert_msg);
  alerts.notifyStatusChange(syntheticDevice, 'failure-risk').catch(() => {});

  return { checked: scores.length, critical: critical.length };
}

module.exports = { computeFailureScore, computeFleetFailureScores, checkFailureRisk };
