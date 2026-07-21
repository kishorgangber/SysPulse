// ============================================================
// AeroFleet - Security anomaly alerts (Feature D7, $10,000 plan)
//
// Detects a SECURITY REGRESSION between two consecutive extended-inventory
// reports from the same device - distinct from the Compliance & Audit
// Evidence Pack (Feature A3, a point-in-time snapshot/attestation report)
// and baseline.js (policy drift against an admin-defined required/
// disallowed software list). This specifically watches for a device's
// security posture getting WORSE: BitLocker turned off, antivirus
// disappeared, a firewall profile turned off, or a new local administrator
// account appeared.
//
// Only fires on the TRANSITION (was fine, now isn't) - the same "alert on
// the edge, not the level" rule A7/A10 already use for incidents/status, so
// a device that's been non-compliant for weeks doesn't re-alert every time
// the agent's 4-hourly extended report comes in.
// ============================================================

function bitlockerOn(inv) {
  return Array.isArray(inv?.security?.bitlocker) && inv.security.bitlocker.length > 0 &&
    inv.security.bitlocker.every(v => (v.protectionStatus || '').toLowerCase().includes('on'));
}
function antivirusPresent(inv) {
  return Array.isArray(inv?.security?.antivirusProducts) && inv.security.antivirusProducts.length > 0;
}
function firewallFullyOn(inv) {
  const fw = inv?.security?.firewall || {};
  return Object.keys(fw).length > 0 && Object.values(fw).every(Boolean);
}
function localAdminSet(inv) {
  return new Set(Array.isArray(inv?.security?.localAdmins) ? inv.security.localAdmins : []);
}

// previousInv/newInv: the raw extended-inventory payload shape (see
// client/agent.ps1's $inventory.security). Returns [] if there's nothing to
// compare against yet (first-ever report) or nothing regressed.
function detectAnomalies(previousInv, newInv) {
  if (!previousInv) return [];
  const anomalies = [];

  if (bitlockerOn(previousInv) && !bitlockerOn(newInv)) {
    anomalies.push({ code: 'bitlocker_disabled', detail: 'Disk encryption (BitLocker) was on, is now off.' });
  }
  if (antivirusPresent(previousInv) && !antivirusPresent(newInv)) {
    anomalies.push({ code: 'antivirus_removed', detail: 'Antivirus was present, is now missing.' });
  }
  if (firewallFullyOn(previousInv) && !firewallFullyOn(newInv)) {
    anomalies.push({ code: 'firewall_disabled', detail: 'Firewall was fully on for all profiles - at least one is now off.' });
  }

  // Only compare against a non-empty previous list - an EMPTY previous list
  // usually means the agent hadn't collected local-admin data yet, not that
  // the device genuinely had zero admins; treating that as a baseline would
  // flag every pre-existing admin as "newly added" on the first real report.
  const prevAdmins = localAdminSet(previousInv);
  const newAdmins = localAdminSet(newInv);
  const addedAdmins = [...newAdmins].filter(a => !prevAdmins.has(a));
  if (prevAdmins.size > 0 && addedAdmins.length > 0) {
    anomalies.push({ code: 'local_admin_added', detail: `New local administrator account(s) detected: ${addedAdmins.join(', ')}.` });
  }

  return anomalies;
}

module.exports = { detectAnomalies };
