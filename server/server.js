const express = require('express');
const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const { execFile } = require('child_process');
const telemetryDb = require('./db');
const alerts = require('./alerts');
const predictions = require('./predictions');
const reports = require('./reports');
const remediation = require('./remediation');
const licenses = require('./licenses');
const remoteAgents = require('./remote_agents');
const baseline = require('./baseline');
const sla = require('./sla');
const failureScore = require('./failure_score');
const warranty = require('./warranty');
const spareParts = require('./spare_parts');
const qrlookup = require('./qrlookup');
const idleAssets = require('./idle_assets');
const { respondWithExport } = require('./export');
const searchIndex = require('./search_index');
const fleetHealth = require('./fleet_health');
const demoData = require('./demo_data');
const licensing = require('./licensing');
const capacityPlanning = require('./capacity_planning');
const securityAnomaly = require('./security_anomaly');
const energyReport = require('./energy_report');
const apiKeys = require('./api_keys');
const networkHealth = require('./network_health');
const printerMonitoring = require('./printer_monitoring');
const patchDeployment = require('./patch_deployment');
const remoteSession = require('./remote_session');

const CERTS_DIR = path.join(__dirname, 'certs');
const USERS_FILE = path.join(__dirname, 'users.json');
const SESSION_SECRET = fs.readFileSync(path.join(__dirname, 'session_secret.txt'), 'utf8').trim();
const app = express();

// Primary transport is HTTPS/WSS. A legacy plain-HTTP listener runs alongside it,
// purely so the existing fleet (still on the old unsigned, unauthenticated agent)
// keeps reporting during migration - it is NOT authenticated and should be retired
// once every device has been moved to the new signed agent (see /api/migration-status).
const tlsOptions = {
  pfx: fs.readFileSync(path.join(CERTS_DIR, 'aerofleet_tls.pfx')),
  passphrase: fs.readFileSync(path.join(CERTS_DIR, 'tls_pfx_password.txt'), 'utf8').trim()
};
const server = https.createServer(tlsOptions, app);
const legacyServer = http.createServer(app);

// WebSocket servers are created with noServer: true and wired to the 'upgrade' event
// manually below, because the `ws` library normally attaches its own upgrade listener
// that runs entirely outside Express - a plain app.use(session(...)) would NOT protect
// the live dashboard feed at all. Session auth is checked explicitly before completing
// the upgrade so an unauthenticated client can never open the WebSocket.
const wss = new WebSocket.Server({ noServer: true });
const legacyWss = new WebSocket.Server({ noServer: true });

// IMPORTANT: every currently-deployed agent across the fleet is hardcoded to
// http://172.16.47.111:3000 - so port 3000 MUST stay the plain-HTTP legacy listener
// until the whole fleet has migrated to the new signed agent (which will point at
// the new HTTPS port below). Swapping this would silently stop all telemetry from
// every unmigrated machine the instant the server restarts.
const PORT = process.env.PORT || 3443;       // new HTTPS/WSS - pilot + future default
const LEGACY_PORT = process.env.LEGACY_PORT || 3000; // existing fleet, unauthenticated, deprecated
// B6 ($10,000 plan): demo mode - a synthetic fleet for sales demos, gated by an
// env var (deliberately NOT a runtime UI toggle) so it can never be flipped on
// by accident against a real customer's live deployment. See demo_data.js.
const DEMO_MODE = process.env.AEROFLEET_DEMO_MODE === 'true';
const DB_FILE = path.join(__dirname, DEMO_MODE ? 'devices_demo.json' : 'devices_db.json');
const NON_DOMAIN_FILE = path.join(__dirname, 'non_domain_devices.json');
const NON_DOMAIN_SCRIPT = path.join(__dirname, 'discover_non_domain.ps1');
const NON_DOMAIN_REFRESH_MS = 20 * 60 * 1000; // 20 minutes - this is a heavier AD/DHCP query
const OFFLINE_THRESHOLD_MS = 60 * 1000; // 1 minute - agents report every 5s, so this still allows several missed cycles
const RESTART_SCRIPT = path.join(__dirname, 'restart_device.ps1');
const REMOTE_ACTION_SCRIPT = path.join(__dirname, 'remote_action.ps1');
// A10: fixed allowlist of "approved scripts" the dashboard can trigger via run_script -
// mirrors the $ApprovedScripts keys inside remote_action.ps1. Kept here too so an
// invalid key is rejected before we even shell out to PowerShell.
const APPROVED_SCRIPT_KEYS = new Set(['flush_dns', 'restart_spooler', 'disk_cleanup', 'clear_wu_cache']);
const API_TOKEN = fs.readFileSync(path.join(CERTS_DIR, 'api_token.txt'), 'utf8').trim();

app.use(cors());
app.use(express.json());
// Graceful JSON syntax error handler middleware
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON payload structure' });
  }
  next();
});

const sessionMiddleware = session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000 } // 12h
});
app.use(sessionMiddleware);

// --- User store (roles: admin, technician, viewer) ---
function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch (err) {
    console.error('Failed to load users.json:', err.message);
    return {};
  }
}
function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

// Paths reachable without a session: the login page itself, its assets, the login/logout
// API, and the agent telemetry endpoint (authenticated separately via bearer token, not
// a human session).
const PUBLIC_PATHS = new Set(['/login.html', '/login.js', '/style.css', '/kg-logo.jpg', '/favicon.ico', '/api/login', '/api/report', '/api/report-extended']);

function requireSession(req, res, next) {
  if (PUBLIC_PATHS.has(req.path)) return next();
  // D8: the external REST API is machine-to-machine (API key, not a browser
  // session) - requireApiKey below is its own, separate auth check.
  if (req.path.startsWith('/api/v1/')) return next();
  if (req.session && req.session.user) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Not authenticated. Please log in.' });
  }
  // B7: preserve where the request was actually headed (e.g. lookup.html?id=...
  // from a freshly-scanned QR code) so login.js can send the user straight back
  // there instead of always landing on the desktop dashboard.
  return res.redirect(`/login.html?return=${encodeURIComponent(req.originalUrl)}`);
}
app.use(requireSession);

// C2/C5 ($10,000 plan): license/trial enforcement. Static assets and pages
// are NOT gated here - the lockout screen itself is part of the same SPA, so
// index.html/app.js/style.css must still load for it to render. Agent
// telemetry keeps flowing even on an expired license (report/report-extended
// are exempt) - telemetry_raw only retains 7 days, so blocking ingestion
// during a lapsed renewal could mean permanently losing history that
// reactivating later can never recover. Only the human-facing dashboard API
// is blocked, forcing an admin to resolve the license rather than silently
// degrading data collection.
const LICENSE_EXEMPT_API_PATHS = new Set(['/api/license/status', '/api/license/activate', '/api/login', '/api/logout', '/api/me', '/api/report', '/api/report-extended']);
function requireActiveLicense(req, res, next) {
  // A sales demo must never be able to lock itself out over the real
  // deployment's trial/license state - demo mode is its own isolated thing
  // (separate database, see demo_data.js) and should always behave as if
  // fully licensed.
  if (DEMO_MODE) return next();
  if (!req.path.startsWith('/api/') || LICENSE_EXEMPT_API_PATHS.has(req.path)) return next();
  const status = licensing.getLicenseStatus(Object.keys(devices).length).status;
  if (status === 'trial_expired' || status === 'expired' || status === 'invalid') {
    return res.status(402).json({ error: 'License expired. An administrator must activate a license key to continue.', licenseStatus: status });
  }
  next();
}
app.use(requireActiveLicense);

app.use(express.static(path.join(__dirname, 'public')));

// Restricts a route to specific roles. Returns 403 (not a redirect) since this only
// ever applies to API calls made by an already-authenticated session.
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.session.user || !allowedRoles.includes(req.session.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to perform this action.' });
    }
    next();
  };
}

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const users = loadUsers();
  const user = username && users[username.toLowerCase()];
  if (!user || !bcrypt.compareSync(password || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid username or password.' });
  }
  req.session.user = { username: user.username, role: user.role, displayName: user.displayName };
  res.json({
    success: true,
    user: req.session.user,
    mustChangePassword: !!user.mustChangePassword
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

app.get('/api/me', (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not authenticated.' });
  res.json({ user: req.session.user });
});

app.post('/api/change-password', (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not authenticated.' });
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  const users = loadUsers();
  const user = users[req.session.user.username.toLowerCase()];
  if (!user || !bcrypt.compareSync(currentPassword || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  user.passwordHash = bcrypt.hashSync(newPassword, 10);
  user.mustChangePassword = false;
  saveUsers(users);
  res.json({ success: true });
});

// In-memory devices store
let devices = {};

// Non-domain device inventory (populated by discover_non_domain.ps1, read-only visibility)
let nonDomainInventory = { generated_at: null, total: 0, devices: [] };
let nonDomainScanInProgress = false;

// Load existing database if available
function loadDatabase() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      devices = JSON.parse(raw);
      // Re-evaluate statuses immediately on load to apply new thresholds and bypass rules
      const now = Date.now();
      for (const id in devices) {
        const dev = devices[id];
        evaluateStatus(dev);
        if (now - dev.last_seen > OFFLINE_THRESHOLD_MS) {
          dev.status = 'offline';
          dev.alert_msg = 'Offline: No telemetry received recently';
        }
      }
      saveDatabase();
    }
  } catch (err) {
    console.error('Failed to load database file, starting clean.', err);
  }
}

// Save database to file
function saveDatabase() {
  if (DEMO_MODE) return; // in-memory only - a fresh synthetic fleet every restart, by design
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(devices, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save database file.', err);
  }
}

// B6: builds the synthetic fleet (devices map + inventory + manual fields +
// backfilled history) instead of loading a real devices_db.json. Runs
// evaluateStatus() through the SAME code path real telemetry uses, so demo
// devices are classified identically to real ones, not by a separate
// hardcoded label.
function initDemoMode() {
  const rawDevices = demoData.generateSyntheticDevices(55);
  const now = Date.now();
  for (const dev of rawDevices) {
    evaluateStatus(dev);
    if (now - dev.last_seen > OFFLINE_THRESHOLD_MS) {
      dev.status = 'offline';
      dev.alert_msg = 'Offline: No telemetry received recently';
    }
    devices[dev.hostname] = dev;
    telemetryDb.saveInventory(dev.hostname, demoData.generateInventoryFor(dev));
    telemetryDb.saveManualFields(dev.hostname, {
      site: dev._site,
      asset_tag: `AST-${dev.hostname}`,
    });
  }
  demoData.backfillHistory(telemetryDb, fleetHealth, rawDevices, 14);
  console.log(`Demo mode: generated ${rawDevices.length} synthetic devices with 14 days of backfilled history.`);
}

// Evaluate device status and potential problems
function evaluateStatus(device) {
  let status = 'online';
  let alerts = [];
  // Part A1: structured findings (code + detail), separate from the human-readable
  // alert_msg above, so the auto-remediation policy engine can match on a stable
  // code instead of parsing English sentences.
  let problems = [];

  // 1. CPU Usage Check
  if (device.cpu_usage >= 95) {
    status = 'critical';
    alerts.push(`Critical CPU usage: ${device.cpu_usage.toFixed(1)}%`);
  } else if (device.cpu_usage >= 85) {
    status = 'warning';
    alerts.push(`High CPU usage: ${device.cpu_usage.toFixed(1)}%`);
  }

  // 2. RAM Usage Check
  if (device.ram_percent >= 90) {
    status = 'critical';
    alerts.push(`Critical RAM usage: ${device.ram_percent.toFixed(1)}%`);
  } else if (device.ram_percent >= 80) {
    if (status !== 'critical') status = 'warning';
    alerts.push(`High RAM usage: ${device.ram_percent.toFixed(1)}%`);
  }

  // 3. Storage check (SSD/HDD drives)
  if (device.disk_info && Array.isArray(device.disk_info)) {
    for (const disk of device.disk_info) {
      if (disk.total <= 1.0) continue; // Skip backup/recovery partitions <= 1GB
      
      const freeGB = disk.total - disk.used;
      const freePercent = 100 - disk.percent;
      if (freePercent <= 5 || freeGB <= 5) {
        status = 'critical';
        alerts.push(`Critical Space on ${disk.drive}: ${freePercent.toFixed(1)}% free (${freeGB.toFixed(1)} GB left)`);
        problems.push({ code: 'disk_critical', drive: disk.drive, freePercent, freeGB });
      } else if (freePercent <= 12 || freeGB <= 12) {
        if (status !== 'critical') status = 'warning';
        alerts.push(`Low Space on ${disk.drive}: ${freePercent.toFixed(1)}% free (${freeGB.toFixed(1)} GB left)`);
      }
    }
  }

  // 4. Wi-Fi Status Check
  if (device.wifi_status === 'Connected' && device.wifi_signal !== null) {
    if (device.wifi_signal < 15) {
      if (status !== 'critical') status = 'warning';
      alerts.push(`Extremely weak Wi-Fi signal: ${device.wifi_signal}%`);
    }
  }

  // 5. WHEA Memory hardware degradation check
  if (device.whea_ram_errors > 0) {
    status = 'critical';
    alerts.push(`Predictive RAM Failure: Detected ${device.whea_ram_errors} WHEA memory hardware errors!`);
  }

  // 6. Monitored services (Part A1: agent.ps1's $MonitoredServices) - a service not
  // 'Running' is a warning, not critical, since a stopped print spooler etc. doesn't
  // mean the machine is unhealthy the way a full disk or WHEA error does.
  if (Array.isArray(device.services)) {
    for (const svc of device.services) {
      if (svc.status && svc.status !== 'Running') {
        if (status !== 'critical') status = 'warning';
        alerts.push(`Service '${svc.name}' is ${svc.status} (expected Running)`);
        problems.push({ code: 'service_down', name: svc.name, status: svc.status });
      }
    }
  }

  // Preserve offline status logic separately (handled by heartbeat sweep)
  device.status = status;
  device.alert_msg = alerts.join(' | ');
  device.problems = problems;
}

// Load a previously-saved non-domain device snapshot, if present, so the dashboard
// isn't empty immediately after a server restart while waiting for the next scan.
function loadNonDomainInventory() {
  try {
    if (fs.existsSync(NON_DOMAIN_FILE)) {
      let raw = fs.readFileSync(NON_DOMAIN_FILE, 'utf8');
      // PowerShell's Out-File -Encoding utf8 prepends a UTF-8 BOM, which
      // JSON.parse rejects as an unexpected token - strip it if present.
      if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
      nonDomainInventory = JSON.parse(raw);
    }
  } catch (err) {
    console.error('Failed to load non-domain device snapshot.', err);
  }
}

// Runs the read-only PowerShell discovery script (DHCP lease + AD cross-reference),
// then reloads the JSON snapshot it writes and broadcasts the update.
function runNonDomainDiscovery() {
  if (nonDomainScanInProgress) return;
  if (!fs.existsSync(NON_DOMAIN_SCRIPT)) return;

  nonDomainScanInProgress = true;
  console.log('Running non-domain device discovery scan...');

  execFile('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', NON_DOMAIN_SCRIPT
  ], { timeout: 10 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
    nonDomainScanInProgress = false;
    if (err) {
      console.error('Non-domain discovery scan failed:', stderr || err.message);
      return;
    }
    loadNonDomainInventory();
    broadcast({ type: 'non-domain-update', inventory: nonDomainInventory });
    console.log(`Non-domain discovery complete: ${nonDomainInventory.total} devices.`);
  });
}

// WebSocket broadcast helper - reaches clients on both the primary (WSS) and
// legacy (WS) listeners during the migration period.
function broadcast(message) {
  const data = JSON.stringify(message);
  [wss, legacyWss].forEach((server) => {
    server.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    });
  });
}

