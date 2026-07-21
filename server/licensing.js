// ============================================================
// AeroFleet - License activation & trial mode (Features C2/C5, $10,000 plan)
//
// One-org-per-install licensing (confirmed with the product owner - NOT a
// multi-tenant SaaS model where one server hosts several isolated customer
// orgs). A license key is a signed, tamper-evident payload:
//   base64url(JSON {licensee, maxDevices, issuedAt, expiresAt}) + "." + HMAC-SHA256 signature
// Verification recomputes the signature server-side and compares it with a
// timing-safe check - a customer can't hand-edit maxDevices/expiresAt in a
// text editor and have it accepted, the way a plain "license === X" check or
// an unsigned JSON file could be.
//
// issueLicenseKey() exists so this same codebase can generate demo/test keys.
// In a real shipped product, ONLY verifyLicenseKey/activateLicenseKey would
// ship to a customer's server - issuance is a vendor-side operation and
// would live in a separate internal tool, never on a machine a customer
// controls (otherwise a customer could mint their own valid keys).
// ============================================================

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Demo mode never enforces licensing (see server.js's requireActiveLicense
// bypass), but still keeps its own state/secret files isolated from the
// real deployment's - purely so a demo instance can never read or write the
// real production license state.
const DEMO_MODE = process.env.AEROFLEET_DEMO_MODE === 'true';
const SECRET_PATH = path.join(__dirname, DEMO_MODE ? 'license_secret_demo.txt' : 'license_secret.txt');
const STATE_PATH = path.join(__dirname, DEMO_MODE ? 'license_state_demo.json' : 'license_state.json');
const TRIAL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function getOrCreateSecret() {
  if (fs.existsSync(SECRET_PATH)) return fs.readFileSync(SECRET_PATH, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(SECRET_PATH, secret, 'utf8');
  return secret;
}
const SECRET = getOrCreateSecret();

function loadState() {
  if (fs.existsSync(STATE_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    } catch {
      // Fall through to a fresh trial state rather than crash the server
      // over a corrupted state file.
    }
  }
  const state = { trialStartedAt: Date.now(), licenseKey: null };
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
  return state;
}
function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function sign(payloadB64) {
  return crypto.createHmac('sha256', SECRET).update(payloadB64).digest('base64url');
}

function issueLicenseKey({ licensee, maxDevices, validDays = 365 }) {
  const now = Date.now();
  const payload = {
    licensee,
    maxDevices,
    issuedAt: now,
    expiresAt: now + validDays * DAY_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${payloadB64}.${sign(payloadB64)}`;
}

function verifyLicenseKey(key) {
  if (!key || typeof key !== 'string' || !key.includes('.')) {
    return { valid: false, error: 'Malformed license key.' };
  }
  const dotIndex = key.indexOf('.');
  const payloadB64 = key.slice(0, dotIndex);
  const signature = key.slice(dotIndex + 1);
  const expectedSig = sign(payloadB64);

  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { valid: false, error: 'Invalid license signature.' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, error: 'Malformed license payload.' };
  }
  if (!payload.licensee || !Number.isFinite(payload.maxDevices) || !Number.isFinite(payload.expiresAt)) {
    return { valid: false, error: 'License payload missing required fields.' };
  }
  return { valid: true, payload };
}

function activateLicenseKey(key) {
  const result = verifyLicenseKey(key);
  if (!result.valid) return { success: false, error: result.error };
  if (Date.now() > result.payload.expiresAt) {
    return { success: false, error: `This license key expired on ${new Date(result.payload.expiresAt).toISOString().slice(0, 10)}.` };
  }
  const state = loadState();
  state.licenseKey = key;
  saveState(state);
  return { success: true, payload: result.payload };
}

// Central status check: 'trial' | 'trial_expired' | 'licensed' | 'expired' | 'invalid'.
// deviceCount lets the caller flag seat overage without hard-blocking on it -
// a fleet that's outgrown its license shouldn't suddenly lose visibility into
// devices, just get a clear renewal prompt.
function getLicenseStatus(deviceCount = 0) {
  const state = loadState();
  const now = Date.now();

  if (state.licenseKey) {
    const result = verifyLicenseKey(state.licenseKey);
    if (!result.valid) {
      return { status: 'invalid', error: result.error };
    }
    if (now > result.payload.expiresAt) {
      return { status: 'expired', licensee: result.payload.licensee, expiresAt: result.payload.expiresAt };
    }
    return {
      status: 'licensed',
      licensee: result.payload.licensee,
      maxDevices: result.payload.maxDevices,
      expiresAt: result.payload.expiresAt,
      deviceCount,
      overSeatLimit: deviceCount > result.payload.maxDevices,
    };
  }

  const trialEnd = state.trialStartedAt + TRIAL_DAYS * DAY_MS;
  if (now > trialEnd) {
    return { status: 'trial_expired', trialStartedAt: state.trialStartedAt };
  }
  return {
    status: 'trial',
    daysRemaining: Math.ceil((trialEnd - now) / DAY_MS),
    trialStartedAt: state.trialStartedAt,
  };
}

module.exports = { issueLicenseKey, verifyLicenseKey, activateLicenseKey, getLicenseStatus, TRIAL_DAYS };
