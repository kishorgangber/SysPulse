// ============================================================
// AeroFleet - Time-series telemetry storage
//
// Two-tier design per the build plan's scale warning: at a 5-second
// report interval across 600+ machines, raw storage alone would be
// ~10M+ rows/day. So:
//   - telemetry_raw   : full-resolution samples, short retention (7 days)
//   - telemetry_hourly: one row per device per hour (avg/max), long retention
// A background job rolls raw data into hourly buckets and prunes raw
// rows past the retention window. Writes are batched (not one INSERT
// per HTTP request) since SQLite's per-transaction fsync overhead makes
// ~120 individual writes/sec far slower than one batched transaction
// every couple of seconds.
// ============================================================

const Database = require('better-sqlite3');
const path = require('path');

// B6 ($10,000 plan): demo mode uses a fully separate database file, never the
// real telemetry_history.db - so a sales demo can never mix synthetic data
// into a real customer's history, and running demo mode on a machine that
// also has a real deployment on it can never contaminate that real data.
const DEMO_MODE = process.env.AEROFLEET_DEMO_MODE === 'true';
const DB_PATH = path.join(__dirname, DEMO_MODE ? 'telemetry_demo.db' : 'telemetry_history.db');
const RAW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days of full-resolution data

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS telemetry_raw (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hostname TEXT NOT NULL,
    ts INTEGER NOT NULL,
    cpu_usage REAL,
    ram_percent REAL,
    disk_percent REAL,
    wifi_signal INTEGER,
    status TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_raw_hostname_ts ON telemetry_raw(hostname, ts);
  CREATE INDEX IF NOT EXISTS idx_raw_ts ON telemetry_raw(ts);

  CREATE TABLE IF NOT EXISTS telemetry_hourly (
    hostname TEXT NOT NULL,
    hour_ts INTEGER NOT NULL,
    avg_cpu REAL, max_cpu REAL,
    avg_ram REAL, max_ram REAL,
    avg_disk REAL, max_disk REAL,
    min_wifi_signal INTEGER,
    sample_count INTEGER,
    PRIMARY KEY (hostname, hour_ts)
  );
  CREATE INDEX IF NOT EXISTS idx_hourly_hostname_ts ON telemetry_hourly(hostname, hour_ts);

  -- A9: WHEA memory-error trend needs history, not just "is it nonzero right now" -
  -- added via migration below since these tables already exist on the live DB.

  -- Phase 2: latest-snapshot extended inventory (hardware/security/software/patches).
  -- Slow-changing data, so this is a "latest known state" table (one row per device),
  -- not time-series - the agent overwrites it every few hours, not every 5 seconds.
  CREATE TABLE IF NOT EXISTS device_inventory (
    hostname TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );

  -- B5: warranty/purchase-date tracking. Manually entered via the dashboard since
  -- vendor API integration (Dell/HP/Lenovo) needs real API credentials we don't have.
  CREATE TABLE IF NOT EXISTS device_manual_fields (
    hostname TEXT PRIMARY KEY,
    purchase_date TEXT,
    warranty_expiry TEXT,
    notes TEXT
  );

  -- A10: every remote action taken from the dashboard (restart, clear temp, kill
  -- process, run an approved script), regardless of success/failure, so "who did
  -- what to which machine and when" is always answerable.
  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    username TEXT NOT NULL,
    role TEXT NOT NULL,
    hostname TEXT NOT NULL,
    action TEXT NOT NULL,
    params_json TEXT,
    success INTEGER NOT NULL,
    message TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
  CREATE INDEX IF NOT EXISTS idx_audit_hostname ON audit_log(hostname);

  -- A8/A9: a persisted incident feed - every status transition into critical/offline
  -- and every predictive early-warning that fires, so scheduled reports and history
  -- views have something to draw on beyond "whatever is true right now".
  CREATE TABLE IF NOT EXISTS alert_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    hostname TEXT NOT NULL,
    condition TEXT NOT NULL,
    message TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_alerthist_ts ON alert_history(ts);

  -- A9: latest predictive early-warning snapshot per device (disk-fill projection,
  -- RAM headroom trend, WHEA error trend). Recomputed hourly from stored history,
  -- so this is a "latest known state" table like device_inventory, not time-series.
  CREATE TABLE IF NOT EXISTS device_predictions (
    hostname TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    data_json TEXT NOT NULL
  );

  -- A4: software license records. Seats owned/cost/renewal date are business facts
  -- no agent can discover on its own - manually entered here, same reasoning as
  -- device_manual_fields above. match_pattern is matched (case-insensitive substring)
  -- against each device's installed-software inventory (already collected by A7) to
  -- derive seats USED, so this is one new small table, not new telemetry plumbing.
  CREATE TABLE IF NOT EXISTS software_licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    vendor TEXT,
    match_pattern TEXT NOT NULL,
    seats_owned INTEGER NOT NULL,
    cost_per_seat_annual REAL,
    renewal_date TEXT,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- A5: per-agent authentication tokens for multi-site/remote-worker machines. The
  -- existing fleet shares one bearer token (see API_TOKEN in server.js) - fine on a
  -- trusted LAN, but a single secret baked into every agent script means one leaked
  -- remote laptop compromises the whole fleet's telemetry channel with no way to
  -- revoke just that machine. New remote/site agents get their own token instead,
  -- bound to one hostname, individually revocable. Only the SHA-256 hash is stored -
  -- the raw token is shown once at creation time and never persisted or shown again.
  CREATE TABLE IF NOT EXISTS agent_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hostname TEXT NOT NULL UNIQUE,
    site TEXT,
    label TEXT,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked INTEGER NOT NULL DEFAULT 0
  );

  -- A7: SLA / uptime & reliability scoring. alert_history (below) only ever records
  -- the MOMENT a device enters a bad state, never when it recovers, so it can't
  -- answer "how long was it actually down" (needed for MTTR). This table tracks
  -- explicit incident start/end pairs instead - opened when a device enters
  -- critical/offline, closed when it leaves that state (see server.js).
  CREATE TABLE IF NOT EXISTS device_incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hostname TEXT NOT NULL,
    condition TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    duration_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_incidents_hostname ON device_incidents(hostname);
  CREATE INDEX IF NOT EXISTS idx_incidents_started ON device_incidents(started_at);

  -- B2: repair & maintenance log - what was fixed, when, by whom, and cost. Manually
  -- entered (no agent can know this), same reasoning as device_manual_fields. 'date'
  -- is when the WORK happened (can be backdated); 'logged_by' is the AeroFleet user
  -- who entered the record (audit trail); 'performed_by' is free text for who
  -- actually did the work, which may be a third-party vendor, not an AeroFleet user.
  CREATE TABLE IF NOT EXISTS maintenance_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hostname TEXT NOT NULL,
    date TEXT NOT NULL,
    description TEXT NOT NULL,
    performed_by TEXT,
    cost REAL,
    logged_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_maintenance_hostname ON maintenance_log(hostname);
  CREATE INDEX IF NOT EXISTS idx_maintenance_date ON maintenance_log(date);

  -- B6: spare-parts stock, so reorder suggestions (see spare_parts.js) can tie
  -- procurement to the failure trends B1's predictive failure score already
  -- computes. Stock levels/thresholds are business facts no agent can know -
  -- manually entered here, same reasoning as software_licenses above.
  CREATE TABLE IF NOT EXISTS spare_parts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    quantity_on_hand INTEGER NOT NULL,
    reorder_threshold INTEGER NOT NULL,
    cost_per_unit REAL,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- B3 ($10,000 plan): saved fleet views - a named snapshot of the filter/sort
  -- controls (status, problem category, search text, sort order, site) so a
  -- user can jump back to "my" view of the fleet instead of re-applying the
  -- same 4-5 dropdown/pill choices every session. Personal, not shared - scoped
  -- to the owning username, same as any other per-user preference.
  CREATE TABLE IF NOT EXISTS saved_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    name TEXT NOT NULL,
    filters_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_savedviews_username ON saved_views(username);

  -- D1 ($10,000 plan): software deployment catalog - an admin-curated list of
  -- installable packages, keyed by id. The dashboard (and remote_action.ps1 on
  -- the receiving end) only ever reference a package BY ID - the same
  -- "select from a fixed allowlist, never send free-text code" trust model
  -- Feature A10's approved-scripts already uses. install/uninstall_command are
  -- admin-authored (same trust level as remediation_config.json's policy
  -- rules), not attacker-reachable input.
  CREATE TABLE IF NOT EXISTS software_catalog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    display_name TEXT NOT NULL,
    install_command TEXT NOT NULL,
    uninstall_command TEXT NOT NULL,
    notes TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- D8 ($10,000 plan): external REST API keys - a separate credential from
  -- both user sessions (browser dashboard) and agent bearer tokens (telemetry
  -- ingestion). Same hash-at-rest, show-the-raw-value-once pattern as
  -- agent_tokens above.
  CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked INTEGER NOT NULL DEFAULT 0
  );

  -- D3: remote screen view/control sessions - a full audit trail is the whole
  -- point (this is the one feature in the project capable of covert use), so
  -- every session is recorded here regardless of outcome: requested, whether
  -- consent was given, when it actually ran, and who requested it.
  CREATE TABLE IF NOT EXISTS remote_sessions (
    id TEXT PRIMARY KEY,
    hostname TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    status TEXT NOT NULL,
    consent_given INTEGER,
    requested_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    frame_count INTEGER NOT NULL DEFAULT 0,
    end_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_remotesessions_hostname ON remote_sessions(hostname);
`);

// B6: demo mode regenerates its synthetic fleet from scratch on every
// restart (see demo_data.js) - clearing time-series tables here first stops
// telemetry_demo.db from accumulating duplicate backfilled rows across
// repeated restarts of a long-running sales demo.
if (DEMO_MODE) {
  db.exec('DELETE FROM telemetry_raw; DELETE FROM telemetry_hourly;');
}

// Migration: telemetry_raw/telemetry_hourly already exist on the live DB from Phase 1,
// so a new WHEA-error column (needed for A9's trend view) has to be added with ALTER
// TABLE rather than baked into the CREATE TABLE IF NOT EXISTS above. Guarded by
// checking pragma table_info so this is a no-op on a fresh DB or a re-run.
function columnExists(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column);
}
if (!columnExists('telemetry_raw', 'whea_ram_errors')) {
  db.exec('ALTER TABLE telemetry_raw ADD COLUMN whea_ram_errors INTEGER');
}
if (!columnExists('telemetry_hourly', 'max_whea_errors')) {
  db.exec('ALTER TABLE telemetry_hourly ADD COLUMN max_whea_errors INTEGER');
}
// A5: site grouping added to the existing manual-fields table (device_manual_fields
// already exists on the live DB from B5 without this column).
if (!columnExists('device_manual_fields', 'site')) {
  db.exec('ALTER TABLE device_manual_fields ADD COLUMN site TEXT');
}
// B3: physical location within a site - building/floor/block/desk, so the hardware
// team knows exactly where to go. No prior floor/block labelling existed anywhere
// in the codebase (confirmed before building this), so this is new, not an
// extension of earlier work.
for (const col of ['building', 'floor', 'block', 'desk']) {
  if (!columnExists('device_manual_fields', col)) {
    db.exec(`ALTER TABLE device_manual_fields ADD COLUMN ${col} TEXT`);
  }
}
// Department/team a machine belongs to (imported from the company inventory
// workbook, and editable in the drawer). Sits alongside the physical-location
// columns above rather than in a separate table for the same reasons.
if (!columnExists('device_manual_fields', 'department')) {
  db.exec('ALTER TABLE device_manual_fields ADD COLUMN department TEXT');
}
// B7: an optional physical asset-tag code (for orgs with existing asset stickers
// whose numbering doesn't match hostnames) - the QR/lookup flow can resolve by
// either this or the hostname itself.
if (!columnExists('device_manual_fields', 'asset_tag')) {
  db.exec('ALTER TABLE device_manual_fields ADD COLUMN asset_tag TEXT');
}

// Wi-Fi BSSID & Subnet location engine extensions (Data Safe)
for (const col of ['bssid', 'ssid']) {
  if (!columnExists('telemetry_raw', col)) {
    db.exec(`ALTER TABLE telemetry_raw ADD COLUMN ${col} TEXT`);
  }
  if (!columnExists('device_manual_fields', col)) {
    db.exec(`ALTER TABLE device_manual_fields ADD COLUMN ${col} TEXT`);
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS ap_location_map (
    bssid TEXT PRIMARY KEY,
    access_point_name TEXT,
    block_name TEXT NOT NULL,
    floor_level TEXT,
    discovered_date INTEGER NOT NULL,
    auto_mapped INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS subnet_location_map (
    subnet_prefix TEXT PRIMARY KEY,
    block_name TEXT NOT NULL,
    floor_level TEXT
  );

  CREATE TABLE IF NOT EXISTS location_movement_log (
    log_id INTEGER PRIMARY KEY AUTOINCREMENT,
    hostname TEXT NOT NULL,
    previous_block TEXT,
    new_block TEXT NOT NULL,
    detected_date INTEGER NOT NULL
  );
`);

