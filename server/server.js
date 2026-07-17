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
const DB_FILE = path.join(__dirname, 'devices_db.json');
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
const PUBLIC_PATHS = new Set(['/login.html', '/login.js', '/style.css', '/favicon.ico', '/api/login', '/api/report', '/api/report-extended']);

function requireSession(req, res, next) {
  if (PUBLIC_PATHS.has(req.path)) return next();
  if (req.session && req.session.user) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Not authenticated. Please log in.' });
  }
  return res.redirect('/login.html');
}
app.use(requireSession);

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
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(devices, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save database file.', err);
  }
}

// Evaluate device status and potential problems
function evaluateStatus(device) {
  let status = 'online';
  let alerts = [];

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

  // Preserve offline status logic separately (handled by heartbeat sweep)
  device.status = status;
  device.alert_msg = alerts.join(' | ');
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
function requireAgentToken(req, res, next) {
  if (!req.secure) return next(); // legacy path, unauthenticated during migration
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (token !== API_TOKEN) {
    return res.status(401).json({ error: 'Missing or invalid authentication token.' });
  }
  next();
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
    wifi_ssid: payload.wifi_ssid || '',
    wifi_channel: payload.wifi_channel !== undefined ? payload.wifi_channel : null,
    wifi_band: payload.wifi_band || '',
    whea_ram_errors: payload.whea_ram_errors !== undefined ? payload.whea_ram_errors : 0,
    disk_info: payload.disk_info || [],
    last_seen: Date.now()
  };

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

  // Broadcast update to WebSocket clients
  broadcast({
    type: isNew ? 'new-device' : 'update',
    device: device
  });

  res.status(200).json({ success: true, status: device.status });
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
    telemetryDb.saveInventory(hostname, payload);
    res.status(200).json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to store inventory: ' + err.message });
  }
});

app.get('/api/devices', (req, res) => {
  res.json(Object.values(devices));
});

app.get('/api/devices/:hostname/inventory', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  const inventory = telemetryDb.getInventory(hostname);
  if (!inventory) {
    return res.status(404).json({ error: 'No extended inventory reported yet for this device.' });
  }
  res.json(inventory);
});

app.get('/api/devices/:hostname/manual-fields', (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  res.json(telemetryDb.getManualFields(hostname));
});

app.post('/api/devices/:hostname/manual-fields', requireRole('admin', 'technician'), (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  const { purchase_date, warranty_expiry, notes } = req.body || {};
  telemetryDb.saveManualFields(hostname, { purchase_date, warranty_expiry, notes });
  res.json({ success: true });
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

// A10: remote actions (clear temp, kill process, run an approved maintenance script).
// Every invocation is audit-logged regardless of outcome. Params are validated here
// (defense in depth - remote_action.ps1 validates again before touching the target).
app.post('/api/devices/:hostname/actions', requireRole('admin', 'technician'), (req, res) => {
  const hostname = (req.params.hostname || '').toUpperCase();
  if (!devices[hostname]) {
    return res.status(404).json({ success: false, error: 'Unknown device - it must have reported telemetry at least once.' });
  }
  const { username, role } = req.session.user;
  const { action, param } = req.body || {};

  if (!['clear_temp', 'kill_process', 'run_script'].includes(action)) {
    return res.status(400).json({ success: false, error: 'Unknown action.' });
  }
  if (action === 'kill_process') {
    if (!param || typeof param !== 'string' || !/^[A-Za-z0-9_\-. ]{1,64}$/.test(param)) {
      return res.status(400).json({ success: false, error: 'Invalid process name.' });
    }
  }
  if (action === 'run_script') {
    if (!APPROVED_SCRIPT_KEYS.has(param)) {
      return res.status(400).json({ success: false, error: 'Unknown approved script.' });
    }
  }

  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', REMOTE_ACTION_SCRIPT, '-ComputerName', hostname, '-Action', action];
  if (param) args.push('-Param', param);

  execFile('powershell.exe', args, { timeout: 45 * 1000 }, (err, stdout, stderr) => {
    const output = (stdout || '').trim();
    const success = !err && output.startsWith('SUCCESS');
    telemetryDb.logAudit({ username, role, hostname, action, params: param ? { param } : undefined, success, message: output || stderr || err?.message });
    if (!success) {
      console.error(`Remote action '${action}' failed for ${hostname}:`, stderr || output || err?.message);
      return res.status(500).json({ success: false, error: output || stderr || 'Action failed.' });
    }
    res.json({ success: true, message: output });
  });
});

// Audit log viewer - admin only. ?hostname= filters to one device, ?limit= caps rows.
app.get('/api/audit-log', requireRole('admin'), (req, res) => {
  const hostname = req.query.hostname ? req.query.hostname.toUpperCase() : undefined;
  const limit = parseInt(req.query.limit, 10) || 200;
  res.json(telemetryDb.getAuditLog({ hostname, limit }));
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

app.get('/api/reports/:filename/download', requireRole('admin'), (req, res) => {
  const filename = req.params.filename;
  if (!/^fleet-report-\d{4}-\d{2}-\d{2}\.(pdf|xlsx)$/.test(filename)) {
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

// WebSocket Connections handler - shared by both the primary (WSS) and legacy (WS) listeners
function handleWsConnection(ws) {
  console.log('Dashboard client connected via WebSocket.');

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
loadDatabase();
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