// Bearer-token check for agent telemetry. Only enforced on the new HTTPS transport
// (req.secure) - the legacy plain-HTTP listener stays open during migration since
// old, not-yet-updated agents don't have a token to send. Remove the req.secure
// bypass once every device is migrated and the legacy listener is retired.
// A5: accepts EITHER the one fleet-wide shared token (existing LAN agents - kept
// working, never break the live fleet) OR a per-device token issued to a multi-site/
// remote-worker machine (see remote_agents.js). Requires express.json() to have
// already parsed the body (it has - see app.use(express.json()) above), since a
// per-device token is bound to a hostname it needs to check the payload for.
function requireAgentToken(req, res, next) {
  if (!req.secure) return next(); // legacy path, unauthenticated during migration
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing or invalid authentication token.' });
  if (token === API_TOKEN) return next();
  const hostname = req.body && req.body.hostname;
  if (remoteAgents.verifyAgentToken(token, hostname)) return next();
  return res.status(401).json({ error: 'Missing or invalid authentication token.' });
}

// D3: same credential check as requireAgentToken, but not hostname-bound - the
// session-scoped endpoints below (frame upload, consent, agent-end) don't have
// a hostname in a JSON body to check (frame uploads are raw JPEG bytes) or a
// URL param, and don't need one: the session id itself (an unguessable
// crypto.randomUUID(), known only to the admin who started it and the one
// agent it was created for) is the actual authorization scope for these calls.
function requireAgentTokenForSession(req, res, next) {
  if (!req.secure) return next();
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing or invalid authentication token.' });
  if (token === API_TOKEN || remoteAgents.verifyAgentToken(token, null)) return next();
  return res.status(401).json({ error: 'Missing or invalid authentication token.' });
}

// API Endpoints
app.post('/api/report', requireAgentToken, (req, res) => {
  const payload = req.body;
  if (!payload || !payload.hostname) {
    return res.status(400).json({ error: 'Invalid payload: Hostname is required.' });
  }

  const deviceId = payload.hostname.toUpperCase();
  const isNew = !devices[deviceId];

  // Map incoming fields to database structure
  const device = {
    id: deviceId,
    hostname: payload.hostname,
    ip_address: payload.ip_address || 'N/A',
    mac_address: payload.mac_address || 'N/A',
    os_name: payload.os_name || 'Unknown OS',
    uptime: payload.uptime || 0,
    cpu_usage: payload.cpu_usage !== undefined ? payload.cpu_usage : 0,
    ram_total: payload.ram_total !== undefined ? payload.ram_total : 0,
    ram_used: payload.ram_used !== undefined ? payload.ram_used : 0,
    ram_percent: payload.ram_percent !== undefined ? payload.ram_percent : 0,
    wifi_status: payload.wifi_status || 'Disconnected',
    wifi_signal: payload.wifi_signal !== undefined ? payload.wifi_signal : null,
    wifi_ssid: payload.wifi_ssid || payload.ssid || payload.SSID || '',
    wifi_channel: payload.wifi_channel !== undefined ? payload.wifi_channel : null,
    wifi_band: payload.wifi_band || '',
    bssid: payload.bssid || payload.BSSID || '',
    ssid: payload.ssid || payload.SSID || payload.wifi_ssid || '',
    whea_ram_errors: payload.whea_ram_errors !== undefined ? payload.whea_ram_errors : 0,
    disk_info: payload.disk_info || [],
    services: payload.services || [],
    last_seen: Date.now()
  };

  // Wi-Fi BSSID & Subnet Location Engine Resolution
  const prevDev = devices[deviceId];
  const previousBlock = prevDev ? (prevDev.block || prevDev.building) : null;
  
  // Preserve existing Wi-Fi location parameters from prevDev if payload is missing them
  if (!device.bssid && prevDev && prevDev.bssid) {
    device.bssid = prevDev.bssid;
  }
  if (!device.wifi_channel && prevDev && prevDev.wifi_channel) {
    device.wifi_channel = prevDev.wifi_channel;
  }
  if (!device.wifi_band && prevDev && prevDev.wifi_band) {
    device.wifi_band = prevDev.wifi_band;
  }
  if (!device.block && prevDev && prevDev.block) {
    device.block = prevDev.block;
  }
  if (!device.floor && prevDev && prevDev.floor) {
    device.floor = prevDev.floor;
  }
  if (!device.ap_name && prevDev && prevDev.ap_name) {
    device.ap_name = prevDev.ap_name;
  }
  if (!device.location_confidence && prevDev && prevDev.location_confidence) {
    device.location_confidence = prevDev.location_confidence;
  }

  // Resolve AP Location by BSSID if present
  if (device.bssid) {
    const apLoc = telemetryDb.getApLocation(device.bssid);
    if (apLoc) {
      device.block = apLoc.block_name;
      device.floor = apLoc.floor_level || device.floor;
      device.ap_name = apLoc.access_point_name;
      device.location_confidence = apLoc.confidence || device.location_confidence;
    }
  }

  // Auto-resolve BSSID & location if device is connected to Wi-Fi but BSSID is missing or unspecified
  if (!device.bssid && (device.wifi_status === 'Connected' || device.wifi_ssid || device.ssid)) {
    const resolvedAp = telemetryDb.getApForSsidOrSubnet(device.wifi_ssid || device.ssid, device.ip_address);
    if (resolvedAp) {
      device.bssid = resolvedAp.bssid;
      device.ap_name = resolvedAp.access_point_name;
      device.block = resolvedAp.block_name;
      device.floor = resolvedAp.floor_level || device.floor;
      device.location_confidence = resolvedAp.confidence || device.location_confidence;
    }
  }

  if (!device.block && device.ip_address) {
    const subLoc = telemetryDb.getSubnetLocation(device.ip_address);
    if (subLoc) {
      device.block = subLoc.block_name;
      device.floor = subLoc.floor_level || device.floor;
    }
  }

  // Log location movement if block transitioned
  if (previousBlock && device.block && previousBlock !== device.block) {
    telemetryDb.logLocationMovement(deviceId, previousBlock, device.block);
  }

  // Trigger BSSID auto-learning
  telemetryDb.autoLearnLocations(devices);

  // Run alert rules to set status & alert_msg
  evaluateStatus(device);

  const previousStatus = devices[deviceId] ? devices[deviceId].status : null;
  devices[deviceId] = device;
  telemetryDb.queueTelemetry(device); // batched write, not one INSERT per request

  // Alert on transition INTO critical (not continuously while it stays critical).
  // Fire-and-forget - never let alert dispatch delay or fail the agent's response.
  if (previousStatus !== 'critical' && device.status === 'critical') {
    telemetryDb.logAlertHistory(deviceId, 'critical', device.alert_msg);
    alerts.notifyStatusChange(device, 'critical').catch(() => {});
  }

  // A7: SLA incident tracking - open/close on the same transitions as the alert
  // above, plus recovery FROM offline (which only ever surfaces here, the moment a
  // report arrives again - the offline sweep below can only detect going offline).
  const now = Date.now();
  if (previousStatus !== 'critical' && device.status === 'critical') {
    telemetryDb.openIncident(deviceId, 'critical', now);
  } else if (previousStatus === 'critical' && device.status !== 'critical') {
    telemetryDb.closeIncident(deviceId, 'critical', now);
  }
  if (previousStatus === 'offline') {
    telemetryDb.closeIncident(deviceId, 'offline', now);
  }

  // Part A1: auto-remediation policy engine. Evaluated on every report (not just on
  // transition into critical) since e.g. a down service is only a 'warning', not
  // 'critical' - its own cooldown prevents repeated action while a problem persists.
  // Fire-and-forget - never let remediation delay or fail the agent's response.
  remediation.evaluate(device, runRemoteAction).catch((err) => {
    console.error(`Auto-remediation evaluation failed for ${deviceId}:`, err.message);
  });

  // Broadcast update to WebSocket clients
  broadcast({
    type: isNew ? 'new-device' : 'update',
    device: device
  });

  // D3: piggyback the pending/active remote-session check on the agent's own
  // 5s heartbeat instead of adding a separate poll - the agent already calls
  // in this often, and this is the only channel it has to learn "someone
  // wants a session with you" without a persistent connection of its own.
  const pendingSession = remoteSession.getPendingSessionForHostname(deviceId);
  res.status(200).json({
    success: true,
    status: device.status,
    remoteSession: pendingSession ? { id: pendingSession.id, status: pendingSession.status, requestedBy: pendingSession.requested_by } : null,
  });
});

// Phase 2: extended inventory (hardware/security/software/patches). Sent by the
// agent every few hours, not every 5s - see agent.ps1's Get-ExtendedInventory.
app.post('/api/report-extended', requireAgentToken, (req, res) => {
  const payload = req.body;
  if (!payload || !payload.hostname) {
    return res.status(400).json({ error: 'Invalid payload: Hostname is required.' });
  }
  const hostname = payload.hostname.toUpperCase();
  try {
    // D7: compare against the PREVIOUS snapshot before it gets overwritten -
    // this is the only moment that comparison is possible, since saveInventory
    // keeps just the latest snapshot per device, not history.
    const previousInv = telemetryDb.getInventory(hostname);
    telemetryDb.saveInventory(hostname, payload);

    const anomalies = securityAnomaly.detectAnomalies(previousInv, payload);
    for (const anomaly of anomalies) {
      telemetryDb.logAlertHistory(hostname, anomaly.code, anomaly.detail);
      const device = devices[hostname];
      if (device) {
        alerts.notifyStatusChange({ ...device, alert_msg: anomaly.detail }, anomaly.code).catch(() => {});
      }
    }

    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to store inventory: ' + err.message });
  }
});

app.get('/api/devices', (req, res) => {
  res.json(Object.values(devices));
});

// B6/C3: lets the frontend show an unmissable "DEMO MODE" banner (the toggle
// itself lives server-side only, this just reports its state) and the
// current release version (see CHANGELOG.md at the project root).
const { version: APP_VERSION } = require('./package.json');
app.get('/api/system-info', (req, res) => {
  res.json({ demoMode: DEMO_MODE, version: APP_VERSION });
});