try {
  const subnetCount = db.prepare('SELECT COUNT(*) AS c FROM subnet_location_map').get().c;
  if (subnetCount === 0) {
    const insertSubnet = db.prepare('INSERT OR IGNORE INTO subnet_location_map (subnet_prefix, block_name, floor_level) VALUES (?, ?, ?)');
    insertSubnet.run('172.16.32.', 'Block 1', 'Ground Floor');
    insertSubnet.run('172.16.33.', 'Block 2', 'First Floor');
    insertSubnet.run('172.16.34.', 'Block 3', 'Second Floor');
    insertSubnet.run('172.16.35.', 'Block 4', 'Third Floor');
    insertSubnet.run('172.16.37.', 'Block 5', 'Fourth Floor');
    insertSubnet.run('172.16.40.', 'Block B5', 'Fifth Floor');
    insertSubnet.run('192.168.100.', 'R&D', 'Tech Center');
  }
} catch (e) {}

const insertRawStmt = db.prepare(`
  INSERT INTO telemetry_raw (hostname, ts, cpu_usage, ram_percent, disk_percent, wifi_signal, status, whea_ram_errors)
  VALUES (@hostname, @ts, @cpu_usage, @ram_percent, @disk_percent, @wifi_signal, @status, @whea_ram_errors)
`);
const insertRawBatch = db.transaction((rows) => {
  for (const row of rows) insertRawStmt.run(row);
});

