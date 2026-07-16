import json

db_path = r'e:\Sharing\monitoring-dashboard\server\devices_db.json'

with open(db_path, 'r') as f:
    data = json.load(f)

converted_data = {}
merged_count = 0

for k, v in data.items():
    hostname = v.get('hostname').upper()
    v['id'] = hostname  # Update the ID inside the object to match the new hostname key
    
    if hostname in converted_data:
        merged_count += 1
        # Keep the record with the most recent last_seen timestamp
        if v.get('last_seen', 0) > converted_data[hostname].get('last_seen', 0):
            converted_data[hostname] = v
    else:
        converted_data[hostname] = v

print(f"Migrated database to Hostname keys.")
print(f"Merged {merged_count} duplicate dual-adapter entries.")
print(f"Total clean devices in database: {len(converted_data)}")

with open(db_path, 'w') as f:
    json.dump(converted_data, f, indent=2)