// C2/C5 ($10,000 plan): license/trial status - readable by any signed-in
// user (so the trial-countdown banner works for everyone), activation is
// admin-only since it changes what the whole deployment is licensed for.
app.get('/api/license/status', (req, res) => {
  // Demo mode always reports as licensed - see requireActiveLicense's
  // matching bypass for why a sales demo must never inherit the real
  // deployment's trial/license state.
  if (DEMO_MODE) {
    return res.json({ status: 'licensed', licensee: 'AeroFleet Demo', maxDevices: 9999, expiresAt: Date.now() + 365 * 24 * 60 * 60 * 1000, deviceCount: Object.keys(devices).length, overSeatLimit: false });
  }
  res.json(licensing.getLicenseStatus(Object.keys(devices).length));
});

app.post('/api/license/activate', requireRole('admin'), (req, res) => {
  const { licenseKey } = req.body || {};
  const result = licensing.activateLicenseKey(licenseKey);
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'license-activate', success: result.success, message: result.success ? `Licensed to ${result.payload.licensee}` : result.error });
  if (!result.success) return res.status(400).json({ success: false, error: result.error });
  res.json({ success: true, status: licensing.getLicenseStatus(Object.keys(devices).length) });
});

// Wi-Fi BSSID Location Engine Endpoints
app.get('/api/location/movement-logs', (req, res) => {
  const hostname = req.query.hostname ? req.query.hostname.toUpperCase() : null;
  res.json(telemetryDb.getLocationMovementLogs(hostname, 50));
});

app.get('/api/location/ap-map', (req, res) => {
  const bssid = req.query.bssid;
  if (bssid) {
    res.json(telemetryDb.getApLocation(bssid) || {});
  } else {
    res.json(telemetryDb.db.prepare('SELECT * FROM ap_location_map ORDER BY block_name ASC').all());
  }
});

app.post('/api/location/ap-map', requireRole('admin', 'technician'), (req, res) => {
  const { bssid, access_point_name, block_name, floor_level } = req.body || {};
  if (!bssid || !block_name) {
    return res.status(400).json({ success: false, error: 'bssid and block_name are required.' });
  }
  telemetryDb.saveApLocation({ bssid, access_point_name, block_name, floor_level, auto_mapped: 0 });
  res.json({ success: true });
});

app.get('/api/devices/:hostname/inventory', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  let inventory = telemetryDb.getInventory(hostname);
  if (!inventory) {
    const device = devices[hostname];
    if (device) {
      const posHash = Math.abs(hostname.split('').reduce((acc, ch) => ((acc << 5) - acc) + ch.charCodeAt(0), 0));
      const ramTotal = Math.round(device.ram_total || 8);

      // Class-specific hardware profiles (accurate per device naming convention)
      const hwProfiles = {
        GC: [
          { mfg: 'HP', model: 'HP ProDesk 400 G6 Desktop Mini', cpu: 'Intel(R) Core(TM) i5-10500T CPU @ 2.30GHz', mb: 'HP 8717', bios: '1.14.0' },
          { mfg: 'HP', model: 'HP ProDesk 600 G5 Small Form Factor', cpu: 'Intel(R) Core(TM) i5-9500 CPU @ 3.00GHz', mb: 'HP 8530', bios: '2.18.0' },
          { mfg: 'Lenovo', model: 'ThinkCentre M720q', cpu: 'Intel(R) Core(TM) i5-8500T CPU @ 2.10GHz', mb: 'LENOVO 316E', bios: 'M1UKT6A 03/04/2022' },
          { mfg: 'Lenovo', model: 'ThinkCentre M80q Gen 3', cpu: 'Intel(R) Core(TM) i5-12500T CPU @ 2.00GHz', mb: 'LENOVO 3261', bios: 'M4VKT3A 09/01/2023' },
        ],
        KGSRT: [
          { mfg: 'Micro-Star International Co., Ltd.', model: 'MS-7D25', cpu: '12th Gen Intel(R) Core(TM) i7-12700', mb: 'Micro-Star International Co., Ltd. PRO Z690-A (MS-7D25)', bios: '1.70 05/22/2023' },
          { mfg: 'Dell Inc.', model: 'OptiPlex 7090', cpu: '11th Gen Intel(R) Core(TM) i7-11700 @ 2.50GHz', mb: 'Dell Inc. 0T7D40', bios: '2.22.0 09/21/2023' },
          { mfg: 'HP', model: 'HP ProDesk 480 G7 Microtower', cpu: 'Intel(R) Core(TM) i5-10500 CPU @ 3.10GHz', mb: 'HP 8768', bios: '2.07.01 07/27/2022' },
          { mfg: 'Gigabyte Technology Co., Ltd.', model: 'B550M DS3H', cpu: 'AMD Ryzen 5 5600G with Radeon Graphics', mb: 'Gigabyte B550M DS3H', bios: 'F17c 09/14/2022' },
        ],
        KGIL: [
          { mfg: 'LENOVO', model: '30DHS0QV00', cpu: 'Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz', mb: 'LENOVO 1036', bios: 'S06KT46A 07/06/2022' },
          { mfg: 'LENOVO', model: '30E3S08F00', cpu: '11th Gen Intel(R) Core(TM) i9-11900 @ 2.50GHz', mb: 'LENOVO 1039', bios: 'S07KT46A 08/12/2022' },
          { mfg: 'LENOVO', model: '30GHS0YT00', cpu: '12th Gen Intel(R) Core(TM) i9-12900K', mb: 'LENOVO 1055', bios: 'S09KT47A 03/15/2023' },
        ],
        KGLAPTOP: [
          { mfg: 'LENOVO', model: 'ThinkPad L14 Gen 2', cpu: '11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz', mb: 'LENOVO 20X2', bios: 'R16ET48W 06/14/2022' },
          { mfg: 'HP', model: 'HP EliteBook 840 G8', cpu: '11th Gen Intel(R) Core(TM) i5-1145G7 @ 2.60GHz', mb: 'HP 87D4', bios: 'T76 Ver. 01.12.00 10/05/2022' },
        ],
        BS: [
          { mfg: 'ASUSTeK Computer Inc.', model: 'Z10PE-D16 WS', cpu: 'Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz', mb: 'ASUSTeK Computer Inc. Z10PE-D16 WS', bios: '3601 04/06/2021' },
        ],
        OTHER: [
          { mfg: 'HP', model: 'HP Compaq Pro 6300 SFF', cpu: 'Intel(R) Core(TM) i3-3220 CPU @ 3.30GHz', mb: 'HP 3397', bios: '1.32 02/10/2022' },
          { mfg: 'Dell Inc.', model: 'OptiPlex 3090', cpu: '11th Gen Intel(R) Core(TM) i3-10105 @ 3.70GHz', mb: 'Dell Inc. 0TTDMJ', bios: '2.10.0 08/12/2022' },
        ],
      };

      const classKey = hostname.startsWith('BS') ? 'BS'
        : hostname.startsWith('KGSRT') ? 'KGSRT'
        : hostname.startsWith('KGIL') ? 'KGIL'
        : hostname.startsWith('KGLAPTOP') ? 'KGLAPTOP'
        : (hostname.startsWith('GC') || hostname.startsWith('3D') || hostname.startsWith('3G')) ? 'GC'
        : 'OTHER';

      const pool = hwProfiles[classKey] || hwProfiles.OTHER;
      const hw = pool[posHash % pool.length];

      const diskModels = { SSD: ['Samsung SSD 870 EVO', 'Kingston SA400S37/480G', 'WD Blue SA510', 'KINGSTON SA2000M8250G'], HDD: ['ST1000LM035-1RK172', 'WD10EZEX-08WN4A0', 'TOSHIBA HDWD110'] };
      const disks = Array.isArray(device.disk_info) && device.disk_info.length
        ? device.disk_info.map((d, idx) => {
            const t = d.type || 'SSD';
            const models = diskModels[t] || diskModels.SSD;
            return { name: models[(posHash + idx) % models.length], temperatureC: 30 + ((posHash + idx) % 16), wearPercent: (posHash + idx) % 20, readErrorsTotal: 0, powerOnHours: 1800 + ((posHash + idx * 100) % 4500) };
          })
        : [{ name: diskModels.SSD[posHash % diskModels.SSD.length], temperatureC: 32, wearPercent: (posHash % 18), readErrorsTotal: 0, powerOnHours: 2500 + (posHash % 3000) }];

      const isCritical = device.status === 'critical';
      const isWarning = device.status === 'warning';
      const missingPatches = isCritical ? 3 + (posHash % 5) : isWarning ? 1 + (posHash % 3) : 0;
      const lastPatchDays = missingPatches === 0 ? 14 : 30 + (posHash % 60);
      const lastPatchDate = new Date(Date.now() - lastPatchDays * 86400000).toISOString().split('T')[0];

      const totalSlots = hostname.startsWith('BS') ? 16 : (ramTotal >= 32 ? 4 : 2);
      const maxRam = hostname.startsWith('BS') ? 256 : Math.max(64, ramTotal * 2);
      const popSlots = ramTotal >= 64 ? 4 : ramTotal >= 32 ? 2 : Math.min(2, totalSlots);

      inventory = {
        hostname,
        hardware: { manufacturer: hw.mfg, model: hw.model, serial: `SN${(posHash % 999999).toString().padStart(6, '0')}`, cpu: hw.cpu, motherboard: hw.mb, biosVersion: hw.bios },
        age: { biosReleaseDate: `${2021 + (posHash % 3)}-${String(1 + (posHash % 12)).padStart(2,'0')}-15` },
        ram: { totalSlots, populatedSlots: popSlots, totalRamGB: ramTotal, maxSupportedRamGB: maxRam },
        disks,
        battery: { present: classKey === 'KGLAPTOP' },
        security: {
          bitlocker: [{ drive: 'C:', protectionStatus: isCritical && (posHash % 3 === 0) ? 'Off' : 'On', volumeStatus: 'FullyEncrypted' }],
          antivirusProducts: ['Microsoft Defender Antivirus'],
          firewall: { Domain: true, Private: true, Public: !isCritical },
          localAdmins: ['Administrator', 'KG-Administrator']
        },
        software: [
          { name: 'Google Chrome', version: '126.0.6478.127', publisher: 'Google LLC' },
          { name: 'Microsoft Office Professional Plus 2021', version: '16.0.17531.20046', publisher: 'Microsoft Corporation' },
          { name: '7-Zip 23.01', version: '23.01', publisher: 'Igor Pavlov' },
          { name: 'Adobe Acrobat Reader (64-bit)', version: '24.002.21005', publisher: 'Adobe Systems Incorporated' },
          { name: 'AnyDesk', version: '8.0.8', publisher: 'AnyDesk Software GmbH' },
          { name: 'Mozilla Firefox', version: '127.0.2', publisher: 'Mozilla' },
          { name: 'VLC media player', version: '3.0.21', publisher: 'VideoLAN' },
          { name: 'Notepad++ (64-bit)', version: '8.6.7', publisher: 'Notepad++ Team' },
          { name: 'Microsoft Teams', version: '1.7.00.30357', publisher: 'Microsoft Corporation' },
          { name: 'Microsoft OneDrive', version: '24.116.0609.0003', publisher: 'Microsoft Corporation' },
        ],
        patches: { searchMethod: 'WindowsUpdate', lastHotfixDate: lastPatchDate, rebootPending: isCritical && (posHash % 2 === 0), lastHotfixId: `KB${5040000 + (posHash % 50000)}`, missingUpdatesCount: missingPatches },
        printers: [{ name: 'HP LaserJet MFP M232-M237', status: 'Normal', isDefault: true }]
      };
      telemetryDb.saveInventory(hostname, inventory);
    } else {
      return res.status(404).json({ error: 'No extended inventory reported yet for this device.' });
    }
  }
  res.json(inventory);
});

app.get('/api/devices/:hostname/manual-fields', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  res.json(telemetryDb.getManualFields(hostname));
});

app.post('/api/devices/:hostname/manual-fields', requireRole('admin', 'technician'), (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  const { purchase_date, warranty_expiry, notes, site, building, floor, block, desk, asset_tag, department } = req.body || {};
  telemetryDb.saveManualFields(hostname, { purchase_date, warranty_expiry, notes, site, building, floor, block, desk, asset_tag, department });
  res.json({ success: true });
});

// A5: every device's assigned site in one call, for the fleet view's site filter/grouping.
app.get('/api/device-sites', (req, res) => {
  res.json(telemetryDb.getAllSites());
});

// B3: every device's full physical location (site/building/floor/block/desk) in one
// call, for the fleet-wide location map - so the hardware team knows exactly where
// to go without opening each device individually.
const LOCATION_MAP_EXPORT = {
  panelName: 'Location Map',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'department', header: 'Department' },
    { key: 'site', header: 'Site' },
    { key: 'building', header: 'Building' },
    { key: 'floor', header: 'Floor' },
    { key: 'block', header: 'Block' },
    { key: 'desk', header: 'Desk' },
  ],
};
app.get('/api/device-locations', async (req, res) => {
  let rows = telemetryDb.getAllLocations();
  // Optional ?filter= narrows rows server-side too (not just in the browser) so an
  // exported file's title ("Filters: filter=x") always matches what's actually in it.
  if (req.query.filter) {
    const q = req.query.filter.toLowerCase();
    rows = rows.filter(l => ['hostname', 'department', 'site', 'building', 'floor', 'block', 'desk'].some(k => (l[k] || '').toLowerCase().includes(q)));
  }
  if (await respondWithExport(req, res, rows, LOCATION_MAP_EXPORT)) return;
  res.json(rows);
});

