// ============================================================
// AeroFleet - Spare-parts stock linkage (Feature B6)
//
// Stock levels/reorder thresholds are business facts, entered manually (same
// reasoning as software_licenses). The "tie monitoring to procurement" part -
// reordering based on FAILURE TRENDS, not just raw stock level - reuses B1's
// predictive failure score: devices at High/Critical risk with a specific
// contributing factor (WHEA errors, disk wear/read-errors, battery wear) are
// counted as "likely to need this part soon" and folded into the suggested
// reorder quantity.
//
// Honest about what has no telemetry signal: PSUs have no health data anywhere
// in this codebase (no agent collects power-supply telemetry), so a PSU line
// item only ever gets a plain low-stock check, never a fabricated risk count -
// same for any category not listed in FAILURE_SIGNAL_CATEGORIES below.
// ============================================================

const telemetryDb = require('./db');
const failureScore = require('./failure_score');

const STORAGE_CATEGORIES = new Set(['ssd', 'hdd']);
const CATEGORIES_WITH_FAILURE_SIGNAL = new Set(['ram', 'battery', 'ssd', 'hdd']);

// Counts devices at High/Critical failure risk, bucketed by which component the
// contributing factor points at. Disk wear/read-errors can't be reliably
// attributed to SSD vs HDD from the SMART data collected, so both storage
// categories draw from the same combined count rather than guessing.
function estimateAtRiskCounts(devices) {
  const scores = failureScore.computeFleetFailureScores(devices);
  const counts = { ram: 0, storage: 0, battery: 0 };

  for (const s of scores) {
    if (s.riskBand !== 'High' && s.riskBand !== 'Critical') continue;
    const factorTypes = new Set(s.factors.map(f => f.factor));
    if (factorTypes.has('whea_errors')) counts.ram++;
    if (factorTypes.has('disk_wear') || factorTypes.has('disk_read_errors')) counts.storage++;
    if (factorTypes.has('battery_wear')) counts.battery++;
  }
  return counts;
}

function atRiskCountForCategory(category, atRisk) {
  if (category === 'ram') return atRisk.ram;
  if (STORAGE_CATEGORIES.has(category)) return atRisk.storage;
  if (category === 'battery') return atRisk.battery;
  return 0; // no telemetry signal for this category (e.g. psu, other) - plain stock check only
}

// devices: live in-memory device map from server.js.
function computeReorderSuggestions(devices) {
  const parts = telemetryDb.getSpareParts();
  const atRisk = estimateAtRiskCounts(devices);

  return parts.map(part => {
    const atRiskDeviceCount = atRiskCountForCategory(part.category, atRisk);
    const hasFailureSignal = CATEGORIES_WITH_FAILURE_SIGNAL.has(part.category);
    // Target stock = safety buffer (reorder_threshold) + one unit per device likely
    // to need this part soon, based on current failure-risk counts.
    const targetStock = part.reorder_threshold + atRiskDeviceCount;
    const suggestedReorderQty = Math.max(0, targetStock - part.quantity_on_hand);

    return {
      ...part,
      atRiskDeviceCount,
      hasFailureSignal,
      suggestReorder: suggestedReorderQty > 0,
      suggestedReorderQty
    };
  }).sort((a, b) => b.suggestedReorderQty - a.suggestedReorderQty); // most urgent first
}

module.exports = { computeReorderSuggestions };
