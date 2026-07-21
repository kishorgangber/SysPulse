// ============================================================
// AeroFleet - Universal search index groundwork (Feature A2,
// $10,000 development plan)
//
// This sprint ships the INDEX and QUERY logic only - the Ctrl+K command
// palette UI is next sprint's job per the plan's own build order. Building
// the backend first means the palette has something real to call on day one
// instead of being wired to a stub.
//
// At ~500 machines the whole index comfortably fits in memory - no search
// engine needed. Rebuilt on a timer (see refreshIndex, called from server.js),
// NOT on every telemetry report - the plan's own engineering rule is explicit
// that index refresh must never sit on the hot ingest path.
// ============================================================

const telemetryDb = require('./db');

let index = []; // array of index entries, rebuilt wholesale on each refresh

// Known location field names - "block b" / "site hq" etc. are treated as one
// structured filter (field=block, value=b), not two independent generic
// substring terms. Without this, a query like "Block B" would match any
// device whose HOSTNAME happens to contain the literal substring "block"
// (found this exact false-positive while testing) instead of actually
// filtering on the block field.
const LOCATION_FIELDS = ['site', 'building', 'floor', 'block', 'desk'];

function buildIndexEntry(hostname, device, inventory, manualFields) {
  const softwareNames = (inventory?.software || []).map(s => s.name).filter(Boolean);
  const diskTypes = Array.from(new Set(
    (device.disk_info || []).map(d => (d.type || '').toUpperCase()).filter(Boolean)
  ));
  const ramGB = inventory?.ram?.totalRamGB != null ? Math.round(inventory.ram.totalRamGB) : null;

  const textParts = [
    hostname, device.ip_address, device.mac_address, device.os_name,
    inventory?.hardware?.cpu, inventory?.hardware?.manufacturer, inventory?.hardware?.model,
    manualFields?.asset_tag, manualFields?.warranty_expiry, device.status,
    ...softwareNames,
    ...diskTypes,
  ].filter(Boolean).map(String);

  return {
    hostname,
    ramGB,
    diskTypes,
    site: (manualFields?.site || '').toLowerCase(),
    building: (manualFields?.building || '').toLowerCase(),
    floor: (manualFields?.floor || '').toLowerCase(),
    block: (manualFields?.block || '').toLowerCase(),
    desk: (manualFields?.desk || '').toLowerCase(),
    searchableText: textParts.join(' ').toLowerCase(),
  };
}

// devices: live in-memory device map from server.js.
function refreshIndex(devices) {
  index = Object.keys(devices).map(hostname => {
    const device = devices[hostname];
    const inventory = telemetryDb.getInventory(hostname);
    const manualFields = telemetryDb.getManualFields(hostname);
    return buildIndexEntry(hostname, device, inventory, manualFields);
  });
  return index.length;
}

// Splits a query into filters: a recognized location field name immediately
// followed by a value ("block b", "site hq") becomes one structured filter
// against that field; everything else stays a generic term.
function parseQuery(query) {
  const rawTerms = (query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filters = [];
  let i = 0;
  while (i < rawTerms.length) {
    const term = rawTerms[i];
    if (LOCATION_FIELDS.includes(term) && i + 1 < rawTerms.length) {
      filters.push({ type: 'field', field: term, value: rawTerms[i + 1] });
      i += 2;
    } else {
      filters.push({ type: 'generic', term });
      i += 1;
    }
  }
  return filters;
}

// Shorthand: "8GB" matches RAM (rounded, +/-1GB for reporting rounding),
// "SSD"/"HDD" matches disk type - anything else falls back to substring match
// against the flattened searchable text.
function matchesFilter(entry, filter) {
  if (filter.type === 'field') {
    return (entry[filter.field] || '').includes(filter.value);
  }
  const term = filter.term;
  const gbMatch = term.match(/^(\d+)gb$/);
  if (gbMatch) {
    const gb = parseInt(gbMatch[1], 10);
    return entry.ramGB !== null && Math.abs(entry.ramGB - gb) <= 1;
  }
  if (term === 'ssd' || term === 'hdd') {
    return entry.diskTypes.some(t => t.toLowerCase() === term);
  }
  return entry.searchableText.includes(term);
}

// Multiple terms/filters combine with AND, per the plan.
function search(query, limit = 50) {
  const filters = parseQuery(query);
  if (filters.length === 0) return [];
  return index
    .filter(entry => filters.every(f => matchesFilter(entry, f)))
    .slice(0, limit)
    .map(entry => entry.hostname);
}

function getIndexSize() {
  return index.length;
}

module.exports = { refreshIndex, search, getIndexSize };