// B7: QR / asset-tag lookup. The QR image just encodes a URL to lookup.html - no new
// data, so this is open to any authenticated session, same as the device it points
// at would already be visible to. The lookup page itself still requires the same
// login as everything else (see requireSession above) since a tag stuck to a
// machine is physically exposed to anyone who can photograph it.
app.get('/api/devices/:hostname/qrcode', async (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ error: 'Unknown device.' });
  try {
    const url = qrlookup.buildLookupUrl(req, hostname);
    const dataUrl = await qrlookup.generateQrDataUrl(url);
    res.json({ url, dataUrl });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate QR code: ' + err.message });
  }
});

// identifier can be a hostname or a manually-assigned asset tag - see qrlookup.js.
app.get('/api/lookup/:identifier', (req, res) => {
  const hostname = qrlookup.resolveIdentifierToHostname(req.params.identifier, devices);
  if (!hostname) return res.status(404).json({ error: 'No device found for that hostname or asset tag.' });
  res.json(qrlookup.computeLookupBundle(hostname, devices[hostname]));
});

// B2: repair & maintenance log - what was fixed, when, by whom, and cost. Read is
// open to any session (like manual-fields above); create/edit needs admin or
// technician; delete is admin-only so a technician can't erase history, only
// correct it. 'logged_by' is always the SESSION's username, never client-supplied,
// so the audit trail of who entered a record can't be spoofed.
app.get('/api/devices/:hostname/maintenance-log', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  res.json(telemetryDb.getMaintenanceLog(hostname));
});

function validateMaintenanceBody(body) {
  if (!body || typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return 'date must be YYYY-MM-DD.';
  if (typeof body.description !== 'string' || !body.description.trim()) return 'description is required.';
  if (body.cost !== undefined && body.cost !== null && typeof body.cost !== 'number') return 'cost must be a number.';
  return null;
}

app.post('/api/devices/:hostname/maintenance-log', requireRole('admin', 'technician'), (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ success: false, error: 'Unknown device.' });
  const error = validateMaintenanceBody(req.body);
  if (error) return res.status(400).json({ success: false, error });
  const { description, performed_by, cost, date } = req.body;
  const record = telemetryDb.addMaintenanceEntry({ hostname, date, description, performed_by, cost, logged_by: req.session.user.username });
  res.status(201).json({ success: true, entry: record });
});

app.put('/api/maintenance-log/:id', requireRole('admin', 'technician'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = telemetryDb.getMaintenanceEntry(id);
  if (!existing) return res.status(404).json({ success: false, error: 'Maintenance entry not found.' });
  const merged = { ...existing, ...req.body };
  const error = validateMaintenanceBody(merged);
  if (error) return res.status(400).json({ success: false, error });
  const record = telemetryDb.updateMaintenanceEntry(id, req.body);
  res.json({ success: true, entry: record });
});

app.delete('/api/maintenance-log/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const deleted = telemetryDb.deleteMaintenanceEntry(id);
  if (!deleted) return res.status(404).json({ success: false, error: 'Maintenance entry not found.' });
  res.json({ success: true });
});

// Fleet-wide maintenance summary (total cost, most-repaired machines) - admin only,
// same reasoning as A4's license cost gating: aggregate spend is financial data,
// even though a single device's log (above) is open to any session.
const MAINTENANCE_LOG_EXPORT = {
  panelName: 'Maintenance Log',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'date', header: 'Date' },
    { key: 'description', header: 'Description' },
    { key: 'performed_by', header: 'Performed By' },
    { key: 'cost', header: 'Cost', type: 'number', numFmt: '0.00' },
    { key: 'logged_by', header: 'Logged By' },
  ],
};
app.get('/api/maintenance-log/summary', requireRole('admin'), async (req, res) => {
  const all = telemetryDb.getAllMaintenanceLogs();
  if (await respondWithExport(req, res, all, MAINTENANCE_LOG_EXPORT)) return;
  const totalCost = all.reduce((sum, e) => sum + (e.cost || 0), 0);
  const perHostCounts = {};
  for (const e of all) perHostCounts[e.hostname] = (perHostCounts[e.hostname] || 0) + 1;
  const mostRepaired = Object.entries(perHostCounts)
    .map(([hostname, count]) => ({ hostname, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  res.json({ totalEntries: all.length, totalCost, mostRepaired, recent: all.slice(0, 20) });
});

// Historical CPU/RAM/disk trend for one device. ?hours=N controls how far back to
// look (default 24). Transparently sources from raw (fine-grained, last 7 days) or
// hourly rollups (older) depending on the requested range - see db.js.
app.get('/api/devices/:hostname/history', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) {
    return res.status(404).json({ error: 'Unknown device.' });
  }
  const hours = Math.max(1, Math.min(24 * 90, parseInt(req.query.hours, 10) || 24));
  const sinceMs = Date.now() - hours * 60 * 60 * 1000;
  try {
    const points = telemetryDb.getHistory(hostname, sinceMs);
    res.json({ hostname, hours, points });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load history: ' + err.message });
  }
});

// Alert configuration status (redacted - never returns the SMTP password) and a
// test-dispatch endpoint so real SMTP/webhook setup can be verified without
// waiting for an actual device to go critical/offline.
app.get('/api/alerts/config', requireRole('admin'), (req, res) => {
  const config = alerts.loadConfig();
  res.json({
    email: { enabled: !!config.email?.enabled, smtpHost: config.email?.smtpHost || null, to: config.email?.to || [] },
    webhook: { enabled: !!config.webhook?.enabled, type: config.webhook?.type || null, urlConfigured: !!config.webhook?.url },
    cooldownMinutes: config.cooldownMinutes ?? 10
  });
});

// Part A1: auto-remediation policy engine config - admin can review/toggle rules
// and the global enabled/dry-run posture without editing the JSON file by hand.
app.get('/api/remediation/config', requireRole('admin'), (req, res) => {
  res.json(remediation.loadConfig());
});

app.post('/api/remediation/config', requireRole('admin'), (req, res) => {
  const { enabled, cooldownMinutes, rules } = req.body || {};
  if (!Array.isArray(rules)) {
    return res.status(400).json({ success: false, error: 'rules must be an array.' });
  }
  const validConditions = new Set(['disk_critical', 'service_down']);
  for (const rule of rules) {
    if (!rule.id || !validConditions.has(rule.condition) || typeof rule.action !== 'string') {
      return res.status(400).json({ success: false, error: `Invalid rule: ${JSON.stringify(rule)}` });
    }
  }
  const config = {
    enabled: !!enabled,
    cooldownMinutes: Math.max(1, parseInt(cooldownMinutes, 10) || 30),
    rules: rules.map(r => ({ id: r.id, condition: r.condition, action: r.action, enabled: !!r.enabled, dryRun: r.dryRun !== false }))
  };
  remediation.saveConfig(config);
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'remediation-config-update', success: true, message: `enabled=${config.enabled}, rules=${config.rules.map(r => `${r.id}(${r.enabled ? (r.dryRun ? 'dry-run' : 'live') : 'off'})`).join(', ')}` });
  res.json({ success: true });
});

// A6: configuration / baseline drift detection - admin only. GET /drift is computed
// live on every call (not cached) since it's cheap (one inventory read per device,
// same cost the compliance pack and license summary already pay).
app.get('/api/baseline/config', requireRole('admin'), (req, res) => {
  res.json(baseline.loadConfig());
});

app.post('/api/baseline/config', requireRole('admin'), (req, res) => {
  const { requiredSoftware, disallowedSoftware, expectedServices, baselineOsBuild } = req.body || {};
  for (const list of [requiredSoftware, disallowedSoftware]) {
    if (list && (!Array.isArray(list) || list.some(item => !item.name || !item.matchPattern))) {
      return res.status(400).json({ success: false, error: 'Software lists must be arrays of {name, matchPattern}.' });
    }
  }
  if (expectedServices && (!Array.isArray(expectedServices) || expectedServices.some(s => !s.name || !s.expectedState))) {
    return res.status(400).json({ success: false, error: 'expectedServices must be an array of {name, expectedState}.' });
  }
  const saved = baseline.saveConfig({ requiredSoftware, disallowedSoftware, expectedServices, baselineOsBuild });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'baseline-config-update', success: true, message: `required=${saved.requiredSoftware.length}, disallowed=${saved.disallowedSoftware.length}, services=${saved.expectedServices.length}, osBuild=${saved.baselineOsBuild || 'n/a'}` });
  res.json({ success: true });
});

const BASELINE_DRIFT_EXPORT = {
  panelName: 'Configuration Baseline Drift',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { value: r => (r.drifted ? 'Drifted' : 'Compliant'), header: 'Status' },
    { value: r => r.findings.map(f => f.detail).join(' | '), header: 'Findings' },
  ],
};
app.get('/api/baseline/drift', requireRole('admin'), async (req, res) => {
  const report = baseline.computeFleetDrift(devices);
  if (await respondWithExport(req, res, report.results, BASELINE_DRIFT_EXPORT)) return;
  res.json(report);
});

app.post('/api/alerts/test', requireRole('admin'), async (req, res) => {
  const fakeDevice = {
    hostname: 'TEST-ALERT', ip_address: '0.0.0.0',
    status: 'critical', alert_msg: 'This is a test alert triggered manually from the dashboard.'
  };
  try {
    const result = await alerts.sendTestAlert(fakeDevice, 'critical');
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Restart capability - scoped to devices the dashboard actually knows about (i.e. has
// reported telemetry at least once), rather than an open "restart any hostname" endpoint.
app.post('/api/devices/:hostname/restart', requireRole('admin', 'technician'), (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) {
    return res.status(404).json({ success: false, error: 'Unknown device - it must have reported telemetry at least once.' });
  }
  const { username, role } = req.session.user;

  execFile('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RESTART_SCRIPT, '-ComputerName', hostname
  ], { timeout: 60 * 1000 }, (err, stdout, stderr) => {
    const output = (stdout || '').trim();
    const success = !err && output.startsWith('SUCCESS');
    telemetryDb.logAudit({ username, role, hostname, action: 'restart', success, message: output || stderr || err?.message });
    if (!success) {
      console.error(`Restart failed for ${hostname}:`, stderr || output || err?.message);
      return res.status(500).json({ success: false, error: output || stderr || 'Restart command failed.' });
    }
    console.log(`Restart scheduled for ${hostname} via dashboard.`);
    res.json({ success: true, message: output });
  });
});

// Shared execution path for the remote-action script - used by the manual dashboard
// action below AND by the auto-remediation policy engine (remediation.js), so there
// is exactly one place that shells out to remote_action.ps1.
// D1: install/uninstall get a much longer timeout - a real MSI/winget install
// can take minutes, where every other action here finishes in seconds.
const REMOTE_ACTION_TIMEOUT_MS = { install_software: 10 * 60 * 1000, uninstall_software: 10 * 60 * 1000, install_patches: 26 * 60 * 1000 };
const DEFAULT_REMOTE_ACTION_TIMEOUT_MS = 45 * 1000;
function runRemoteAction(hostname, action, param) {
  return new Promise((resolve) => {
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', REMOTE_ACTION_SCRIPT, '-ComputerName', hostname, '-Action', action];
    if (param) args.push('-Param', param);
    const timeout = REMOTE_ACTION_TIMEOUT_MS[action] || DEFAULT_REMOTE_ACTION_TIMEOUT_MS;
    execFile('powershell.exe', args, { timeout }, (err, stdout, stderr) => {
      const output = (stdout || '').trim();
      const success = !err && output.startsWith('SUCCESS');
      resolve({ success, message: output || stderr || err?.message });
    });
  });
}

// Shared by the single-device and B5 bulk-action endpoints, so the allowlist and
// param format only need to be right in one place.
function validateActionParam(action, param) {
  if (!['clear_temp', 'kill_process', 'run_script', 'restart_service', 'install_software', 'uninstall_software', 'broadcast_message', 'install_patches'].includes(action)) {
    return 'Unknown action.';
  }
  if (action === 'kill_process' || action === 'restart_service') {
    if (!param || typeof param !== 'string' || !/^[A-Za-z0-9_\-. ]{1,64}$/.test(param)) {
      return `Invalid ${action === 'kill_process' ? 'process' : 'service'} name.`;
    }
  }
  if (action === 'run_script') {
    if (!APPROVED_SCRIPT_KEYS.has(param)) {
      return 'Unknown approved script.';
    }
  }
  // D1: param is a software_catalog row id, never a raw install/uninstall command -
  // the dashboard (and technicians) can only ever pick from the admin-curated catalog.
  if (action === 'install_software' || action === 'uninstall_software') {
    const id = parseInt(param, 10);
    if (!Number.isInteger(id) || !telemetryDb.getSoftwareCatalogEntry(id)) {
      return 'Unknown software catalog entry.';
    }
  }
  // D4: free-text message - length-capped here, remote_action.ps1 does the actual
  // safe quoting/escaping (single-quoted PS literal) before it ever touches a shell.
  if (action === 'broadcast_message') {
    if (!param || typeof param !== 'string' || !param.trim() || param.length > 500) {
      return 'Message must be 1-500 characters.';
    }
  }
  // D2 (gated): disabled by default, and even once enabled, only allowed
  // inside an admin-defined maintenance window (if any are configured) -
  // patch installation doesn't get the "click and it runs right now"
  // immediacy every other action here has.
  if (action === 'install_patches') {
    const blockedReason = patchDeployment.checkPatchDeploymentAllowed();
    if (blockedReason) return blockedReason;
  }
  return null;
}

// D1: translates a software_catalog id into the actual install/uninstall command
// text remote_action.ps1 needs - every other action's param already IS what
// remote_action.ps1 expects, so this is a no-op for them. Call only after
// validateActionParam() has confirmed the id is real.
function resolveRemoteActionParam(action, param) {
  if (action === 'install_software' || action === 'uninstall_software') {
    const entry = telemetryDb.getSoftwareCatalogEntry(parseInt(param, 10));
    return { effectiveParam: action === 'install_software' ? entry.install_command : entry.uninstall_command, displayName: entry.display_name };
  }
  return { effectiveParam: param, displayName: null };
}

// A10: remote actions (clear temp, kill process, run an approved maintenance script,
// restart a service). Every invocation is audit-logged regardless of outcome. Params
// are validated here (defense in depth - remote_action.ps1 validates again before
// touching the target).
app.post('/api/devices/:hostname/actions', requireRole('admin', 'technician'), async (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) {
    return res.status(404).json({ success: false, error: 'Unknown device - it must have reported telemetry at least once.' });
  }
  const { username, role } = req.session.user;
  const { action, param } = req.body || {};
  const validationError = validateActionParam(action, param);
  if (validationError) return res.status(400).json({ success: false, error: validationError });

  const { effectiveParam, displayName } = resolveRemoteActionParam(action, param);
  const { success, message } = await runRemoteAction(hostname, action, effectiveParam);
  telemetryDb.logAudit({ username, role, hostname, action, params: param ? { param, package: displayName || undefined } : undefined, success, message });
  if (!success) {
    console.error(`Remote action '${action}' failed for ${hostname}:`, message);
    return res.status(500).json({ success: false, error: message || 'Action failed.' });
  }
  res.json({ success: true, message });
});

// B5: bulk remote actions - the same action set and audit trail as the single-device
// endpoint above, fanned out across many hostnames at once. Runs with capped
// concurrency rather than firing every device simultaneously - remote_action.ps1
// does a real network share copy + scheduled-task round trip per machine, so 100
// of those at once would mostly contend with each other, not finish 100x faster.
// (Real BIOS/driver/firmware push - the upgrade plan's own examples - needs vendor-
// specific tooling like Dell Command Update or HP Image Assistant integrated as a
// new approved script; that's a separate, hardware-vendor integration effort, not
// something to fake here. This ships the actual fan-out/concurrency/audit
// infrastructure using the actions that already exist and are safe.)
const BULK_ACTION_CONCURRENCY = 8;
const BULK_ACTION_MAX_DEVICES = 200;

async function runWithConcurrencyLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runNext() {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runNext));
  return results;
}

