// ============================================================
// AeroFleet - Network health map (Feature D9, $10,000 plan)
//
// Built entirely from telemetry every agent already reports (ip_address,
// wifi_status/signal/ssid/channel/band) - no new agent capability needed.
// Distinct from Feature B3's Location Map (physical site/building/floor,
// manually entered) - this is NETWORK topology health: which subnets and
// WiFi channels have concentrations of weak signal or offline devices,
// surfaced without anyone having to manually map IP ranges to buildings.
//
// Subnet grouping uses the IP's first three octets as a /24 approximation -
// a working heuristic, not a real subnet-mask lookup (the agent doesn't
// report one). Good enough to cluster "these machines are on the same
// network segment" for a health rollup; not a source of truth for actual
// VLAN/subnet configuration.
// ============================================================

const WEAK_SIGNAL_THRESHOLD = 30;
const STRONG_SIGNAL_THRESHOLD = 60;

function subnetOf(ipAddress) {
  if (!ipAddress || ipAddress === 'N/A') return null;
  const parts = ipAddress.split('.');
  if (parts.length !== 4) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

function connectivityClass(device) {
  if (device.status === 'offline') return 'offline';
  if (device.wifi_status !== 'Connected') return 'wired';
  if (device.wifi_signal === null || device.wifi_signal === undefined) return 'wireless-unknown';
  if (device.wifi_signal < WEAK_SIGNAL_THRESHOLD) return 'wireless-weak';
  if (device.wifi_signal < STRONG_SIGNAL_THRESHOLD) return 'wireless-marginal';
  return 'wireless-strong';
}

// devices: live in-memory device map from server.js.
function computeNetworkHealth(devices) {
  const deviceList = Object.values(devices);

  const bySubnet = {};
  const byChannel = {};
  const connectivityCounts = { wired: 0, 'wireless-strong': 0, 'wireless-marginal': 0, 'wireless-weak': 0, 'wireless-unknown': 0, offline: 0 };

  for (const device of deviceList) {
    const cls = connectivityClass(device);
    connectivityCounts[cls]++;

    const subnet = subnetOf(device.ip_address);
    if (subnet) {
      if (!bySubnet[subnet]) bySubnet[subnet] = { subnet, total: 0, offline: 0, weakSignal: 0, hostnames: [] };
      bySubnet[subnet].total++;
      if (device.status === 'offline') bySubnet[subnet].offline++;
      if (cls === 'wireless-weak') bySubnet[subnet].weakSignal++;
      bySubnet[subnet].hostnames.push(device.hostname);
    }

    if (device.wifi_status === 'Connected' && device.wifi_channel) {
      const channelKey = `${device.wifi_band || 'Unknown band'} - Ch ${device.wifi_channel}`;
      if (!byChannel[channelKey]) byChannel[channelKey] = { channel: channelKey, deviceCount: 0, weakSignalCount: 0 };
      byChannel[channelKey].deviceCount++;
      if (cls === 'wireless-weak') byChannel[channelKey].weakSignalCount++;
    }
  }

  const subnets = Object.values(bySubnet)
    .map(s => ({ ...s, offlinePercent: Math.round((s.offline / s.total) * 100), weakSignalPercent: Math.round((s.weakSignal / s.total) * 100) }))
    .sort((a, b) => (b.offlinePercent + b.weakSignalPercent) - (a.offlinePercent + a.weakSignalPercent));

  // A channel carrying many devices, several of them weak, suggests
  // congestion/coverage trouble on that channel specifically - not just a
  // one-off bad adapter.
  const channels = Object.values(byChannel)
    .filter(c => c.deviceCount >= 3)
    .map(c => ({ ...c, weakSignalPercent: Math.round((c.weakSignalCount / c.deviceCount) * 100) }))
    .sort((a, b) => b.weakSignalPercent - a.weakSignalPercent);

  return {
    totalDevices: deviceList.length,
    connectivityCounts,
    subnets,
    congestedChannels: channels.filter(c => c.weakSignalPercent >= 25),
  };
}

module.exports = { computeNetworkHealth };
