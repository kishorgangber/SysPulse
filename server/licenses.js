// ============================================================
// AeroFleet - License & renewal cost management (Feature A4)
//
// Seats owned, cost, and renewal date are business facts no agent can ever
// discover on its own - they're entered here, same reasoning as B5's manual
// warranty fields. "Seats used" is the one number that IS derivable: it comes
// from cross-referencing each license's match_pattern against the installed-
// software inventory Feature A7 already collects from every device, so this
// is mostly synthesis on top of existing telemetry, not new plumbing.
//
// The whole point (per the upgrade plan) is finding money: unused paid seats
// (seatsOwned > seatsUsed) is wasted spend a CFO can act on, and an upcoming
// renewal date is worth a heads-up through the same alert channel (A4) other
// features already use.
// ============================================================

const telemetryDb = require('./db');
const alerts = require('./alerts');

const RENEWAL_WARNING_DAYS = 30;

function matchesLicense(softwareName, matchPattern) {
  return softwareName.toLowerCase().includes(matchPattern.toLowerCase());
}

// One pass over the fleet (not one pass per license) - for a 500+ machine fleet with
// a dozen licenses tracked, this is the difference between 500 inventory reads and
// 6000.
function getLicenseSummary(devices) {
  const licenses = telemetryDb.getLicenses();
  const usedHostsByLicenseId = new Map(licenses.map(l => [l.id, []]));

  for (const hostname of Object.keys(devices)) {
    const inv = telemetryDb.getInventory(hostname);
    if (!inv || !Array.isArray(inv.software)) continue;
    for (const license of licenses) {
      const matched = inv.software.some(sw => sw.name && matchesLicense(sw.name, license.match_pattern));
      if (matched) usedHostsByLicenseId.get(license.id).push(hostname);
    }
  }

  const now = Date.now();
  const summary = licenses.map(license => {
    const usedHosts = usedHostsByLicenseId.get(license.id);
    const seatsUsed = usedHosts.length;
    const seatsOwned = license.seats_owned;
    const unusedSeats = Math.max(0, seatsOwned - seatsUsed);
    const overDeployedSeats = Math.max(0, seatsUsed - seatsOwned);
    const wastedAnnualCost = license.cost_per_seat_annual != null ? Math.round(unusedSeats * license.cost_per_seat_annual * 100) / 100 : null;

    let daysUntilRenewal = null;
    if (license.renewal_date) {
      daysUntilRenewal = Math.ceil((new Date(license.renewal_date + 'T00:00:00Z').getTime() - now) / (24 * 60 * 60 * 1000));
    }

    return {
      id: license.id,
      name: license.name,
      vendor: license.vendor,
      matchPattern: license.match_pattern,
      seatsOwned, seatsUsed, unusedSeats, overDeployedSeats,
      costPerSeatAnnual: license.cost_per_seat_annual,
      wastedAnnualCost,
      renewalDate: license.renewal_date,
      daysUntilRenewal,
      renewalSoon: daysUntilRenewal !== null && daysUntilRenewal >= 0 && daysUntilRenewal <= RENEWAL_WARNING_DAYS,
      renewalExpired: daysUntilRenewal !== null && daysUntilRenewal < 0,
      notes: license.notes,
      usedByHosts: usedHosts
    };
  });

  const fleetSummary = {
    totalLicenses: summary.length,
    totalAnnualWaste: Math.round(summary.reduce((sum, l) => sum + (l.wastedAnnualCost || 0), 0) * 100) / 100,
    overDeployedCount: summary.filter(l => l.overDeployedSeats > 0).length,
    renewalsSoonCount: summary.filter(l => l.renewalSoon).length,
    renewalsExpiredCount: summary.filter(l => l.renewalExpired).length
  };

  return { licenses: summary, fleetSummary };
}

// Software titles seen on the fleet that don't match any tracked license yet - lets
// an admin see "what's actually installed out there" (sorted by how many machines
// have it) instead of having to already know every product name to start tracking it.
// Capped since a large fleet can easily have 500+ distinct titles once you count every
// browser extension helper and vendor utility - only the common ones matter here.
function getUnlicensedSoftwareUsage(devices) {
  const licenses = telemetryDb.getLicenses();
  const counts = new Map();

  for (const hostname of Object.keys(devices)) {
    const inv = telemetryDb.getInventory(hostname);
    if (!inv || !Array.isArray(inv.software)) continue;
    const seenOnThisDevice = new Set();
    for (const sw of inv.software) {
      if (!sw.name || seenOnThisDevice.has(sw.name)) continue;
      seenOnThisDevice.add(sw.name);
      if (licenses.some(l => matchesLicense(sw.name, l.match_pattern))) continue;
      counts.set(sw.name, (counts.get(sw.name) || 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .map(([name, deviceCount]) => ({ name, deviceCount }))
    .sort((a, b) => b.deviceCount - a.deviceCount)
    .slice(0, 50);
}

// Daily check (not hourly-repeating) for renewals within the warning window or
// already past due, dispatched through the existing alerts.js channel the same way
// predictions.js sends a synthetic "device" for a fleet-wide (not per-machine) finding.
let lastCheckedDate = null;
function checkRenewals(devices) {
  const today = new Date().toISOString().slice(0, 10);
  if (lastCheckedDate === today) return;
  lastCheckedDate = today;

  const { licenses } = getLicenseSummary(devices);
  const toAlert = licenses.filter(l => l.renewalSoon || l.renewalExpired);
  for (const l of toAlert) {
    const syntheticDevice = {
      hostname: `License: ${l.name}`,
      ip_address: 'N/A',
      status: 'license-renewal',
      alert_msg: l.renewalExpired
        ? `License '${l.name}' renewal date (${l.renewalDate}) has passed.`
        : `License '${l.name}' renews in ${l.daysUntilRenewal} day(s) (${l.renewalDate}).`
    };
    telemetryDb.logAlertHistory(syntheticDevice.hostname, 'license-renewal', syntheticDevice.alert_msg);
    alerts.notifyStatusChange(syntheticDevice, 'license-renewal').catch(() => {});
  }
  return { checked: licenses.length, alerted: toAlert.length };
}

module.exports = { getLicenseSummary, getUnlicensedSoftwareUsage, checkRenewals };
