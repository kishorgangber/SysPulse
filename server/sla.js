// ============================================================
// AeroFleet - SLA / uptime & reliability scoring (Feature A7)
//
// Turns the incident history db.js now tracks (see device_incidents) into three
// business-facing numbers per device over a rolling window:
//   - uptime %      : time NOT in a critical/offline incident, as a percentage
//   - MTTR          : mean time to recovery across CLOSED incidents in the window
//   - reliability   : one 0-100 score combining uptime% with incident frequency
//                     and MTTR, so a machine that's "up" 99% of the time but flaps
//                     badly still scores worse than one that's simply, quietly stable
// The formula is intentionally simple and shown in full below (not tuned/hidden) -
// this is meant to be a defensible business number, not a black box.
//
// Bootstrapping note: incidents only exist from the moment this feature shipped
// (there's no way to retroactively know when a machine was down before we started
// tracking it), so every device reads 100%/no incidents until real ones accumulate.
// ============================================================

const telemetryDb = require('./db');

const PERIOD_DAYS = 30;
const PERIOD_MS = PERIOD_DAYS * 24 * 60 * 60 * 1000;

function computeSlaForDevice(hostname, now = Date.now()) {
  const periodStart = now - PERIOD_MS;
  const incidents = telemetryDb.getIncidents({ hostname, sinceMs: periodStart });

  let downtimeMs = 0;
  const closedDurationsMs = [];
  let hasOpenIncident = false;

  for (const inc of incidents) {
    const start = Math.max(inc.started_at, periodStart);
    const end = inc.ended_at ? Math.min(inc.ended_at, now) : now;
    downtimeMs += Math.max(0, end - start);
    if (inc.ended_at) closedDurationsMs.push(inc.duration_ms);
    else hasOpenIncident = true;
  }

  const uptimePercent = Math.max(0, Math.min(100, ((PERIOD_MS - downtimeMs) / PERIOD_MS) * 100));
  const mttrMs = closedDurationsMs.length
    ? closedDurationsMs.reduce((a, b) => a + b, 0) / closedDurationsMs.length
    : null;

  // Score = uptime%, minus a penalty for how often it broke and how long each
  // break took to fix - both capped so a single bad incident can't swing the score
  // to zero on its own the way raw downtime% alone would understate "unreliable."
  const incidentPenalty = Math.min(20, incidents.length * 2);
  const mttrHours = mttrMs ? mttrMs / (60 * 60 * 1000) : 0;
  const mttrPenalty = Math.min(10, mttrHours);
  const reliabilityScore = Math.max(0, Math.min(100, Math.round(uptimePercent - incidentPenalty - mttrPenalty)));

  return {
    hostname,
    periodDays: PERIOD_DAYS,
    uptimePercent: Math.round(uptimePercent * 100) / 100,
    incidentCount: incidents.length,
    mttrMinutes: mttrMs !== null ? Math.round(mttrMs / 60000) : null,
    reliabilityScore,
    hasOpenIncident
  };
}

function computeFleetSla(devices, now = Date.now()) {
  return Object.keys(devices)
    .map(hostname => computeSlaForDevice(hostname, now))
    .sort((a, b) => a.reliabilityScore - b.reliabilityScore); // worst first - that's what needs attention
}

module.exports = { computeSlaForDevice, computeFleetSla, PERIOD_DAYS };
