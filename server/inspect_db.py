import sqlite3, os

db_path = r'E:\Sharing\monitoring-dashboard\server\telemetry.db'
print('DB exists:', os.path.exists(db_path), '| Size:', os.path.getsize(db_path), 'bytes')

db = sqlite3.connect(db_path)
cur = db.cursor()

cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
tables = cur.fetchall()
print('Tables:', tables)

for t in tables:
    tname = t[0]
    cur.execute('SELECT COUNT(*) FROM ' + tname)
    cnt = cur.fetchone()[0]
    print(' ', tname, ':', cnt, 'rows')
    cur.execute('PRAGMA table_info(' + tname + ')')
    cols = [c[1] for c in cur.fetchall()]
    print('    columns:', cols)
    if cnt > 0 and cnt < 30:
        cur.execute('SELECT * FROM ' + tname + ' ORDER BY rowid DESC LIMIT 10')
        for row in cur.fetchall():
            print('   ', row)

db.close()