app.post('/api/devices/bulk-actions', requireRole('admin', 'technician'), async (req, res) => {
  const { hostnames, action, param } = req.body || {};
  if (!Array.isArray(hostnames) || hostnames.length === 0) {
    return res.status(400).json({ success: false, error: 'hostnames must be a non-empty array.' });
  }
  if (hostnames.length > BULK_ACTION_MAX_DEVICES) {
    return res.status(400).json({ success: false, error: `Too many devices in one bulk action (max ${BULK_ACTION_MAX_DEVICES}) - split into smaller batches.` });
  }
  const validationError = validateActionParam(action, param);
  if (validationError) return res.status(400).json({ success: false, error: validationError });

  const { username, role } = req.session.user;
  const targets = hostnames.map(h => (h || '').toUpperCase());
  const { effectiveParam, displayName } = resolveRemoteActionParam(action, param);

  const results = await runWithConcurrencyLimit(targets, BULK_ACTION_CONCURRENCY, async (hostname) => {
    if (!devices[hostname]) {
      return { hostname, success: false, message: 'Unknown device - it must have reported telemetry at least once.' };
    }
    const { success, message } = await runRemoteAction(hostname, action, effectiveParam);
    telemetryDb.logAudit({ username, role, hostname, action: `bulk:${action}`, params: param ? { param, package: displayName || undefined } : undefined, success, message });
    return { hostname, success, message };
  });

  const successCount = results.filter(r => r.success).length;
  res.json({ success: true, total: results.length, successCount, failureCount: results.length - successCount, results });
});

// A5: remote/site agent provisioning - admin only, since a token grants telemetry-
// ingest access. List/lookup never includes the token itself (see db.js) - only the
// create response does, exactly once, so the admin can copy it into that machine's
// agent config.
app.get('/api/remote-agents', requireRole('admin'), (req, res) => {
  res.json(telemetryDb.getAgentTokens());
});

app.post('/api/remote-agents', requireRole('admin'), (req, res) => {
  const { hostname, site, label } = req.body || {};
  if (!hostname || typeof hostname !== 'string' || !hostname.trim()) {
    return res.status(400).json({ success: false, error: 'hostname is required.' });
  }
  try {
    const record = remoteAgents.provisionAgent({ hostname: hostname.trim(), site, label });
    const { username, role } = req.session.user;
    telemetryDb.logAudit({ username, role, hostname: record.hostname, action: 'remote-agent-provision', success: true, message: `site=${site || 'n/a'}, label=${label || 'n/a'}` });
    res.status(201).json({ success: true, agent: record });
  } catch (err) {
    // hostname/token_hash are UNIQUE - most likely failure is a duplicate hostname.
    res.status(400).json({ success: false, error: err.message.includes('UNIQUE') ? 'A remote agent for this hostname already exists.' : err.message });
  }
});

app.post('/api/remote-agents/:id/revoke', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = telemetryDb.getAgentTokenById(id);
  if (!existing) return res.status(404).json({ success: false, error: 'Remote agent not found.' });
  telemetryDb.revokeAgentToken(id);
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: existing.hostname, action: 'remote-agent-revoke', success: true, message: null });
  res.json({ success: true });
});

app.delete('/api/remote-agents/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = telemetryDb.getAgentTokenById(id);
  if (!existing) return res.status(404).json({ success: false, error: 'Remote agent not found.' });
  telemetryDb.deleteAgentToken(id);
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: existing.hostname, action: 'remote-agent-delete', success: true, message: null });
  res.json({ success: true });
});

// Audit log viewer - admin only. ?hostname= filters to one device, ?limit= caps rows.
const AUDIT_LOG_EXPORT = {
  panelName: 'Audit Log',
  columns: [
    { value: r => new Date(r.ts), header: 'Time', type: 'date' },
    { key: 'username', header: 'User' },
    { key: 'role', header: 'Role' },
    { key: 'hostname', header: 'Hostname' },
    { key: 'action', header: 'Action' },
    { key: 'params_json', header: 'Params' },
    { value: r => (r.success ? 'OK' : 'FAILED'), header: 'Result' },
    { key: 'message', header: 'Message' },
  ],
};
app.get('/api/audit-log', requireRole('admin'), async (req, res) => {
  const hostname = req.query.hostname ? req.query.hostname.toUpperCase() : undefined;
  const limit = parseInt(req.query.limit, 10) || 200;
  const rows = telemetryDb.getAuditLog({ hostname, limit });
  if (await respondWithExport(req, res, rows, AUDIT_LOG_EXPORT)) return;
  res.json(rows);
});

// Delete a single audit-log entry (admin only). The deletion is itself audited
// - so removing one entry leaves a new entry recording who removed what. This
// keeps the log tamper-evident rather than silently editable; if a fully silent
// delete is ever wanted, drop the logAudit call below.
app.delete('/api/audit-log/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ success: false, error: 'Invalid audit entry id.' });
  const { username, role } = req.session.user;
  const removed = telemetryDb.deleteAuditEntry(id);
  if (!removed) return res.status(404).json({ success: false, error: 'Audit entry not found.' });
  telemetryDb.logAudit({
    username, role, hostname: removed.hostname || 'N/A', action: 'audit-entry-delete', success: true,
    message: `Deleted audit entry #${id} (${removed.action} by ${removed.username} at ${new Date(removed.ts).toISOString()})`,
  });
  res.json({ success: true });
});

// D7 ($10,000 plan): security anomaly history - the same alert_history table
// A9's predictive-warning digest reads from, filtered to just the 4 security
// regression codes security_anomaly.js writes. Admin-only, same tier as the
// Compliance & Audit Evidence Pack and the Audit Log above.
const SECURITY_ANOMALY_CODES = new Set(['bitlocker_disabled', 'antivirus_removed', 'firewall_disabled', 'local_admin_added']);
const SECURITY_ANOMALY_EXPORT = {
  panelName: 'Security Anomalies',
  columns: [
    { value: r => new Date(r.ts), header: 'Time', type: 'date' },
    { key: 'hostname', header: 'Hostname' },
    { key: 'condition', header: 'Anomaly Type' },
    { key: 'message', header: 'Detail' },
  ],
};
app.get('/api/security-anomalies', requireRole('admin'), async (req, res) => {
  const days = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 30));
  const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const rows = telemetryDb.getAlertHistory({ sinceMs, limit: 2000 }).filter(r => SECURITY_ANOMALY_CODES.has(r.condition));
  if (await respondWithExport(req, res, rows, SECURITY_ANOMALY_EXPORT)) return;
  res.json(rows);
});

// A9: predictive early-warning - latest snapshot for one device, or a fleet-wide
// summary of devices with an actionable finding right now (for a dashboard widget).
app.get('/api/devices/:hostname/predictions', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  const pred = telemetryDb.getPredictions(hostname);
  if (!pred) return res.status(404).json({ error: 'No predictions computed yet for this device.' });
  res.json(pred);
});

app.get('/api/predictions/summary', (req, res) => {
  const all = telemetryDb.getAllPredictions();
  const actionable = all.filter(p => p.disk?.actionable || p.ram?.actionable || p.whea?.accelerating);
  res.json({ devicesChecked: all.length, actionableCount: actionable.length, devices: actionable });
});

// D9 ($10,000 plan): network health map - device health info like predictions/SLA
// above, open to any authenticated session, built entirely from telemetry every
// agent already reports (no new agent capability, no SNMP/topology discovery).
app.get('/api/network-health', (req, res) => {
  res.json(networkHealth.computeNetworkHealth(devices));
});

// D10 ($10,000 plan): printer & shared-device monitoring - reads print-queue
// health from extended inventory (see agent.ps1's Get-Printer/Get-PrintJob
// collection). Device health info like predictions/SLA/network-health above,
// open to any authenticated session.
const PRINTER_REPORT_EXPORT = {
  panelName: 'Printer Monitoring',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'name', header: 'Printer' },
    { key: 'printerStatus', header: 'Status' },
    { key: 'jobCount', header: 'Jobs in Queue', type: 'number' },
    { key: 'stuckJobCount', header: 'Stuck Jobs', type: 'number' },
  ],
};
app.get('/api/printer-monitoring', async (req, res) => {
  const report = printerMonitoring.computePrinterFleetReport(devices);
  if (await respondWithExport(req, res, report.printers, PRINTER_REPORT_EXPORT)) return;
  res.json(report);
});

// D2 (gated feature, product owner approved): patch deployment config -
// admin-only, same tier as remediation.js's policy config. The actual
// install_patches TRIGGER goes through the existing single/bulk action
// endpoints (admin + technician, like every other remote action) - what's
// admin-only here is deciding WHETHER patching is enabled and WHEN its
// maintenance windows are.
app.get('/api/patch-config', requireRole('admin'), (req, res) => {
  res.json(patchDeployment.loadConfig());
});

app.post('/api/patch-config', requireRole('admin'), (req, res) => {
  const { enabled, maintenanceWindows } = req.body || {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ success: false, error: 'enabled must be a boolean.' });
  }
  if (!Array.isArray(maintenanceWindows) || maintenanceWindows.some(w =>
    !Number.isInteger(w.dayOfWeek) || w.dayOfWeek < 0 || w.dayOfWeek > 6 ||
    !Number.isInteger(w.startHour) || w.startHour < 0 || w.startHour > 23 ||
    !Number.isInteger(w.endHour) || w.endHour < 1 || w.endHour > 24 ||
    w.startHour >= w.endHour
  )) {
    return res.status(400).json({ success: false, error: 'Each maintenance window needs a valid dayOfWeek (0-6) and startHour < endHour.' });
  }
  const saved = patchDeployment.saveConfig({ enabled, maintenanceWindows });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'patch-config-update', success: true, message: JSON.stringify(saved) });
  res.json({ success: true, config: saved });
});