let pending = [];
function queueTelemetry(device) {
  const primaryDisk = (device.disk_info && device.disk_info[0]) ? device.disk_info[0].percent : null;
  pending.push({
    hostname: device.id,
    ts: device.last_seen,
    cpu_usage: device.cpu_usage ?? null,
    ram_percent: device.ram_percent ?? null,
    disk_percent: primaryDisk,
    wifi_signal: device.wifi_signal ?? null,
    status: device.status,
    whea_ram_errors: device.whea_ram_errors ?? null
  });
}

function flushPending() {
  if (pending.length === 0) return 0;
  const batch = pending;
  pending = [];
  insertRawBatch(batch);
  return batch.length;
}

// Rolls up any complete hour(s) of raw data older than the most recent hour into
// telemetry_hourly (upserting - safe to run repeatedly/on overlapping windows),
// then deletes raw rows past the retention window. Call periodically (hourly).
const upsertHourlyStmt = db.prepare(`
  INSERT INTO telemetry_hourly (hostname, hour_ts, avg_cpu, max_cpu, avg_ram, max_ram, avg_disk, max_disk, min_wifi_signal, sample_count, max_whea_errors)
  VALUES (@hostname, @hour_ts, @avg_cpu, @max_cpu, @avg_ram, @max_ram, @avg_disk, @max_disk, @min_wifi_signal, @sample_count, @max_whea_errors)
  ON CONFLICT(hostname, hour_ts) DO UPDATE SET
    avg_cpu=excluded.avg_cpu, max_cpu=excluded.max_cpu,
    avg_ram=excluded.avg_ram, max_ram=excluded.max_ram,
    avg_disk=excluded.avg_disk, max_disk=excluded.max_disk,
    min_wifi_signal=excluded.min_wifi_signal, sample_count=excluded.sample_count,
    max_whea_errors=excluded.max_whea_errors
`);

// Only the most recent few hours are re-aggregated each run, NOT the whole
// retention window. The upsert is idempotent per (hostname, hour_ts), so
// re-rolling the last few completed hours every hour keeps every bucket current
// without re-scanning all ~15M raw rows. Re-aggregating the entire window on
// every run was reading millions of rows synchronously (better-sqlite3 blocks
// the event loop), which froze telemetry ingestion AND the dashboard for
// minutes at a time - the "data isn't live" symptom.
const ROLLUP_LOOKBACK_MS = 3 * 60 * 60 * 1000; // re-roll the last 3 completed hours
const PRUNE_BATCH_MAX = 200000;                 // cap raw rows deleted per run so a backlog never blocks the loop

function rollupAndPrune(now = Date.now()) {
  const hourMs = 60 * 60 * 1000;
  const currentHourStart = Math.floor(now / hourMs) * hourMs;
  const since = currentHourStart - ROLLUP_LOOKBACK_MS;

  // Bounded window, served by idx_raw_ts - reads a few hours of rows, not the lot.
  const rows = db.prepare(`
    SELECT
      hostname,
      (ts / ${hourMs}) * ${hourMs} AS hour_ts,
      AVG(cpu_usage) AS avg_cpu, MAX(cpu_usage) AS max_cpu,
      AVG(ram_percent) AS avg_ram, MAX(ram_percent) AS max_ram,
      AVG(disk_percent) AS avg_disk, MAX(disk_percent) AS max_disk,
      MIN(wifi_signal) AS min_wifi_signal,
      COUNT(*) AS sample_count,
      MAX(whea_ram_errors) AS max_whea_errors
    FROM telemetry_raw
    WHERE ts >= ? AND ts < ?
    GROUP BY hostname, hour_ts
  `).all(since, currentHourStart);

  const upsertMany = db.transaction((rows) => {
    for (const r of rows) upsertHourlyStmt.run(r);
  });
  upsertMany(rows);

  // Bounded prune: only the oldest rows past retention, capped per run. Oldest
  // rows have the smallest id (monotonic with insertion time), so we check the
  // single oldest row first and skip entirely when nothing is stale.
  const cutoff = now - RAW_RETENTION_MS;
  let prunedRawRows = 0;
  const oldest = db.prepare('SELECT ts FROM telemetry_raw ORDER BY id ASC LIMIT 1').get();
  if (oldest && oldest.ts < cutoff) {
    const batch = db.prepare('SELECT id, ts FROM telemetry_raw ORDER BY id ASC LIMIT ?').all(PRUNE_BATCH_MAX);
    const stale = batch.filter(r => r.ts < cutoff);
    if (stale.length) {
      const maxStaleId = stale[stale.length - 1].id;
      prunedRawRows = db.prepare('DELETE FROM telemetry_raw WHERE id <= ? AND ts < ?').run(maxStaleId, cutoff).changes;
    }
  }

  return { rolledUpHours: rows.length, prunedRawRows };
}

