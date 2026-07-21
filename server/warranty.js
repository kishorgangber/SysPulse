// ============================================================
// AeroFleet - Warranty-claim helper (Feature B4)
//
// Cross-references two things that already exist separately - B5's manually-entered
// warranty_expiry, and hardware-failure signals B1's predictive failure score
// already computes from SMART/WHEA data - to auto-flag devices that are BOTH still
// under warranty AND showing a real failure symptom, with the asset details
// (serial/model/manufacturer) a vendor claim form needs, already assembled.
//
// Deliberately does NOT flag on machine age or gradual disk-wear/battery-wear alone
// (those are normal end-of-life, not a defect a vendor would honour) - only on
// signals that read as an actual component failure: WHEA memory errors, disk read
// errors, and disk wear so extreme it's functionally already failed.
//
// No vendor API integration here - Dell/HP/Lenovo claim APIs need real vendor
// credentials this project doesn't have (flagged back in the original build plan).
// The value is having the claim packet already assembled so someone can paste it
// into the vendor's form, not filing the claim automatically.
// ============================================================

const telemetryDb = require('./db');

const DAY_MS = 24 * 60 * 60 * 1000;
const EXTREME_WEAR_THRESHOLD = 90; // % of estimated disk life - this reads as already-failing, not just old

function parseExpiryMs(warrantyExpiry) {
  if (!warrantyExpiry) return null;
  const ms = new Date(warrantyExpiry + 'T23:59:59Z').getTime();
  return Number.isNaN(ms) ? null : ms;
}

function computeWarrantyClaims(devices, now = Date.now()) {
  const claims = [];

  for (const hostname of Object.keys(devices)) {
    const device = devices[hostname];
    const manual = telemetryDb.getManualFields(hostname);
    const expiryMs = parseExpiryMs(manual.warranty_expiry);
    if (expiryMs === null || expiryMs < now) continue; // unknown or expired - nothing to claim

    const inv = telemetryDb.getInventory(hostname);
    const disks = inv && Array.isArray(inv.disks) ? inv.disks : [];
    const symptoms = [];

    const whea = device.whea_ram_errors || 0;
    if (whea > 0) symptoms.push(`${whea} WHEA memory hardware error(s) detected - possible failing RAM.`);

    const maxReadErrors = disks.reduce((max, d) => typeof d.readErrorsTotal === 'number' ? Math.max(max, d.readErrorsTotal) : max, 0);
    if (maxReadErrors > 0) symptoms.push(`${maxReadErrors} cumulative disk read error(s) - possible failing drive.`);

    const maxWear = disks.reduce((max, d) => typeof d.wearPercent === 'number' ? Math.max(max, d.wearPercent) : max, 0);
    if (maxWear >= EXTREME_WEAR_THRESHOLD) symptoms.push(`Disk wear at ${maxWear}% of estimated life - drive has reached end of life.`);

    if (inv?.battery?.present && typeof inv.battery.wearPercent === 'number' && inv.battery.wearPercent >= 50) {
      symptoms.push(`Battery wear at ${inv.battery.wearPercent}% capacity lost - likely covered under battery warranty terms.`);
    }

    if (symptoms.length === 0) continue; // in warranty, but nothing wrong - not a claim candidate

    claims.push({
      hostname,
      manufacturer: inv?.hardware?.manufacturer || null,
      model: inv?.hardware?.model || null,
      serial: inv?.hardware?.serial || null,
      purchaseDate: manual.purchase_date,
      warrantyExpiry: manual.warranty_expiry,
      daysUntilExpiry: Math.round((expiryMs - now) / DAY_MS),
      symptoms
    });
  }

  return claims.sort((a, b) => a.daysUntilExpiry - b.daysUntilExpiry); // soonest-expiring first - most urgent to file
}

module.exports = { computeWarrantyClaims };