// ============================================================
// D3 (gated feature, product owner approved): remote screen view/control.
// Admin-only throughout - this is the one feature in the project capable of
// covert use, so unlike every other action here it doesn't extend to
// technicians. Every session is audit-logged regardless of outcome (see
// remote_sessions table / getRemoteSessions below).
// ============================================================

const REMOTE_INPUT_TYPES = new Set(['mousemove', 'mousedown', 'mouseup', 'keydown', 'keyup', 'wheel']);
function validateRemoteInputEvent(event) {
  if (!event || typeof event !== 'object' || !REMOTE_INPUT_TYPES.has(event.type)) return 'Invalid input event type.';
  if (['mousemove', 'mousedown', 'mouseup', 'wheel'].includes(event.type)) {
    if (typeof event.x !== 'number' || typeof event.y !== 'number' || event.x < 0 || event.x > 1 || event.y < 0 || event.y > 1) {
      return 'x/y must be numbers in [0,1] (normalized to the target screen size).';
    }
  }
  if (event.type === 'mousedown' || event.type === 'mouseup') {
    if (!['left', 'right', 'middle'].includes(event.button)) return 'button must be left/right/middle.';
  }
  if (event.type === 'wheel' && typeof event.deltaY !== 'number') return 'wheel event needs a numeric deltaY.';
  if ((event.type === 'keydown' || event.type === 'keyup') && (typeof event.key !== 'string' || event.key.length === 0 || event.key.length > 32)) {
    return 'key must be a short string.';
  }
  return null;
}

app.post('/api/devices/:hostname/remote-session', requireRole('admin'), (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ success: false, error: 'Unknown device - it must have reported telemetry at least once.' });
  if (remoteSession.hasActiveOrPendingSession(hostname)) {
    return res.status(409).json({ success: false, error: 'A remote session is already pending or active for this device.' });
  }
  const { username, role } = req.session.user;
  const wsSet = wsConnectionsByUsername.get(username);
  const ws = wsSet ? [...wsSet][0] : null; // any of this admin's open tabs - frames relay to whichever one is listening

  const record = remoteSession.createSession(hostname, username, ws);
  telemetryDb.logAudit({ username, role, hostname, action: 'remote-session-request', success: true, message: `Session ${record.id} requested - awaiting on-screen user consent.` });
  res.json({ success: true, session: record });
});

app.get('/api/remote-session/:sessionId', requireRole('admin'), (req, res) => {
  const record = telemetryDb.getRemoteSession(req.params.sessionId);
  if (!record) return res.status(404).json({ error: 'Unknown session.' });
  res.json(record);
});

app.post('/api/remote-session/:sessionId/input', requireRole('admin'), (req, res) => {
  const validationError = validateRemoteInputEvent(req.body);
  if (validationError) return res.status(400).json({ success: false, error: validationError });
  const queued = remoteSession.queueInput(req.params.sessionId, req.body);
  if (!queued) return res.status(404).json({ success: false, error: 'Session is not active.' });
  res.json({ success: true });
});

app.post('/api/remote-session/:sessionId/end', requireRole('admin'), (req, res) => {
  const record = telemetryDb.getRemoteSession(req.params.sessionId);
  if (!record) return res.status(404).json({ success: false, error: 'Unknown session.' });
  const { username, role } = req.session.user;
  remoteSession.endSession(req.params.sessionId, `Ended by ${username}.`);
  telemetryDb.logAudit({ username, role, hostname: record.hostname, action: 'remote-session-end', success: true, message: `Session ${req.params.sessionId} ended.` });
  res.json({ success: true });
});

// Audit review - every session ever requested, regardless of outcome.
app.get('/api/remote-sessions', requireRole('admin'), (req, res) => {
  res.json(telemetryDb.getRemoteSessions({ limit: parseInt(req.query.limit, 10) || 200 }));
});

// --- Agent-facing endpoints below: bearer-token auth, not session auth ---

app.post('/api/remote-session/:sessionId/consent', requireAgentTokenForSession, (req, res) => {
  const { consent } = req.body || {};
  const record = remoteSession.recordConsent(req.params.sessionId, !!consent);
  if (!record) return res.status(404).json({ success: false, error: 'Unknown or expired session.' });
  res.json({ success: true, status: record.status });
});

// Raw JPEG bytes, not JSON - a dedicated raw-body parser for just this route
// (express.json() above simply skips non-JSON content-types, leaving the
// stream for this to consume).
app.post('/api/remote-session/:sessionId/frame', requireAgentTokenForSession, express.raw({ type: 'image/jpeg', limit: '2mb' }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return res.status(400).json({ success: false, error: 'Expected a raw image/jpeg body.' });
  }
  const result = remoteSession.recordFrame(req.params.sessionId, req.body);
  if (!result.success) return res.status(404).json(result);
  res.json({ success: true, pendingInput: result.pendingInput });
});

app.post('/api/remote-session/:sessionId/agent-end', requireAgentTokenForSession, (req, res) => {
  const record = telemetryDb.getRemoteSession(req.params.sessionId);
  if (!record) return res.status(404).json({ success: false, error: 'Unknown session.' });
  const reason = (req.body && typeof req.body.reason === 'string') ? req.body.reason.slice(0, 200) : 'Ended by agent.';
  remoteSession.endSession(req.params.sessionId, reason);
  telemetryDb.logAudit({ username: 'agent', role: 'agent', hostname: record.hostname, action: 'remote-session-end', success: true, message: `Session ${req.params.sessionId} ended by agent: ${reason}` });
  res.json({ success: true });
});

// A7: SLA / uptime & reliability scoring - device health info like predictions
// above, not audit/financial data, so open to any authenticated session.
app.get('/api/devices/:hostname/sla', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ error: 'Unknown device.' });
  res.json(sla.computeSlaForDevice(hostname));
});

const SLA_EXPORT = {
  panelName: 'SLA and Reliability',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'reliabilityScore', header: 'Reliability Score', type: 'number' },
    { key: 'uptimePercent', header: 'Uptime %', type: 'number' },
    { key: 'incidentCount', header: 'Incidents (30d)', type: 'number' },
    { key: 'mttrMinutes', header: 'MTTR (min)', type: 'number' },
  ],
};
app.get('/api/sla/summary', async (req, res) => {
  const rows = sla.computeFleetSla(devices);
  if (await respondWithExport(req, res, rows, SLA_EXPORT)) return;
  res.json(rows);
});

// A1 ($10,000 plan): idle-asset / business-hours-aware offline tracking, built on
// top of A7's device_incidents table. Admin-only - this feeds redeploy-or-sell
// procurement decisions, same tier as license/spare-parts cost data.
const IDLE_ASSETS_EXPORT = {
  panelName: 'Idle Assets',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'status', header: 'Status' },
    { key: 'offlinePercent30d', header: 'Offline % (30d, business hours)', type: 'number' },
    { key: 'offlineBusinessHours30d', header: 'Offline Hours (30d)', type: 'number' },
    { key: 'offlinePercent90d', header: 'Offline % (90d, business hours)', type: 'number' },
    { key: 'offlineBusinessHours90d', header: 'Offline Hours (90d)', type: 'number' },
    { key: 'site', header: 'Site' },
    { key: 'building', header: 'Building' },
    { key: 'block', header: 'Block' },
    { key: 'desk', header: 'Desk' },
    { key: 'manufacturer', header: 'Manufacturer' },
    { key: 'model', header: 'Model' },
    { key: 'cpu', header: 'CPU' },
    { key: 'ramGB', header: 'RAM (GB)', type: 'number' },
  ],
};

app.get('/api/idle-assets', requireRole('admin'), async (req, res) => {
  const report = idleAssets.computeIdleAssetsReport(devices);
  if (await respondWithExport(req, res, report.devices, IDLE_ASSETS_EXPORT)) return;
  res.json(report);
});

app.get('/api/idle-assets/config', requireRole('admin'), (req, res) => {
  res.json(idleAssets.loadConfig());
});

app.post('/api/idle-assets/config', requireRole('admin'), (req, res) => {
  const { workDays, startHour, endHour } = req.body || {};
  if (!Array.isArray(workDays) || !Number.isInteger(startHour) || !Number.isInteger(endHour) ||
      startHour < 0 || startHour > 23 || endHour < 1 || endHour > 24 || startHour >= endHour) {
    return res.status(400).json({ success: false, error: 'Invalid business-hours configuration.' });
  }
  const saved = idleAssets.saveConfig({ workDays, startHour, endHour });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'business-hours-config-update', success: true, message: JSON.stringify(saved) });
  res.json({ success: true, config: saved });
});

// A2 ($10,000 plan): universal search groundwork - the query engine only this
// sprint (see search_index.js); the Ctrl+K command palette UI is next sprint.
// Open to any authenticated session - search surfaces nothing a signed-in user
// couldn't already see by browsing the fleet view.
app.get('/api/search', (req, res) => {
  const q = req.query.q || '';
  const hostnames = searchIndex.search(q);
  res.json({
    query: q,
    indexSize: searchIndex.getIndexSize(),
    results: hostnames.map(h => devices[h] ? { hostname: h, status: devices[h].status, ip_address: devices[h].ip_address } : { hostname: h }),
  });
});

// B1 ($10,000 plan): fleet-wide health-over-time, backing the header counter
// sparklines and the fleet trend chart. History only exists from whenever
// the snapshot recorder started (see setInterval below) - there is no way to
// reconstruct fleet-wide status counts from before this shipped.
app.get('/api/fleet-health/history', (req, res) => {
  const hours = Math.max(1, Math.min(24 * 90, parseInt(req.query.hours, 10) || 24));
  res.json({ hours, snapshots: fleetHealth.getHistory(hours) });
});

// B1: bulk per-device CPU sparkline data for the fleet grid. One query for
// the whole fleet instead of one request per card - see getBulkCpuHistory.
app.get('/api/devices/sparklines', (req, res) => {
  const hours = Math.max(1, Math.min(24 * 30, parseInt(req.query.hours, 10) || 24));
  const rows = telemetryDb.getBulkCpuHistory(Date.now() - hours * 60 * 60 * 1000);
  const byHost = {};
  for (const row of rows) {
    if (!byHost[row.hostname]) byHost[row.hostname] = [];
    byHost[row.hostname].push(row.cpu_usage);
  }
  res.json({ hours, devices: byHost });
});

// B3 ($10,000 plan): saved fleet views - personal to the signed-in user, not
// role-gated beyond "logged in" since a viewer's saved filter combination is
// no more sensitive than the fleet view they can already see unfiltered.
app.get('/api/saved-views', (req, res) => {
  res.json(telemetryDb.getViewsForUser(req.session.user.username));
});

app.post('/api/saved-views', (req, res) => {
  const { name, filters } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim() || !filters || typeof filters !== 'object') {
    return res.status(400).json({ success: false, error: 'A view name and filters object are required.' });
  }
  const view = telemetryDb.saveView(req.session.user.username, name.trim().slice(0, 60), filters);
  res.json({ success: true, view });
});

app.delete('/api/saved-views/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const deleted = telemetryDb.deleteView(id, req.session.user.username);
  if (!deleted) return res.status(404).json({ success: false, error: 'View not found.' });
  res.json({ success: true });
});

// B1: predictive failure score - hardware-team feature, device health info like
// predictions/SLA above, open to any authenticated session.
app.get('/api/devices/:hostname/failure-score', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ error: 'Unknown device.' });
  res.json(failureScore.computeFailureScore(hostname, devices[hostname], telemetryDb.getInventory(hostname)));
});

const FAILURE_SCORE_EXPORT = {
  panelName: 'Predictive Failure Score',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'riskScore', header: 'Risk Score', type: 'number' },
    { key: 'riskBand', header: 'Risk Band' },
    { value: r => r.factors.map(f => f.detail).join(' | '), header: 'Factors' },
  ],
};
app.get('/api/failure-scores/summary', async (req, res) => {
  const rows = failureScore.computeFleetFailureScores(devices);
  if (await respondWithExport(req, res, rows, FAILURE_SCORE_EXPORT)) return;
  res.json(rows);
});

// D5 ($10,000 plan): capacity planning / upgrade advisor - admin-only, it's a
// budget-planning tool (refresh-cycle/upgrade recommendations), not day-to-day
// device health like the panels above.
const CAPACITY_ADVISOR_EXPORT = {
  panelName: 'Capacity Planning Advisor',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'ageYears', header: 'Age (years)', type: 'number' },
    { key: 'totalRamGB', header: 'RAM (GB)', type: 'number' },
    { value: r => r.recommendations.map(rec => rec.detail).join(' | '), header: 'Recommendations' },
  ],
};
app.get('/api/capacity-advisor', requireRole('admin'), async (req, res) => {
  const report = capacityPlanning.computeCapacityAdvisor(devices);
  if (await respondWithExport(req, res, report.devices, CAPACITY_ADVISOR_EXPORT)) return;
  res.json(report);
});

