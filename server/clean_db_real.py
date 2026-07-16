import os
import json

db_path = r'e:\Sharing\monitoring-dashboard\server\devices_db.json'
if os.path.exists(db_path):
    with open(db_path, 'r', encoding='utf-8') as f:
        data = json.load(f)
    print('Before:', len(data))
    
    # Filter out fake devices
    real_devices = {
        k: v for k, v in data.items()
        if not (v.get('hostname', '').startswith('PC-CORP-') or v.get('hostname', '').startswith('PC_CORP_'))
    }
    print('After:', len(real_devices))
    
    with open(db_path, 'w', encoding='utf-8') as f:
        json.dump(real_devices, f, indent=2)
    print('Database cleaned successfully.')
else:
    print('Database file does not exist to clean.')
