// ============================================================
// AeroFleet - External REST API keys (Feature D8, $10,000 plan)
//
// A separate credential from both user sessions (browser dashboard, cookie-
// based) and agent bearer tokens (telemetry ingestion, remote_agents.js) -
// this one is for EXTERNAL tools/scripts reading fleet data via the
// versioned, read-only /api/v1/* surface. Same hash-at-rest, show-the-raw-
// value-once pattern as remote_agents.js's per-agent tokens - the database
// only ever stores a SHA-256 hash, never the raw key.
// ============================================================

const crypto = require('crypto');
const telemetryDb = require('./db');

function generateKey() {
  return 'afk_' + crypto.randomBytes(32).toString('base64url'); // "afk_" prefix - recognizable as an AeroFleet key in logs/configs
}
function hashKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

// Returns the new record WITH the raw key attached - the only place that ever
// happens. Callers must show it to the admin immediately and never log/store
// it; the database only ever holds key_hash from here on.
function provisionApiKey({ name, createdBy }) {
  const key = generateKey();
  const record = telemetryDb.createApiKey({ name, key_hash: hashKey(key), created_by: createdBy });
  return { ...record, key };
}

// Throttles the last-used write, same reasoning as remote_agents.js's touch
// throttle - an integration polling every few seconds shouldn't turn into a
// SQLite UPDATE every few seconds.
const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
const lastTouchAttempt = new Map();
function touchLastUsed(id) {
  const now = Date.now();
  const last = lastTouchAttempt.get(id);
  if (last && now - last < TOUCH_THROTTLE_MS) return;
  lastTouchAttempt.set(id, now);
  telemetryDb.touchApiKeyLastUsed(id, now);
}

function verifyApiKey(rawKey) {
  if (!rawKey) return null;
  const record = telemetryDb.findActiveApiKeyByHash(hashKey(rawKey));
  if (!record) return null;
  touchLastUsed(record.id);
  return record;
}

module.exports = { provisionApiKey, verifyApiKey };
