import sqlite3

db = sqlite3.connect(r'E:\Sharing\monitoring-dashboard\server\telemetry.db')
cur = db.cursor()

# Show all nodes before cleanup
cur.execute('SELECT hostname, ip_address FROM nodes ORDER BY last_seen DESC')
rows = cur.fetchall()
print('BEFORE CLEANUP:', len(rows), 'total nodes')
for r in rows:
    print(' ', r[0], '|', r[1])

# Delete all fake PC-CORP simulator nodes
cur.execute("DELETE FROM nodes WHERE hostname LIKE 'PC-CORP-%' OR hostname LIKE 'PC_CORP_%'")
deleted = cur.rowcount
print()
print('DELETED:', deleted, 'fake simulator nodes')

# Clean orphaned telemetry
cur.execute('DELETE FROM telemetry WHERE node_id NOT IN (SELECT id FROM nodes)')
print('Cleaned orphaned telemetry rows:', cur.rowcount)

db.commit()

# Show remaining real nodes
cur.execute('SELECT hostname, ip_address FROM nodes ORDER BY last_seen DESC')
rows = cur.fetchall()
print()
print('AFTER CLEANUP:', len(rows), 'real nodes remaining')
for r in rows:
    print(' ', r[0], '|', r[1])
db.close()
print('Done.')
