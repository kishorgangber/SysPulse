import json

db_path = r'e:\Sharing\monitoring-dashboard\server\devices_db.json'

with open(db_path, 'r') as f:
    data = json.load(f)

cleaned_data = {}
removed_keys = []

for k, v in data.items():
    # Only keep keys that are valid MAC addresses (contain ':')
    if ':' in k:
        cleaned_data[k] = v
    else:
        removed_keys.append(k)

print(f"Removed {len(removed_keys)} stale duplicate hostname entries: {removed_keys}")
print(f"Total remaining devices: {len(cleaned_data)}")

with open(db_path, 'w') as f:
    json.dump(cleaned_data, f, indent=2)
