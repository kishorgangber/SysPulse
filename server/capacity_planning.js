// ============================================================
// AeroFleet - Capacity planning / upgrade advisor (Feature D5, $10,000 plan)
//
// Distinct from B1 (predictive FAILURE risk - is the hardware breaking down)
// and A9 (early-warning USAGE trends) - this is about PLANNED refresh/upgrade
// budgeting: which machines are capacity-constrained or aging enough to plan
// for proactively, independent of whether anything is actually failing yet.
// Reuses B1's age calculation and disk-wear factor, and A9's already-computed
// RAM-pressure verdict, rather than re-deriving any of them from scratch -
// one age/wear/RAM-trend computation in the codebase, not three.
// ============================================================

const telemetryDb = require('./db');
const failureScore = require('./failure_score');

const RAM_UPGRADE_THRESHOLD_GB = 8; // 8GB or less is capacity-constrained by modern standards
const AGE_REFRESH_YEARS = 4; // matches failure_score.js's own aging-factor threshold, for consistency

const AGE_BUCKETS = [
  { label: '0-2 years', maxYears: 2 },
  { label: '2-4 years', maxYears: 4 },
  { label: '4-6 years', maxYears: 6 },
  { label: '6+ years', maxYears: Infinity },
];

function ageBucketFor(ageYears) {
  if (ageYears === null || ageYears === undefined) return 'Unknown';
  return AGE_BUCKETS.find(b => ageYears <= b.maxYears).label;
}

function computeDeviceAdvisory(hostname, inv, prediction, failureResult) {
  const recommendations = [];

  const totalRamGB = inv?.ram?.totalRamGB ?? null;
  const maxSupportedRamGB = inv?.ram?.maxSupportedRamGB ?? null;
  const populatedSlots = inv?.ram?.populatedSlots ?? null;
  const totalSlots = inv?.ram?.totalSlots ?? null;
  const ramConstrainedByUsage = prediction?.ram?.actionable === true;
  const ramSmallInAbsoluteTerms = totalRamGB !== null && totalRamGB <= RAM_UPGRADE_THRESHOLD_GB;

  if (ramSmallInAbsoluteTerms || ramConstrainedByUsage) {
    const hasEmptySlot = populatedSlots !== null && totalSlots !== null && populatedSlots < totalSlots;
    const hasHeadroom = maxSupportedRamGB !== null && totalRamGB !== null && maxSupportedRamGB > totalRamGB;

    let detail;
    if (ramConstrainedByUsage && ramSmallInAbsoluteTerms) {
      detail = `Only ${totalRamGB}GB RAM installed and actively running low (${prediction.ram.currentPercent}%, still climbing).`;
    } else if (ramConstrainedByUsage) {
      detail = `RAM usage chronically high and climbing (${prediction.ram.currentPercent}%, +${prediction.ram.percentPerDay}%/day) despite ${totalRamGB}GB installed.`;
    } else {
      detail = `Only ${totalRamGB}GB RAM installed.`;
    }
    if (hasHeadroom) {
      detail += hasEmptySlot
        ? ` An empty DIMM slot is available - a low-cost add is possible (supports up to ${maxSupportedRamGB}GB).`
        : ` All ${totalSlots} slot(s) are populated - an upgrade means swapping sticks, not just adding one (supports up to ${maxSupportedRamGB}GB).`;
    }
    recommendations.push({ type: 'ram_upgrade', detail, priority: ramConstrainedByUsage ? 'high' : 'medium' });
  }

  const ageYears = failureResult?.ageYears ?? null;
  if (ageYears !== null && ageYears >= AGE_REFRESH_YEARS) {
    recommendations.push({
      type: 'hardware_refresh',
      detail: `Machine is approximately ${ageYears.toFixed(1)} years old - due for refresh-cycle budgeting.`,
      priority: ageYears >= AGE_REFRESH_YEARS + 2 ? 'high' : 'medium',
    });
  }

  // Reuse B1's disk-wear factor rather than re-deriving it - a disk wearing out
  // is as much a "plan the replacement" signal as a "may fail soon" one.
  const wearFactor = failureResult?.factors?.find(f => f.factor === 'disk_wear');
  if (wearFactor) {
    recommendations.push({
      type: 'disk_replacement',
      detail: wearFactor.detail,
      priority: failureResult.riskBand === 'Critical' ? 'high' : 'medium',
    });
  }

  return { hostname, ageYears, totalRamGB, recommendations };
}

// devices: live in-memory device map from server.js.
function computeCapacityAdvisor(devices) {
  const hostnames = Object.keys(devices);
  const advisories = hostnames.map(hostname => {
    const inv = telemetryDb.getInventory(hostname);
    const prediction = telemetryDb.getPredictions(hostname);
    const failureResult = failureScore.computeFailureScore(hostname, devices[hostname], inv);
    return computeDeviceAdvisory(hostname, inv, prediction, failureResult);
  });

  const withRecommendations = advisories
    .filter(a => a.recommendations.length > 0)
    .sort((a, b) => {
      const aHigh = a.recommendations.some(r => r.priority === 'high');
      const bHigh = b.recommendations.some(r => r.priority === 'high');
      if (aHigh !== bHigh) return aHigh ? -1 : 1;
      return b.recommendations.length - a.recommendations.length;
    });

  const ageBuckets = {};
  for (const label of AGE_BUCKETS.map(b => b.label).concat(['Unknown'])) ageBuckets[label] = 0;
  for (const a of advisories) ageBuckets[ageBucketFor(a.ageYears)]++;

  const summary = {
    totalDevices: hostnames.length,
    ramUpgradeCandidates: advisories.filter(a => a.recommendations.some(r => r.type === 'ram_upgrade')).length,
    refreshCandidates: advisories.filter(a => a.recommendations.some(r => r.type === 'hardware_refresh')).length,
    diskReplacementCandidates: advisories.filter(a => a.recommendations.some(r => r.type === 'disk_replacement')).length,
    ageBuckets,
  };

  return { summary, devices: withRecommendations };
}

module.exports = { computeCapacityAdvisor };
