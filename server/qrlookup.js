// ============================================================
// AeroFleet - QR / asset-tag lookup (Feature B7)
//
// The "new" piece here is genuinely small: a QR code that encodes a URL to a
// dedicated mobile-first lookup page, and one consolidated endpoint that
// assembles a device's full record in a single request instead of the desktop
// dashboard's several separate calls (telemetry, manual fields, failure score,
// SLA, predictions, maintenance log) - all of which already exist. Scanning the
// tag is just a fast path into data this system already has.
//
// The lookup page requires the same login session as the rest of the dashboard
// (see requireSession in server.js) - a QR code is physically stuck to a machine
// anyone could photograph, so it must not be a bypass around authentication.
// ============================================================

const QRCode = require('qrcode');
const telemetryDb = require('./db');
const failureScore = require('./failure_score');
const sla = require('./sla');

// identifier can be a hostname OR a manually-assigned asset tag (for orgs with
// existing physical asset stickers whose numbering predates AeroFleet).
function resolveIdentifierToHostname(identifier, devices) {
  const asHostname = (identifier || '').toUpperCase();
  if (devices[asHostname]) return asHostname;
  return telemetryDb.findHostnameByAssetTag(identifier);
}

function computeLookupBundle(hostname, device) {
  const manual = telemetryDb.getManualFields(hostname);
  const inventory = telemetryDb.getInventory(hostname);
  const predictions = telemetryDb.getPredictions(hostname);
  const maintenanceLog = telemetryDb.getMaintenanceLog(hostname).slice(0, 10);

  return {
    hostname,
    device,
    manualFields: manual,
    inventory,
    predictions,
    failureScore: failureScore.computeFailureScore(hostname, device, inventory),
    sla: sla.computeSlaForDevice(hostname),
    maintenanceLog
  };
}

function buildLookupUrl(req, identifier) {
  return `${req.protocol}://${req.get('host')}/lookup.html?id=${encodeURIComponent(identifier)}`;
}

async function generateQrDataUrl(url) {
  return QRCode.toDataURL(url, { margin: 1, width: 300 });
}

module.exports = { resolveIdentifierToHostname, computeLookupBundle, buildLookupUrl, generateQrDataUrl };