// Query helper for the history API. Uses raw data for recent ranges (finer detail),
// falls back to hourly rollups for anything reaching further back than the raw
// retention window.
function getHistory(hostname, sinceMs) {
  const now = Date.now();
  const rawCutoff = now - RAW_RETENTION_MS;

  if (sinceMs >= rawCutoff) {
    return db.prepare(`
      SELECT ts, cpu_usage, ram_percent, disk_percent, wifi_signal, status
      FROM telemetry_raw
      WHERE hostname = ? AND ts >= ?
      ORDER BY ts ASC
    `).all(hostname, sinceMs).map(r => ({ ...r, resolution: 'raw' }));
  }

  return db.prepare(`
    SELECT hour_ts AS ts, avg_cpu AS cpu_usage, avg_ram AS ram_percent, avg_disk AS disk_percent, min_wifi_signal AS wifi_signal, sample_count
    FROM telemetry_hourly
    WHERE hostname = ? AND hour_ts >= ?
    ORDER BY hour_ts ASC
  `).all(hostname, sinceMs).map(r => ({ ...r, resolution: 'hourly' }));
}

// --- Phase 2: extended inventory (latest snapshot per device) ---
const upsertInventoryStmt = db.prepare(`
  INSERT INTO device_inventory (hostname, updated_at, data_json)
  VALUES (@hostname, @updated_at, @data_json)
  ON CONFLICT(hostname) DO UPDATE SET updated_at = excluded.updated_at, data_json = excluded.data_json
`);
function saveInventory(hostname, inventoryObj) {
  upsertInventoryStmt.run({
    hostname,
    updated_at: Date.now(),
    data_json: JSON.stringify(inventoryObj)
  });
}
function getInventory(hostname) {
  const row = db.prepare('SELECT updated_at, data_json FROM device_inventory WHERE hostname = ?').get(hostname);
  if (!row) return null;
  return { updated_at: row.updated_at, ...JSON.parse(row.data_json) };
}

// --- B5: manual warranty/purchase-date fields, A5: site grouping, B3: physical
// location, B7: asset tag ---
const upsertManualStmt = db.prepare(`
  INSERT INTO device_manual_fields (hostname, purchase_date, warranty_expiry, notes, site, building, floor, block, desk, asset_tag, department)
  VALUES (@hostname, @purchase_date, @warranty_expiry, @notes, @site, @building, @floor, @block, @desk, @asset_tag, @department)
  ON CONFLICT(hostname) DO UPDATE SET purchase_date = excluded.purchase_date, warranty_expiry = excluded.warranty_expiry,
    notes = excluded.notes, site = excluded.site, building = excluded.building, floor = excluded.floor, block = excluded.block,
    desk = excluded.desk, asset_tag = excluded.asset_tag, department = excluded.department
`);
// Merges with whatever's already stored rather than overwriting wholesale, so a
// caller that only wants to set e.g. 'site' or 'desk' (like the location editor)
// doesn't blank out an existing purchase_date/warranty_expiry/notes it never touched.
function saveManualFields(hostname, fields) {
  const existing = getManualFields(hostname);
  const merge = (key) => fields[key] !== undefined ? (fields[key] || null) : existing[key];
  upsertManualStmt.run({
    hostname,
    purchase_date: merge('purchase_date'),
    warranty_expiry: merge('warranty_expiry'),
    notes: merge('notes'),
    site: merge('site'),
    building: merge('building'),
    floor: merge('floor'),
    block: merge('block'),
    desk: merge('desk'),
    asset_tag: merge('asset_tag'),
    department: merge('department')
  });
}
function getManualFields(hostname) {
  return db.prepare('SELECT purchase_date, warranty_expiry, notes, site, building, floor, block, desk, asset_tag, department FROM device_manual_fields WHERE hostname = ?').get(hostname)
    || { purchase_date: null, warranty_expiry: null, notes: null, site: null, building: null, floor: null, block: null, desk: null, asset_tag: null, department: null };
}
// A5: every device's assigned site in one query, for the fleet view's site filter -
// far cheaper than N getManualFields() calls when all we need is the site column.
function getAllSites() {
  const rows = db.prepare("SELECT hostname, site FROM device_manual_fields WHERE site IS NOT NULL AND site != ''").all();
  return Object.fromEntries(rows.map(r => [r.hostname, r.site]));
}
// B3: every device's full physical location in one query, for the fleet-wide
// location map view - only rows with at least one location field actually set.
function getAllLocations() {
  return db.prepare(`
    SELECT hostname, site, building, floor, block, desk, department FROM device_manual_fields
    WHERE COALESCE(site, building, floor, block, desk, department) IS NOT NULL
    ORDER BY site, building, floor, block, desk
  `).all();
}
// B7: resolves either a hostname or an asset tag to the canonical hostname, for the
// QR/lookup flow - a scanned tag might be the org's own existing asset number, not
// the machine's hostname.
function findHostnameByAssetTag(assetTag) {
  const row = db.prepare('SELECT hostname FROM device_manual_fields WHERE asset_tag = ?').get(assetTag);
  return row ? row.hostname : null;
}

