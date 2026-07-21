// ============================================================
// AeroFleet - Fleet-wide health history (Feature B1, $10,000 plan)
//
// Per-device telemetry_raw/telemetry_hourly (db.js) tracks CPU/RAM/disk
// but NOT a fleet-wide "how many machines were critical at time T" count -
// that requires summing statuses ACROSS devices at each point in time, which
// nothing upstream computes or stores today. So sparklines/charts on the
// header counters need a new, small time series: a periodic snapshot of the
// live status breakdown, taken independently of the per-device telemetry
// pipeline (deliberately - this must never block or slow the hot ingest
// path, same rule the search index groundwork already followed).
//
// Snapshots are 5-minute resolution - enough for a meaningful 24h/7d trend
// line without the row volume of following the 5s telemetry cadence. There
// is no retroactive data: history starts from whenever this shipped, same
// caveat as every other "trend over time" feature added this project.
// ============================================================

const Database = require('better-sqlite3');
const path = require('path');

// B6: same demo/real database split as db.js - see its comment for why.
const DEMO_MODE = process.env.AEROFLEET_DEMO_MODE === 'true';
const DB_PATH = path.join(__dirname, DEMO_MODE ? 'telemetry_demo.db' : 'telemetry_history.db');
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000; // 90 days, matches other rollup retention framing

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS fleet_health_snapshots (
    ts INTEGER PRIMARY KEY,
    total INTEGER NOT NULL,
    online INTEGER NOT NULL,
    warning INTEGER NOT NULL,
    critical INTEGER NOT NULL,
    offline INTEGER NOT NULL
  );
`);

// B6: fresh synthetic fleet every demo restart - see db.js's matching comment.
if (DEMO_MODE) {
  db.exec('DELETE FROM fleet_health_snapshots;');
}

const insertStmt = db.prepare(`
  INSERT OR REPLACE INTO fleet_health_snapshots (ts, total, online, warning, critical, offline)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const historyStmt = db.prepare(`
  SELECT ts, total, online, warning, critical, offline
  FROM fleet_health_snapshots
  WHERE ts >= ?
  ORDER BY ts ASC
`);

const pruneStmt = db.prepare('DELETE FROM fleet_health_snapshots WHERE ts < ?');

// devices: live in-memory device map from server.js (hostname -> device).
function recordSnapshot(devices, now = Date.now()) {
  const counts = { total: 0, online: 0, warning: 0, critical: 0, offline: 0 };
  for (const hostname of Object.keys(devices)) {
    counts.total++;
    const status = devices[hostname].status;
    if (status === 'online') counts.online++;
    else if (status === 'warning') counts.warning++;
    else if (status === 'critical') counts.critical++;
    else if (status === 'offline') counts.offline++;
  }
  insertStmt.run(now, counts.total, counts.online, counts.warning, counts.critical, counts.offline);
  return counts;
}

function getHistory(hours = 24, now = Date.now()) {
  const since = now - hours * 60 * 60 * 1000;
  return historyStmt.all(since);
}

function pruneOld(now = Date.now()) {
  pruneStmt.run(now - RETENTION_MS);
}

module.exports = { recordSnapshot, getHistory, pruneOld };
