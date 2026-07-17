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

const DB_PATH = path.join(__dirname, 'telemetry_history.db');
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
`);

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

function rollupAndPrune(now = Date.now()) {
  const hourMs = 60 * 60 * 1000;
  const currentHourStart = Math.floor(now / hourMs) * hourMs;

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
    WHERE ts < ?
    GROUP BY hostname, hour_ts
  `).all(currentHourStart);

  const upsertMany = db.transaction((rows) => {
    for (const r of rows) upsertHourlyStmt.run(r);
  });
  upsertMany(rows);

  const cutoff = now - RAW_RETENTION_MS;
  const result = db.prepare('DELETE FROM telemetry_raw WHERE ts < ?').run(cutoff);

  return { rolledUpHours: rows.length, prunedRawRows: result.changes };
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

// --- B5: manual warranty/purchase-date fields ---
const upsertManualStmt = db.prepare(`
  INSERT INTO device_manual_fields (hostname, purchase_date, warranty_expiry, notes)
  VALUES (@hostname, @purchase_date, @warranty_expiry, @notes)
  ON CONFLICT(hostname) DO UPDATE SET purchase_date = excluded.purchase_date, warranty_expiry = excluded.warranty_expiry, notes = excluded.notes
`);
function saveManualFields(hostname, fields) {
  upsertManualStmt.run({
    hostname,
    purchase_date: fields.purchase_date || null,
    warranty_expiry: fields.warranty_expiry || null,
    notes: fields.notes || null
  });
}
function getManualFields(hostname) {
  return db.prepare('SELECT purchase_date, warranty_expiry, notes FROM device_manual_fields WHERE hostname = ?').get(hostname)
    || { purchase_date: null, warranty_expiry: null, notes: null };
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

module.exports = {
  queueTelemetry, flushPending, rollupAndPrune, getHistory,
  saveInventory, getInventory, saveManualFields, getManualFields,
  logAudit, getAuditLog,
  logAlertHistory, getAlertHistory,
  savePredictions, getPredictions, getAllPredictions,
  getHourlyDiskSeries, getHourlyRamSeries, getHourlyWheaSeries,
  db
};