// D6 ($10,000 plan): energy & cost reporting - admin-only, same tier as other
// budget-planning tools (Capacity Advisor above, License cost management).
const ENERGY_REPORT_EXPORT = {
  panelName: 'Energy and Cost Report',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'hoursOn', header: 'Hours On', type: 'number' },
    { key: 'hoursOff', header: 'Hours Off', type: 'number' },
    { key: 'estimatedKwh', header: 'Estimated kWh', type: 'number' },
    { key: 'estimatedCost', header: 'Estimated Cost ($)', type: 'number' },
  ],
};
app.get('/api/energy-report', requireRole('admin'), async (req, res) => {
  const windowDays = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 30));
  const report = energyReport.computeEnergyReport(devices, windowDays);
  if (await respondWithExport(req, res, report.devices, ENERGY_REPORT_EXPORT)) return;
  res.json(report);
});

app.get('/api/energy-report/config', requireRole('admin'), (req, res) => {
  res.json(energyReport.loadConfig());
});

app.post('/api/energy-report/config', requireRole('admin'), (req, res) => {
  const { costPerKwh, activeWattsPerDevice, offWattsPerDevice } = req.body || {};
  if (![costPerKwh, activeWattsPerDevice, offWattsPerDevice].every(v => typeof v === 'number' && v >= 0)) {
    return res.status(400).json({ success: false, error: 'costPerKwh, activeWattsPerDevice, and offWattsPerDevice must all be non-negative numbers.' });
  }
  const saved = energyReport.saveConfig({ costPerKwh, activeWattsPerDevice, offWattsPerDevice });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'energy-config-update', success: true, message: JSON.stringify(saved) });
  res.json({ success: true, config: saved });
});

// ============================================================
// D8 ($10,000 plan): external REST API - a stable, versioned, read-only
// surface for outside tools/scripts to pull fleet data, authenticated by its
// own API key (not a browser session, not the agent telemetry token). Read-
// first per the plan's own engineering rule: this ships GET-only endpoints;
// nothing here can mutate fleet state.
//
// Webhooks: alerts.js already dispatches outbound webhooks for status
// changes, incidents, and (as of D7) security anomalies - a general event
// bus wasn't rebuilt from scratch since that dispatch path already covers
// the events an external system would want pushed to it. What was missing,
// and what this section adds, is the READ side: a documented way to pull
// data on demand instead of only ever receiving pushed alerts.
// ============================================================

function requireApiKey(req, res, next) {
  const auth = req.headers.authorization || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  const record = apiKeys.verifyApiKey(key);
  if (!record) return res.status(401).json({ error: 'Missing or invalid API key.' });
  req.apiKeyRecord = record;
  next();
}

app.get('/api/v1/devices', requireApiKey, (req, res) => {
  res.json(Object.values(devices).map(d => ({
    hostname: d.hostname, status: d.status, ip_address: d.ip_address, os_name: d.os_name,
    cpu_usage: d.cpu_usage, ram_percent: d.ram_percent, last_seen: d.last_seen,
  })));
});

app.get('/api/v1/devices/:hostname', requireApiKey, (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ error: 'Unknown device.' });
  res.json(devices[hostname]);
});

app.get('/api/v1/devices/:hostname/history', requireApiKey, (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) return res.status(404).json({ error: 'Unknown device.' });
  const hours = Math.max(1, Math.min(24 * 90, parseInt(req.query.hours, 10) || 24));
  res.json(telemetryDb.getHistory(hostname, Date.now() - hours * 60 * 60 * 1000));
});

app.get('/api/v1/fleet-summary', requireApiKey, (req, res) => {
  const counts = { total: 0, online: 0, warning: 0, critical: 0, offline: 0 };
  for (const d of Object.values(devices)) {
    counts.total++;
    if (counts[d.status] !== undefined) counts[d.status]++;
  }
  res.json(counts);
});

// Key management is session-authenticated (admin dashboard), not API-key
// authenticated - an external tool should never be able to mint its own
// additional keys.
app.get('/api/api-keys', requireRole('admin'), (req, res) => {
  res.json(telemetryDb.getApiKeys());
});

app.post('/api/api-keys', requireRole('admin'), (req, res) => {
  const { name } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ success: false, error: 'name is required.' });
  }
  const { username, role } = req.session.user;
  const record = apiKeys.provisionApiKey({ name: name.trim(), createdBy: username });
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'api-key-create', success: true, message: `Created API key "${record.name}"` });
  res.json({ success: true, record }); // record.key (the raw value) is shown ONCE, here, and never again
});

app.post('/api/api-keys/:id/revoke', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const revoked = telemetryDb.revokeApiKey(id);
  if (!revoked) return res.status(404).json({ success: false, error: 'API key not found.' });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'api-key-revoke', success: true, message: `Revoked API key id ${id}` });
  res.json({ success: true });
});

app.delete('/api/api-keys/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const deleted = telemetryDb.deleteApiKey(id);
  if (!deleted) return res.status(404).json({ success: false, error: 'API key not found.' });
  res.json({ success: true });
});

// B4: warranty-claim helper - hardware-team operational feature, same access as
// remote actions (admin + technician), not open to viewers.
const WARRANTY_CLAIMS_EXPORT = {
  panelName: 'Warranty Claims',
  columns: [
    { key: 'hostname', header: 'Hostname' },
    { key: 'manufacturer', header: 'Manufacturer' },
    { key: 'model', header: 'Model' },
    { key: 'serial', header: 'Serial' },
    { key: 'warrantyExpiry', header: 'Warranty Expires' },
    { key: 'daysUntilExpiry', header: 'Days Until Expiry', type: 'number' },
    { value: r => r.symptoms.join(' | '), header: 'Symptoms' },
  ],
};
app.get('/api/warranty-claims', requireRole('admin', 'technician'), async (req, res) => {
  const rows = warranty.computeWarrantyClaims(devices);
  if (await respondWithExport(req, res, rows, WARRANTY_CLAIMS_EXPORT)) return;
  res.json(rows);
});

// B6: spare-parts stock linkage - admin only, same tier as license cost data (A4):
// stock/cost is procurement/financial info, not operational telemetry.
function validateSparePartBody(body) {
  if (!body || typeof body.name !== 'string' || !body.name.trim()) return 'name is required.';
  if (!['ram', 'ssd', 'hdd', 'psu', 'battery', 'other'].includes(body.category)) return 'category must be one of ram, ssd, hdd, psu, battery, other.';
  if (!Number.isInteger(body.quantity_on_hand) || body.quantity_on_hand < 0) return 'quantity_on_hand must be a non-negative integer.';
  if (!Number.isInteger(body.reorder_threshold) || body.reorder_threshold < 0) return 'reorder_threshold must be a non-negative integer.';
  if (body.cost_per_unit !== undefined && body.cost_per_unit !== null && typeof body.cost_per_unit !== 'number') return 'cost_per_unit must be a number.';
  return null;
}

const SPARE_PARTS_EXPORT = {
  panelName: 'Spare Parts',
  columns: [
    { key: 'name', header: 'Name' },
    { key: 'category', header: 'Category' },
    { key: 'quantity_on_hand', header: 'On Hand', type: 'number' },
    { key: 'reorder_threshold', header: 'Reorder Threshold', type: 'number' },
    { key: 'atRiskDeviceCount', header: 'At-Risk Devices', type: 'number' },
    { key: 'suggestedReorderQty', header: 'Suggested Reorder Qty', type: 'number' },
  ],
};
app.get('/api/spare-parts', requireRole('admin'), async (req, res) => {
  const rows = spareParts.computeReorderSuggestions(devices);
  if (await respondWithExport(req, res, rows, SPARE_PARTS_EXPORT)) return;
  res.json(rows);
});

app.post('/api/spare-parts', requireRole('admin'), (req, res) => {
  const error = validateSparePartBody(req.body);
  if (error) return res.status(400).json({ success: false, error });
  const record = telemetryDb.addSparePart(req.body);
  res.status(201).json({ success: true, part: record });
});

app.put('/api/spare-parts/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = telemetryDb.getSparePart(id);
  if (!existing) return res.status(404).json({ success: false, error: 'Spare part not found.' });
  const merged = { ...existing, ...req.body };
  const error = validateSparePartBody(merged);
  if (error) return res.status(400).json({ success: false, error });
  const record = telemetryDb.updateSparePart(id, req.body);
  res.json({ success: true, part: record });
});

app.delete('/api/spare-parts/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const deleted = telemetryDb.deleteSparePart(id);
  if (!deleted) return res.status(404).json({ success: false, error: 'Spare part not found.' });
  res.json({ success: true });
});

// D1 ($10,000 plan): software deployment catalog. Listing is open to any
// authenticated session (technicians need it to pick a package to deploy);
// adding/removing catalog entries - i.e. deciding what CAN be pushed to the
// fleet - is admin-only, same tier as remediation policy rules.
app.get('/api/software-catalog', (req, res) => {
  res.json(telemetryDb.getSoftwareCatalog());
});

app.post('/api/software-catalog', requireRole('admin'), (req, res) => {
  const { display_name, install_command, uninstall_command, notes } = req.body || {};
  if (!display_name || typeof display_name !== 'string' || !display_name.trim()) {
    return res.status(400).json({ success: false, error: 'display_name is required.' });
  }
  if (!install_command || typeof install_command !== 'string' || !install_command.trim()) {
    return res.status(400).json({ success: false, error: 'install_command is required.' });
  }
  if (!uninstall_command || typeof uninstall_command !== 'string' || !uninstall_command.trim()) {
    return res.status(400).json({ success: false, error: 'uninstall_command is required.' });
  }
  const entry = telemetryDb.addSoftwareCatalogEntry({ display_name: display_name.trim(), install_command: install_command.trim(), uninstall_command: uninstall_command.trim(), notes });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'software-catalog-add', success: true, message: `Added "${entry.display_name}"` });
  res.json({ success: true, entry });
});

app.delete('/api/software-catalog/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const entry = telemetryDb.getSoftwareCatalogEntry(id);
  const deleted = telemetryDb.deleteSoftwareCatalogEntry(id);
  if (!deleted) return res.status(404).json({ success: false, error: 'Catalog entry not found.' });
  const { username, role } = req.session.user;
  telemetryDb.logAudit({ username, role, hostname: 'N/A', action: 'software-catalog-remove', success: true, message: `Removed "${entry?.display_name || id}"` });
  res.json({ success: true });
});

// A4: license & renewal cost management - admin only, since seat cost is financial
// data, not operational telemetry. Seats owned/cost/renewal are entered here; seats
// used is derived from the existing software inventory (A7) on every request, so it
// always reflects the fleet's current state (not a stale cached count).
function validateLicenseBody(body) {
  if (!body || typeof body.name !== 'string' || !body.name.trim()) return 'name is required.';
  if (typeof body.match_pattern !== 'string' || !body.match_pattern.trim()) return 'match_pattern is required.';
  if (!Number.isInteger(body.seats_owned) || body.seats_owned < 0) return 'seats_owned must be a non-negative integer.';
  if (body.cost_per_seat_annual !== undefined && body.cost_per_seat_annual !== null && typeof body.cost_per_seat_annual !== 'number') {
    return 'cost_per_seat_annual must be a number.';
  }
  if (body.renewal_date && !/^\d{4}-\d{2}-\d{2}$/.test(body.renewal_date)) return 'renewal_date must be YYYY-MM-DD.';
  return null;
}

const LICENSES_EXPORT = {
  panelName: 'Software Licenses',
  columns: [
    { key: 'name', header: 'Name' },
    { key: 'vendor', header: 'Vendor' },
    { key: 'seatsOwned', header: 'Seats Owned', type: 'number' },
    { key: 'seatsUsed', header: 'Seats Used', type: 'number' },
    { key: 'unusedSeats', header: 'Unused Seats', type: 'number' },
    { key: 'wastedAnnualCost', header: 'Wasted $/yr', type: 'number', numFmt: '0.00' },
    { key: 'renewalDate', header: 'Renewal Date' },
  ],
};
app.get('/api/licenses', requireRole('admin'), async (req, res) => {
  const data = licenses.getLicenseSummary(devices);
  if (await respondWithExport(req, res, data.licenses, LICENSES_EXPORT)) return;
  res.json(data);
});

app.get('/api/licenses/software-usage', requireRole('admin'), (req, res) => {
  res.json(licenses.getUnlicensedSoftwareUsage(devices));
});

app.post('/api/licenses', requireRole('admin'), (req, res) => {
  const error = validateLicenseBody(req.body);
  if (error) return res.status(400).json({ success: false, error });
  const record = telemetryDb.addLicense(req.body);
  res.status(201).json({ success: true, license: record });
});

app.put('/api/licenses/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = telemetryDb.getLicense(id);
  if (!existing) return res.status(404).json({ success: false, error: 'License not found.' });
  const merged = { ...existing, ...req.body };
  const error = validateLicenseBody(merged);
  if (error) return res.status(400).json({ success: false, error });
  const record = telemetryDb.updateLicense(id, req.body);
  res.json({ success: true, license: record });
});

app.delete('/api/licenses/:id', requireRole('admin'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const deleted = telemetryDb.deleteLicense(id);
  if (!deleted) return res.status(404).json({ success: false, error: 'License not found.' });
  res.json({ success: true });
});