// --- A4: software license records ---
function getLicenses() {
  return db.prepare('SELECT * FROM software_licenses ORDER BY name COLLATE NOCASE').all();
}
function getLicense(id) {
  return db.prepare('SELECT * FROM software_licenses WHERE id = ?').get(id);
}
const insertLicenseStmt = db.prepare(`
  INSERT INTO software_licenses (name, vendor, match_pattern, seats_owned, cost_per_seat_annual, renewal_date, notes, created_at, updated_at)
  VALUES (@name, @vendor, @match_pattern, @seats_owned, @cost_per_seat_annual, @renewal_date, @notes, @created_at, @updated_at)
`);
function addLicense(fields) {
  const now = Date.now();
  const info = insertLicenseStmt.run({
    name: fields.name,
    vendor: fields.vendor || null,
    match_pattern: fields.match_pattern,
    seats_owned: fields.seats_owned,
    cost_per_seat_annual: fields.cost_per_seat_annual ?? null,
    renewal_date: fields.renewal_date || null,
    notes: fields.notes || null,
    created_at: now,
    updated_at: now
  });
  return getLicense(info.lastInsertRowid);
}
const updateLicenseStmt = db.prepare(`
  UPDATE software_licenses SET
    name = @name, vendor = @vendor, match_pattern = @match_pattern, seats_owned = @seats_owned,
    cost_per_seat_annual = @cost_per_seat_annual, renewal_date = @renewal_date, notes = @notes, updated_at = @updated_at
  WHERE id = @id
`);
function updateLicense(id, fields) {
  const existing = getLicense(id);
  if (!existing) return null;
  updateLicenseStmt.run({
    id,
    name: fields.name ?? existing.name,
    vendor: fields.vendor !== undefined ? fields.vendor : existing.vendor,
    match_pattern: fields.match_pattern ?? existing.match_pattern,
    seats_owned: fields.seats_owned ?? existing.seats_owned,
    cost_per_seat_annual: fields.cost_per_seat_annual !== undefined ? fields.cost_per_seat_annual : existing.cost_per_seat_annual,
    renewal_date: fields.renewal_date !== undefined ? fields.renewal_date : existing.renewal_date,
    notes: fields.notes !== undefined ? fields.notes : existing.notes,
    updated_at: Date.now()
  });
  return getLicense(id);
}
function deleteLicense(id) {
  const info = db.prepare('DELETE FROM software_licenses WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- A5: per-agent tokens (multi-site/remote-worker) ---
// Listing/lookup-by-id never returns token_hash - it's write-only from the API's
// perspective once created, same principle as never storing/returning a plaintext
// password.
const AGENT_TOKEN_PUBLIC_COLUMNS = 'id, hostname, site, label, created_at, last_used_at, revoked';
function getAgentTokens() {
  return db.prepare(`SELECT ${AGENT_TOKEN_PUBLIC_COLUMNS} FROM agent_tokens ORDER BY created_at DESC`).all();
}
function getAgentTokenById(id) {
  return db.prepare(`SELECT ${AGENT_TOKEN_PUBLIC_COLUMNS} FROM agent_tokens WHERE id = ?`).get(id);
}
const insertAgentTokenStmt = db.prepare(`
  INSERT INTO agent_tokens (hostname, site, label, token_hash, created_at, revoked)
  VALUES (@hostname, @site, @label, @token_hash, @created_at, 0)
`);
function createAgentToken({ hostname, site, label, token_hash }) {
  const info = insertAgentTokenStmt.run({ hostname, site: site || null, label: label || null, token_hash, created_at: Date.now() });
  return getAgentTokenById(info.lastInsertRowid);
}
// Used only by the auth check in server.js - the one place that legitimately needs
// the hash to compare against, and revoked tokens are excluded at the SQL level so a
// revoked token can never authenticate regardless of caller logic.
function findActiveAgentTokenByHash(token_hash) {
  return db.prepare('SELECT * FROM agent_tokens WHERE token_hash = ? AND revoked = 0').get(token_hash);
}
function touchAgentTokenLastUsed(id, ts) {
  db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(ts, id);
}
function revokeAgentToken(id) {
  const info = db.prepare('UPDATE agent_tokens SET revoked = 1 WHERE id = ?').run(id);
  return info.changes > 0;
}
function deleteAgentToken(id) {
  const info = db.prepare('DELETE FROM agent_tokens WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- D8 ($10,000 plan): external REST API keys ---
const API_KEY_PUBLIC_COLUMNS = 'id, name, created_by, created_at, last_used_at, revoked';
function getApiKeys() {
  return db.prepare(`SELECT ${API_KEY_PUBLIC_COLUMNS} FROM api_keys ORDER BY created_at DESC`).all();
}
function getApiKeyById(id) {
  return db.prepare(`SELECT ${API_KEY_PUBLIC_COLUMNS} FROM api_keys WHERE id = ?`).get(id);
}
const insertApiKeyStmt = db.prepare(`
  INSERT INTO api_keys (name, key_hash, created_by, created_at, revoked)
  VALUES (@name, @key_hash, @created_by, @created_at, 0)
`);
function createApiKey({ name, key_hash, created_by }) {
  const info = insertApiKeyStmt.run({ name, key_hash, created_by: created_by || null, created_at: Date.now() });
  return getApiKeyById(info.lastInsertRowid);
}
// Used only by the auth check in server.js - revoked keys are excluded at the
// SQL level so a revoked key can never authenticate regardless of caller logic.
function findActiveApiKeyByHash(key_hash) {
  return db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked = 0').get(key_hash);
}
function touchApiKeyLastUsed(id, ts) {
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(ts, id);
}
function revokeApiKey(id) {
  const info = db.prepare('UPDATE api_keys SET revoked = 1 WHERE id = ?').run(id);
  return info.changes > 0;
}
function deleteApiKey(id) {
  const info = db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- D3: remote screen view/control session audit trail ---
const insertRemoteSessionStmt = db.prepare(`
  INSERT INTO remote_sessions (id, hostname, requested_by, status, requested_at, frame_count)
  VALUES (@id, @hostname, @requested_by, @status, @requested_at, 0)
`);
function createRemoteSession({ id, hostname, requested_by }) {
  insertRemoteSessionStmt.run({ id, hostname, requested_by, status: 'pending_consent', requested_at: Date.now() });
  return getRemoteSession(id);
}
function getRemoteSession(id) {
  return db.prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id);
}
function getRemoteSessions({ limit = 200 } = {}) {
  return db.prepare('SELECT * FROM remote_sessions ORDER BY requested_at DESC LIMIT ?').all(Math.max(1, Math.min(1000, limit)));
}
function updateRemoteSessionStatus(id, fields) {
  const existing = getRemoteSession(id);
  if (!existing) return null;
  db.prepare(`
    UPDATE remote_sessions SET
      status = @status,
      consent_given = @consent_given,
      started_at = @started_at,
      ended_at = @ended_at,
      frame_count = @frame_count,
      end_reason = @end_reason
    WHERE id = @id
  `).run({
    id,
    status: fields.status ?? existing.status,
    consent_given: fields.consent_given !== undefined ? (fields.consent_given ? 1 : 0) : existing.consent_given,
    started_at: fields.started_at ?? existing.started_at,
    ended_at: fields.ended_at ?? existing.ended_at,
    frame_count: fields.frame_count ?? existing.frame_count,
    end_reason: fields.end_reason ?? existing.end_reason,
  });
  return getRemoteSession(id);
}
function incrementRemoteSessionFrameCount(id) {
  db.prepare('UPDATE remote_sessions SET frame_count = frame_count + 1 WHERE id = ?').run(id);
}

// --- A7: SLA incident tracking ---
// Guards against opening a duplicate incident if called twice for the same
// still-open condition (defensive - callers already only call this on a genuine
// transition, but a duplicate open would silently break MTTR math).
function openIncident(hostname, condition, startedAt) {
  const existing = db.prepare('SELECT id FROM device_incidents WHERE hostname = ? AND condition = ? AND ended_at IS NULL').get(hostname, condition);
  if (existing) return;
  db.prepare('INSERT INTO device_incidents (hostname, condition, started_at, ended_at, duration_ms) VALUES (?, ?, ?, NULL, NULL)').run(hostname, condition, startedAt);
}
function closeIncident(hostname, condition, endedAt) {
  const open = db.prepare('SELECT id, started_at FROM device_incidents WHERE hostname = ? AND condition = ? AND ended_at IS NULL').get(hostname, condition);
  if (!open) return;
  db.prepare('UPDATE device_incidents SET ended_at = ?, duration_ms = ? WHERE id = ?').run(endedAt, endedAt - open.started_at, open.id);
}
// Incidents that overlap [sinceMs, now] - i.e. still open, OR ended after sinceMs.
// One still-open or long-ago-started incident naturally gets included so its
// portion that falls within the window is counted; the caller clips to the window.
function getIncidents({ hostname, sinceMs }) {
  return db.prepare('SELECT * FROM device_incidents WHERE hostname = ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at ASC').all(hostname, sinceMs);
}

// --- B2: repair & maintenance log ---
function getMaintenanceEntry(id) {
  return db.prepare('SELECT * FROM maintenance_log WHERE id = ?').get(id);
}
function getMaintenanceLog(hostname) {
  return db.prepare('SELECT * FROM maintenance_log WHERE hostname = ? ORDER BY date DESC, id DESC').all(hostname);
}
function getAllMaintenanceLogs() {
  return db.prepare('SELECT * FROM maintenance_log ORDER BY date DESC, id DESC').all();
}
const insertMaintenanceStmt = db.prepare(`
  INSERT INTO maintenance_log (hostname, date, description, performed_by, cost, logged_by, created_at)
  VALUES (@hostname, @date, @description, @performed_by, @cost, @logged_by, @created_at)
`);
function addMaintenanceEntry({ hostname, date, description, performed_by, cost, logged_by }) {
  const info = insertMaintenanceStmt.run({
    hostname, date, description,
    performed_by: performed_by || null,
    cost: cost ?? null,
    logged_by,
    created_at: Date.now()
  });
  return getMaintenanceEntry(info.lastInsertRowid);
}
const updateMaintenanceStmt = db.prepare(`
  UPDATE maintenance_log SET date = @date, description = @description, performed_by = @performed_by, cost = @cost WHERE id = @id
`);
function updateMaintenanceEntry(id, fields) {
  const existing = getMaintenanceEntry(id);
  if (!existing) return null;
  updateMaintenanceStmt.run({
    id,
    date: fields.date ?? existing.date,
    description: fields.description ?? existing.description,
    performed_by: fields.performed_by !== undefined ? fields.performed_by : existing.performed_by,
    cost: fields.cost !== undefined ? fields.cost : existing.cost
  });
  return getMaintenanceEntry(id);
}
function deleteMaintenanceEntry(id) {
  const info = db.prepare('DELETE FROM maintenance_log WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- B6: spare-parts stock ---
function getSpareParts() {
  return db.prepare('SELECT * FROM spare_parts ORDER BY category, name COLLATE NOCASE').all();
}
function getSparePart(id) {
  return db.prepare('SELECT * FROM spare_parts WHERE id = ?').get(id);
}
const insertSparePartStmt = db.prepare(`
  INSERT INTO spare_parts (name, category, quantity_on_hand, reorder_threshold, cost_per_unit, notes, created_at, updated_at)
  VALUES (@name, @category, @quantity_on_hand, @reorder_threshold, @cost_per_unit, @notes, @created_at, @updated_at)
`);
function addSparePart(fields) {
  const now = Date.now();
  const info = insertSparePartStmt.run({
    name: fields.name,
    category: fields.category,
    quantity_on_hand: fields.quantity_on_hand,
    reorder_threshold: fields.reorder_threshold,
    cost_per_unit: fields.cost_per_unit ?? null,
    notes: fields.notes || null,
    created_at: now,
    updated_at: now
  });
  return getSparePart(info.lastInsertRowid);
}
const updateSparePartStmt = db.prepare(`
  UPDATE spare_parts SET name = @name, category = @category, quantity_on_hand = @quantity_on_hand,
    reorder_threshold = @reorder_threshold, cost_per_unit = @cost_per_unit, notes = @notes, updated_at = @updated_at
  WHERE id = @id
`);
function updateSparePart(id, fields) {
  const existing = getSparePart(id);
  if (!existing) return null;
  updateSparePartStmt.run({
    id,
    name: fields.name ?? existing.name,
    category: fields.category ?? existing.category,
    quantity_on_hand: fields.quantity_on_hand ?? existing.quantity_on_hand,
    reorder_threshold: fields.reorder_threshold ?? existing.reorder_threshold,
    cost_per_unit: fields.cost_per_unit !== undefined ? fields.cost_per_unit : existing.cost_per_unit,
    notes: fields.notes !== undefined ? fields.notes : existing.notes,
    updated_at: Date.now()
  });
  return getSparePart(id);
}
function deleteSparePart(id) {
  const info = db.prepare('DELETE FROM spare_parts WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- D1 ($10,000 plan): software deployment catalog ---
function getSoftwareCatalog() {
  return db.prepare('SELECT * FROM software_catalog ORDER BY display_name COLLATE NOCASE').all();
}
function getSoftwareCatalogEntry(id) {
  return db.prepare('SELECT * FROM software_catalog WHERE id = ?').get(id);
}
const insertSoftwareCatalogStmt = db.prepare(`
  INSERT INTO software_catalog (display_name, install_command, uninstall_command, notes, created_at, updated_at)
  VALUES (@display_name, @install_command, @uninstall_command, @notes, @created_at, @updated_at)
`);
function addSoftwareCatalogEntry(fields) {
  const now = Date.now();
  const info = insertSoftwareCatalogStmt.run({
    display_name: fields.display_name,
    install_command: fields.install_command,
    uninstall_command: fields.uninstall_command,
    notes: fields.notes || null,
    created_at: now,
    updated_at: now,
  });
  return getSoftwareCatalogEntry(info.lastInsertRowid);
}
function deleteSoftwareCatalogEntry(id) {
  const info = db.prepare('DELETE FROM software_catalog WHERE id = ?').run(id);
  return info.changes > 0;
}

// --- B3 ($10,000 plan): saved fleet views ---
const insertSavedViewStmt = db.prepare(`
  INSERT INTO saved_views (username, name, filters_json, created_at)
  VALUES (@username, @name, @filters_json, @created_at)
`);
function saveView(username, name, filters) {
  const info = insertSavedViewStmt.run({
    username, name,
    filters_json: JSON.stringify(filters),
    created_at: Date.now(),
  });
  return { id: info.lastInsertRowid, username, name, filters, created_at: Date.now() };
}
function getViewsForUser(username) {
  return db.prepare('SELECT id, name, filters_json, created_at FROM saved_views WHERE username = ? ORDER BY created_at ASC')
    .all(username)
    .map(r => ({ id: r.id, name: r.name, filters: JSON.parse(r.filters_json), created_at: r.created_at }));
}
// Scoped to the owning username so one user can never delete another's saved view.
function deleteView(id, username) {
  const info = db.prepare('DELETE FROM saved_views WHERE id = ? AND username = ?').run(id, username);
  return info.changes > 0;
}

// --- A10: audit log ---
const insertAuditStmt = db.prepare(`
  INSERT INTO audit_log (ts, username, role, hostname, action, params_json, success, message)
  VALUES (@ts, @username, @role, @hostname, @action, @params_json, @success, @message)
`);
function logAudit(entry) {
  insertAuditStmt.run({
    ts: Date.now(),
    username: entry.username,
    role: entry.role,
    hostname: entry.hostname,
    action: entry.action,
    params_json: entry.params ? JSON.stringify(entry.params) : null,
    success: entry.success ? 1 : 0,
    message: entry.message || null
  });
}
function getAuditLog({ hostname, limit = 200 } = {}) {
  const cappedLimit = Math.max(1, Math.min(1000, limit));
  if (hostname) {
    return db.prepare('SELECT * FROM audit_log WHERE hostname = ? ORDER BY ts DESC LIMIT ?').all(hostname, cappedLimit);
  }
  return db.prepare('SELECT * FROM audit_log ORDER BY ts DESC LIMIT ?').all(cappedLimit);
}
// Deletes a single audit entry by id. Returns the deleted row (or null if it
// didn't exist) so the caller can record what was removed in the meta-audit.
function deleteAuditEntry(id) {
  const row = db.prepare('SELECT * FROM audit_log WHERE id = ?').get(id);
  if (!row) return null;
  db.prepare('DELETE FROM audit_log WHERE id = ?').run(id);
  return row;
}

// --- A8/A9: alert/incident history ---
const insertAlertHistStmt = db.prepare(`
  INSERT INTO alert_history (ts, hostname, condition, message) VALUES (@ts, @hostname, @condition, @message)
`);
function logAlertHistory(hostname, condition, message) {
  insertAlertHistStmt.run({ ts: Date.now(), hostname, condition, message: message || null });
}
function getAlertHistory({ sinceMs = 0, limit = 500 } = {}) {
  const cappedLimit = Math.max(1, Math.min(2000, limit));
  return db.prepare('SELECT * FROM alert_history WHERE ts >= ? ORDER BY ts DESC LIMIT ?').all(sinceMs, cappedLimit);
}

// --- A9: predictive early-warning snapshots ---
const upsertPredictionsStmt = db.prepare(`
  INSERT INTO device_predictions (hostname, updated_at, data_json)
  VALUES (@hostname, @updated_at, @data_json)
  ON CONFLICT(hostname) DO UPDATE SET updated_at = excluded.updated_at, data_json = excluded.data_json
`);
function savePredictions(hostname, data) {
  upsertPredictionsStmt.run({ hostname, updated_at: Date.now(), data_json: JSON.stringify(data) });
}
function getPredictions(hostname) {
  const row = db.prepare('SELECT updated_at, data_json FROM device_predictions WHERE hostname = ?').get(hostname);
  if (!row) return null;
  return { updated_at: row.updated_at, ...JSON.parse(row.data_json) };
}
function getAllPredictions() {
  return db.prepare('SELECT hostname, updated_at, data_json FROM device_predictions').all()
    .map(r => ({ hostname: r.hostname, updated_at: r.updated_at, ...JSON.parse(r.data_json) }));
}

// Hourly disk-percent series for a device over the last N days - the raw material
// A9's disk-fill regression runs on. Pulls from telemetry_hourly (not raw) since
// predictions look at multi-day trends, well past the 7-day raw retention window.
function getHourlyDiskSeries(hostname, sinceMs) {
  return db.prepare(`
    SELECT hour_ts AS ts, avg_disk AS disk_percent
    FROM telemetry_hourly
    WHERE hostname = ? AND hour_ts >= ? AND avg_disk IS NOT NULL
    ORDER BY hour_ts ASC
  `).all(hostname, sinceMs);
}
function getHourlyRamSeries(hostname, sinceMs) {
  return db.prepare(`
    SELECT hour_ts AS ts, avg_ram AS ram_percent
    FROM telemetry_hourly
    WHERE hostname = ? AND hour_ts >= ? AND avg_ram IS NOT NULL
    ORDER BY hour_ts ASC
  `).all(hostname, sinceMs);
}
function getHourlyWheaSeries(hostname, sinceMs) {
  return db.prepare(`
    SELECT hour_ts AS ts, max_whea_errors AS whea_errors
    FROM telemetry_hourly
    WHERE hostname = ? AND hour_ts >= ? AND max_whea_errors IS NOT NULL
    ORDER BY hour_ts ASC
  `).all(hostname, sinceMs);
}

// B1 ($10,000 plan): bulk CPU history for device-card sparklines. A separate
// per-device fetch per card would be hundreds of requests on a full fleet
// view, so this pulls every device's recent hourly averages in one query and
// lets the caller group by hostname.
function getBulkCpuHistory(sinceMs) {
  return db.prepare(`
    SELECT hostname, hour_ts AS ts, avg_cpu AS cpu_usage
    FROM telemetry_hourly
    WHERE hour_ts >= ? AND avg_cpu IS NOT NULL
    ORDER BY hostname ASC, hour_ts ASC
  `).all(sinceMs);
}

// D6 ($10,000 plan): one row per device per hour it actually reported telemetry
// is the real, measured signal energy_report.js builds its cost ESTIMATE on top
// of (wattage-per-hour is a configurable assumption, hours-on is not).
function getHourlyReportCounts(sinceMs) {
  return db.prepare(`
    SELECT hostname, COUNT(*) AS hours_on
    FROM telemetry_hourly
    WHERE hour_ts >= ?
    GROUP BY hostname
  `).all(sinceMs);
}

// --- Wi-Fi BSSID Location Engine Helpers ---
function getApLocation(bssid) {
  if (!bssid) return null;
  return db.prepare('SELECT * FROM ap_location_map WHERE LOWER(bssid) = LOWER(?)').get(bssid);
}

function getApForSsidOrSubnet(ssid, ipAddress) {
  try {
    if (ipAddress) {
      const subLoc = getSubnetLocation(ipAddress);
      if (subLoc) {
        const match = db.prepare('SELECT * FROM ap_location_map WHERE LOWER(block_name) = LOWER(?) LIMIT 1').get(subLoc.block_name);
        if (match) return match;
      }
    }
    if (ssid) {
      const match = db.prepare('SELECT * FROM ap_location_map WHERE LOWER(access_point_name) LIKE LOWER(?) OR LOWER(block_name) LIKE LOWER(?) LIMIT 1').get(`%${ssid}%`, `%${ssid}%`);
      if (match) return match;
    }
    return null;
  } catch (err) {
    return null;
  }
}

function saveApLocation({ bssid, access_point_name, block_name, floor_level, auto_mapped = 1 }) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO ap_location_map (bssid, access_point_name, block_name, floor_level, discovered_date, auto_mapped)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(bssid) DO UPDATE SET
      access_point_name=COALESCE(excluded.access_point_name, ap_location_map.access_point_name),
      block_name=excluded.block_name,
      floor_level=excluded.floor_level
  `).run(bssid.toLowerCase(), access_point_name || `AP-${bssid.slice(-5).replace(/:/g, '')}`, block_name, floor_level || 'Ground Floor', now, auto_mapped);
}

function getSubnetLocation(ipAddress) {
  if (!ipAddress) return null;
  const parts = ipAddress.split('.');
  if (parts.length < 3) return null;
  const prefix = `${parts[0]}.${parts[1]}.${parts[2]}.`;
  return db.prepare('SELECT * FROM subnet_location_map WHERE subnet_prefix = ?').get(prefix);
}

function logLocationMovement(hostname, previousBlock, newBlock) {
  if (!hostname || !newBlock || previousBlock === newBlock) return;
  db.prepare(`
    INSERT INTO location_movement_log (hostname, previous_block, new_block, detected_date)
    VALUES (?, ?, ?, ?)
  `).run(hostname.toUpperCase(), previousBlock || 'Unknown', newBlock, Date.now());
}

function getLocationMovementLogs(hostname, limit = 20) {
  if (hostname) {
    return db.prepare('SELECT * FROM location_movement_log WHERE hostname = ? ORDER BY detected_date DESC LIMIT ?').all(hostname.toUpperCase(), limit);
  }
  return db.prepare('SELECT * FROM location_movement_log ORDER BY detected_date DESC LIMIT ?').all(limit);
}

function autoLearnLocations(devicesDict) {
  const bssidGroups = {};
  for (const [hostname, dev] of Object.entries(devicesDict || {})) {
    if (!dev.bssid || !dev.ip_address) continue;
    const bssid = dev.bssid.toLowerCase();
    if (!bssidGroups[bssid]) bssidGroups[bssid] = [];
    bssidGroups[bssid].push(dev);
  }

  for (const [bssid, devList] of Object.entries(bssidGroups)) {
    const existing = getApLocation(bssid);
    if (existing) continue;

    const subnetCounts = {};
    for (const dev of devList) {
      const loc = getSubnetLocation(dev.ip_address);
      if (loc) {
        const key = `${loc.block_name}|${loc.floor_level}`;
        subnetCounts[key] = (subnetCounts[key] || 0) + 1;
      }
    }

    for (const [key, count] of Object.entries(subnetCounts)) {
      if (count >= 3) {
        const [block_name, floor_level] = key.split('|');
        saveApLocation({
          bssid,
          access_point_name: `AP-Auto-${bssid.slice(-5).replace(/:/g, '')}`,
          block_name,
          floor_level,
          auto_mapped: 1
        });
        break;
      }
    }
  }
}

module.exports = {
  queueTelemetry, flushPending, rollupAndPrune, getHistory, getBulkCpuHistory, getHourlyReportCounts,
  saveInventory, getInventory, saveManualFields, getManualFields, getAllSites, getAllLocations, findHostnameByAssetTag,
  logAudit, getAuditLog, deleteAuditEntry,
  logAlertHistory, getAlertHistory,
  savePredictions, getPredictions, getAllPredictions,
  getHourlyDiskSeries, getHourlyRamSeries, getHourlyWheaSeries,
  getLicenses, getLicense, addLicense, updateLicense, deleteLicense,
  getAgentTokens, getAgentTokenById, createAgentToken, findActiveAgentTokenByHash, touchAgentTokenLastUsed, revokeAgentToken, deleteAgentToken,
  getApiKeys, getApiKeyById, createApiKey, findActiveApiKeyByHash, touchApiKeyLastUsed, revokeApiKey, deleteApiKey,
  createRemoteSession, getRemoteSession, getRemoteSessions, updateRemoteSessionStatus, incrementRemoteSessionFrameCount,
  openIncident, closeIncident, getIncidents,
  getMaintenanceEntry, getMaintenanceLog, getAllMaintenanceLogs, addMaintenanceEntry, updateMaintenanceEntry, deleteMaintenanceEntry,
  getSpareParts, getSparePart, addSparePart, updateSparePart, deleteSparePart,
  getSoftwareCatalog, getSoftwareCatalogEntry, addSoftwareCatalogEntry, deleteSoftwareCatalogEntry,
  saveView, getViewsForUser, deleteView,
  getApLocation, getApForSsidOrSubnet, saveApLocation, getSubnetLocation, logLocationMovement, getLocationMovementLogs, autoLearnLocations,
  db
};
