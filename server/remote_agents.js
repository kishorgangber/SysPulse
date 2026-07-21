// ============================================================
// AeroFleet - Per-agent tokens for multi-site / remote-worker machines (Feature A5)
//
// Every agent on the current LAN fleet shares one bearer token (API_TOKEN in
// server.js) - acceptable on a trusted network the server also lives on, but
// wrong for machines reporting in from branch offices or home over the public
// internet: one leaked token would be a fleet-wide credential with no way to
// revoke a single compromised machine.
//
// This module provisions per-device tokens instead. They are an ADDITIONAL
// accepted credential, not a replacement - the existing shared token keeps
// working for the already-deployed LAN fleet (same "don't break what's live"
// approach server.js already takes with its legacy HTTP listener). A remote
// or site machine gets its own token, bound to its hostname, so revoking one
// doesn't touch anyone else.
// ============================================================

const crypto = require('crypto');
const telemetryDb = require('./db');

function generateToken() {
  return crypto.randomBytes(32).toString('base64url'); // 256 bits of entropy
}
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Returns the new record WITH the raw token attached - the only place that ever
// happens. Callers must show it to the admin immediately and never log/store it;
// the database only ever holds token_hash from here on.
function provisionAgent({ hostname, site, label }) {
  const token = generateToken();
  const record = telemetryDb.createAgentToken({
    hostname: hostname.toUpperCase(),
    site: site || null,
    label: label || null,
    token_hash: hashToken(token)
  });
  return { ...record, token };
}

// Throttles the last-used write so a remote agent reporting every 5s doesn't turn
// into a SQLite UPDATE every 5s - once every 5 minutes is plenty for "is this token
// actually still in use" visibility.
const TOUCH_THROTTLE_MS = 5 * 60 * 1000;
const lastTouchAttempt = new Map(); // token id -> local timestamp of last DB touch

function touchLastUsed(id) {
  const now = Date.now();
  const last = lastTouchAttempt.get(id);
  if (last && now - last < TOUCH_THROTTLE_MS) return;
  lastTouchAttempt.set(id, now);
  telemetryDb.touchAgentTokenLastUsed(id, now);
}

// hostname (if provided) must match the token's bound hostname - defense in depth so
// a per-device token can't be replayed to impersonate a different machine.
function verifyAgentToken(rawToken, hostname) {
  if (!rawToken) return null;
  const record = telemetryDb.findActiveAgentTokenByHash(hashToken(rawToken));
  if (!record) return null;
  if (hostname && record.hostname !== hostname.toUpperCase()) return null;
  touchLastUsed(record.id);
  return record;
}

module.exports = { provisionAgent, verifyAgentToken };