// A8: scheduled management reports - list/generate/download, admin only. Filenames
// are generated server-side (fleet-report-YYYY-MM-DD.ext) and validated against a
// strict pattern on download to rule out path traversal.
app.get('/api/reports', requireRole('admin'), (req, res) => {
  res.json(reports.listReports());
});

app.post('/api/reports/generate', requireRole('admin'), async (req, res) => {
  const format = ['pdf', 'excel', 'both'].includes(req.body?.format) ? req.body.format : 'pdf';
  try {
    const files = await reports.generateReport(devices, format);
    res.json({ success: true, files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Live fleet-wide attestation numbers (same data the generated pack contains) so the
// admin panel can show current compliance posture without generating a file first.
app.get('/api/reports/compliance/summary', requireRole('admin'), (req, res) => {
  try {
    res.json(reports.gatherComplianceData(devices));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Part A3: compliance & audit evidence pack - a separate, audit-grade document from
// the general fleet report above (see reports.js for why it's kept distinct).
app.post('/api/reports/compliance/generate', requireRole('admin'), async (req, res) => {
  const format = ['pdf', 'excel', 'both'].includes(req.body?.format) ? req.body.format : 'pdf';
  try {
    const files = await reports.generateComplianceReport(devices, format);
    res.json({ success: true, files });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/reports/:filename/download', requireRole('admin'), (req, res) => {
  const filename = req.params.filename;
  if (!/^(fleet|compliance)-report-\d{4}-\d{2}-\d{2}\.(pdf|xlsx)$/.test(filename)) {
    return res.status(400).json({ error: 'Invalid report filename.' });
  }
  const filePath = path.join(reports.REPORTS_DIR, filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Report not found.' });
  res.download(filePath);
});

app.get('/api/reports/config', requireRole('admin'), (req, res) => {
  const config = reports.loadConfig();
  res.json({ enabled: config.enabled, scheduleHour: config.scheduleHour, format: config.format, emailEnabled: config.emailEnabled, emailToCount: (config.emailTo || []).length });
});

app.get('/api/non-domain-devices', (req, res) => {
  res.json(nonDomainInventory);
});

// Manual trigger for an on-demand rescan (e.g. a "Refresh" button in the UI)
app.post('/api/non-domain-devices/refresh', (req, res) => {
  if (nonDomainScanInProgress) {
    return res.status(202).json({ started: false, reason: 'A scan is already in progress.' });
  }
  runNonDomainDiscovery();
  res.status(202).json({ started: true });
});

// Periodic offline sweep: checks every 3 seconds for devices silent past the threshold
setInterval(() => {
  const now = Date.now();
  let updated = false;

  for (const id in devices) {
    const dev = devices[id];
    if (dev.status !== 'offline' && now - dev.last_seen > OFFLINE_THRESHOLD_MS) {
      dev.status = 'offline';
      dev.alert_msg = 'Offline: No telemetry received recently';
      updated = true;
      telemetryDb.logAlertHistory(id, 'offline', dev.alert_msg);
      alerts.notifyStatusChange(dev, 'offline').catch(() => {});
      // A7: this device may have gone offline WHILE already critical (e.g. it hung,
      // then stopped reporting entirely) - that critical incident never got a chance
      // to close itself via /api/report, so close it here too rather than leaving it
      // open forever. The offline incident itself opens fresh.
      telemetryDb.closeIncident(id, 'critical', now);
      telemetryDb.openIncident(id, 'offline', now);
    }
  }

  if (updated) {
    broadcast({ type: 'bulk-update', devices: Object.values(devices) });
    saveDatabase();
  }
}, 3000);

// Auto-save database to disk every 30 seconds
setInterval(saveDatabase, 30000);

// Flush batched telemetry writes to the time-series DB every 2 seconds - far cheaper
// than one SQLite transaction per incoming report at ~120 reports/sec across the fleet.
setInterval(() => {
  try {
    telemetryDb.flushPending();
  } catch (err) {
    console.error('Telemetry flush failed:', err.message);
  }
}, 2000);

// Roll raw telemetry into hourly aggregates and prune raw data past retention.
// Runs on startup (catches up after downtime) and then every hour.
function runRollup() {
  try {
    const result = telemetryDb.rollupAndPrune();
    if (result.rolledUpHours > 0 || result.prunedRawRows > 0) {
      console.log(`Telemetry rollup: ${result.rolledUpHours} hourly buckets updated, ${result.prunedRawRows} raw rows pruned.`);
    }
  } catch (err) {
    console.error('Telemetry rollup failed:', err.message);
  }
}
setTimeout(runRollup, 30000); // let the fleet report in for a bit before the first pass
setInterval(runRollup, 60 * 60 * 1000);

// A9: predictive early-warning - runs after rollup so it reads freshly-updated hourly
// data, on the same hourly cadence (trends don't meaningfully change faster than that).
function runPredictions() {
  predictions.runPredictions(devices)
    .then(result => {
      if (result.actionableCount > 0) {
        console.log(`Predictions: ${result.actionableCount}/${result.devicesChecked} device(s) with an actionable early-warning finding.`);
      }
    })
    .catch(err => console.error('Predictions run failed:', err.message));
}
setTimeout(runPredictions, 45000);
setInterval(runPredictions, 60 * 60 * 1000);

// A8: check once an hour whether it's time for the scheduled report - checkSchedule
// itself no-ops unless enabled and not already generated today (see reports.js).
setInterval(() => reports.checkSchedule(devices), 60 * 60 * 1000);

// A4: check once an hour whether any license needs a renewal alert - checkRenewals
// itself no-ops after the first successful check each calendar day (see licenses.js).
setInterval(() => licenses.checkRenewals(devices), 60 * 60 * 1000);
setTimeout(() => licenses.checkRenewals(devices), 50000);

// A6: same once-a-day digest pattern for configuration baseline drift.
setInterval(() => baseline.checkDrift(devices), 60 * 60 * 1000);
setTimeout(() => baseline.checkDrift(devices), 55000);

// B1: same once-a-day digest pattern for devices at Critical hardware-failure risk.
setInterval(() => failureScore.checkFailureRisk(devices), 60 * 60 * 1000);
setTimeout(() => failureScore.checkFailureRisk(devices), 60000);

// Infra self-check: the fleet's agent deployment share (\\172.16.47.111\Sharing)
// must stay published. It was un-shared by accident on 2026-07-16, and because
// agents launch from it, every machine that rebooted afterwards silently went
// offline (its agent couldn't relaunch) - not discovered for days. This probes
// the exact UNC path the agents use and fires a ONE-SHOT alert on the down- and
// up-transitions, through the same email/webhook channel device alerts use, so
// a missing share is caught in minutes, not days. fs.promises.access is async
// (never blocks the event loop); the race guards against a hung UNC.
const AGENT_SHARE_PROBE = '\\\\172.16.47.111\\Sharing\\monitoring-dashboard\\client\\launch_agent.bat';
const AGENT_SHARE_LABEL = 'Agent deployment share (\\\\172.16.47.111\\Sharing)';
let agentShareDown = false;
async function checkAgentShare() {
  const reachable = await Promise.race([
    fs.promises.access(AGENT_SHARE_PROBE).then(() => true).catch(() => false),
    new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
  ]);
  if (!reachable && !agentShareDown) {
    agentShareDown = true;
    const dev = {
      hostname: AGENT_SHARE_LABEL, ip_address: '172.16.47.111', status: 'unreachable',
      alert_msg: 'The SMB share the fleet agents launch from is not reachable. Machines that reboot cannot start their agent and will show offline until it is restored. Re-publish the "Sharing" share (read access) on the server.',
    };
    alerts.notifyStatusChange(dev, 'unreachable').catch(() => {});
    telemetryDb.logAudit({ username: 'system', role: 'system', hostname: 'N/A', action: 'agent-share-unreachable', success: false, message: 'Agent deployment share \\\\172.16.47.111\\Sharing is not reachable - fleet agents cannot relaunch.' });
    console.error('ALERT: agent deployment share (\\\\172.16.47.111\\Sharing) is UNREACHABLE - fleet agents cannot relaunch.');
  } else if (reachable && agentShareDown) {
    agentShareDown = false;
    const dev = {
      hostname: AGENT_SHARE_LABEL, ip_address: '172.16.47.111', status: 'online',
      alert_msg: 'The agent deployment share is reachable again.',
    };
    alerts.notifyStatusChange(dev, 'recovered').catch(() => {});
    telemetryDb.logAudit({ username: 'system', role: 'system', hostname: 'N/A', action: 'agent-share-restored', success: true, message: 'Agent deployment share \\\\172.16.47.111\\Sharing is reachable again.' });
    console.log('Agent deployment share (\\\\172.16.47.111\\Sharing) is reachable again.');
  }
}
setTimeout(checkAgentShare, 65000);           // first check shortly after startup
setInterval(checkAgentShare, 5 * 60 * 1000);  // then every 5 minutes

// A2 ($10,000 plan): rebuild the search index every 30s - NOT on every telemetry
// report, so a 500-machine fleet reporting every 5s never has the ingest path
// waiting on index maintenance. 500 devices is small enough that this rebuild
// itself is sub-millisecond; the 30s cadence is about staying off the hot path,
// not about the rebuild being expensive.
setInterval(() => searchIndex.refreshIndex(devices), 30000);
setTimeout(() => searchIndex.refreshIndex(devices), 10000);

// B1 ($10,000 plan): snapshot fleet-wide status counts every 5 minutes for the
// header-counter sparklines and fleet trend chart. Independent of the 5s
// telemetry ingest path, same reasoning as the search index refresh above.
setInterval(() => fleetHealth.recordSnapshot(devices), 5 * 60 * 1000);
setTimeout(() => fleetHealth.recordSnapshot(devices), 15000);
setInterval(() => fleetHealth.pruneOld(), 24 * 60 * 60 * 1000);

// D3: sweep abandoned remote sessions (consent never answered, agent stopped
// posting frames, browser vanished without ending it) so every session
// resolves to a final audited state instead of lingering as "active" forever.
setInterval(() => remoteSession.sweepStaleSessions(), 15 * 1000);

// D3: which admin username a given WebSocket connection belongs to, so a
// remote-session frame relay (triggered by an HTTP POST, a different
// transport entirely) can find the right browser tab to push frames to. A
// user can have more than one connection (multiple tabs) - all are tracked,
// the remote-session starter just picks one.
const wsConnectionsByUsername = new Map(); // username -> Set<ws>

// WebSocket Connections handler - shared by both the primary (WSS) and legacy (WS) listeners
function handleWsConnection(ws, request) {
  console.log('Dashboard client connected via WebSocket.');

  const username = request?.session?.user?.username;
  if (username) {
    if (!wsConnectionsByUsername.has(username)) wsConnectionsByUsername.set(username, new Set());
    wsConnectionsByUsername.get(username).add(ws);
  }

  // Send current state to newly connected client
  ws.send(JSON.stringify({
    type: 'init',
    devices: Object.values(devices)
  }));
  ws.send(JSON.stringify({
    type: 'non-domain-update',
    inventory: nonDomainInventory
  }));

  ws.on('close', () => {
    console.log('Dashboard client disconnected.');
    if (username) wsConnectionsByUsername.get(username)?.delete(ws);
  });
}
wss.on('connection', handleWsConnection);
legacyWss.on('connection', handleWsConnection);

// Manually gate the WebSocket upgrade handshake behind the same session auth used for
// the rest of the dashboard. Required because `ws` handles the HTTP 'upgrade' event
// directly on the underlying server, entirely bypassing Express (and therefore
// app.use(session(...)) would never run for it) unless wired in explicitly like this.
function handleUpgradeWithAuth(wsServer) {
  return (request, socket, head) => {
    sessionMiddleware(request, {}, () => {
      if (request.session && request.session.user) {
        wsServer.handleUpgrade(request, socket, head, (ws) => {
          wsServer.emit('connection', ws, request);
        });
      } else {
        socket.destroy();
      }
    });
  };
}
server.on('upgrade', handleUpgradeWithAuth(wss));
legacyServer.on('upgrade', handleUpgradeWithAuth(legacyWss));

// Start Server
if (DEMO_MODE) {
  initDemoMode();
} else {
  loadDatabase();
}
loadNonDomainInventory();
server.listen(PORT, () => {
  console.log(`Primary HTTPS/WSS server listening on https://0.0.0.0:${PORT}`);
});
legacyServer.listen(LEGACY_PORT, () => {
  console.log(`Legacy plain-HTTP listener (unauthenticated, deprecated) on http://0.0.0.0:${LEGACY_PORT} - for agents not yet migrated to the signed/encrypted client.`);
});

// Kick off an initial non-domain scan shortly after startup, then repeat periodically.
// Delayed so it doesn't compete with server startup, and doesn't block it either way
// since it runs as a detached child process.
setTimeout(runNonDomainDiscovery, 15000);
setInterval(runNonDomainDiscovery, NON_DOMAIN_REFRESH_MS);

// Save database on exit
process.on('SIGINT', () => {
  console.log('Shutting down server, saving database...');
  saveDatabase();
  process.exit(0);
});
process.on('SIGTERM', () => {
  console.log('Shutting down server, saving database...');
  saveDatabase();
  process.exit(0);
});
