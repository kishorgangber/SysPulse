const Database = require('better-sqlite3');
const db = new Database('E:\\Sharing\\monitoring-dashboard\\server\\telemetry.db');

const before = db.prepare("SELECT hostname, ip_address FROM nodes ORDER BY last_seen DESC").all();
console.log('BEFORE CLEANUP: ' + before.length + ' total nodes');
before.forEach(n => console.log('  ' + n.hostname + '  |  ' + n.ip_address));

// Delete all simulated PC-CORP entries (fake data from simulator)
const del = db.prepare("DELETE FROM nodes WHERE hostname LIKE 'PC-CORP-%' OR hostname LIKE 'PC_CORP_%'");
const result = del.run();
console.log('\nDELETED: ' + result.changes + ' fake simulator nodes');

// Clean up orphaned telemetry rows
db.prepare("DELETE FROM telemetry WHERE node_id NOT IN (SELECT id FROM nodes)").run();

const after = db.prepare("SELECT hostname, ip_address FROM nodes ORDER BY last_seen DESC").all();
console.log('\nAFTER CLEANUP: ' + after.length + ' real nodes remaining');
after.forEach(n => console.log('  ' + n.hostname + '  |  ' + n.ip_address));

db.close();
console.log('\nDone.');
