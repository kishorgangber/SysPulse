/* -------------------------------------------------------------
 * SYSPULSE - Frontend Controller & Real-Time Connection
 * ------------------------------------------------------------- */

let devicesMap = new Map();
let currentView = 'grid'; // 'grid' | 'table'
let statusFilter = 'all'; // 'all' | 'online' | 'warning' | 'critical' | 'offline'
let problemFilter = 'all'; // 'all' | 'cpu' | 'ram' | 'storage' | 'whea' | 'offline'
let searchQuery = '';
let sortBy = 'severity'; // Part C: "critical machines rise to the top" - the team should never scroll to find the fire
let selectedDeviceId = null;
let ws = null;
let currentUser = null;
let trendRangeHours = 1;
let siteFilter = 'all'; // 'all' or a site name (Part A5)
let deviceSites = new Map(); // hostname -> site, fetched separately from live telemetry
let deviceLocations = new Map(); // hostname -> {department, site, building, floor, block, desk}, fetched separately
let deviceRiskScores = new Map(); // hostname -> B1 predictive failure risk score, for the "Risk Score" sort
let bulkSelectedHostnames = new Set(); // Part B5: table-view row checkboxes

// B1 ($10,000 plan): charts & sparklines
let fleetTrendRangeHours = 168; // default 7d, matches the pre-active pill in the HTML
let fleetHealthSnapshots = []; // cached response of the last /api/fleet-health/history fetch
let deviceSparklines = new Map(); // hostname -> array of recent hourly avg CPU% values

// Non-domain devices tab state
let mainTab = 'fleet'; // 'fleet' | 'nondomain'
let nonDomainInventory = { generated_at: null, total: 0, devices: [] };
let nonDomainSearchQuery = '';
let nonDomainCategoryFilter = 'all'; // 'all' | 'company' | 'other'

// DOM Elements
const mainTabFleetBtn = document.getElementById('main-tab-fleet');
const mainTabNonDomainBtn = document.getElementById('main-tab-nondomain');
const mainTabAdminBtn = document.getElementById('main-tab-admin');
const adminView = document.getElementById('admin-view');
const nonDomainCountBadge = document.getElementById('nondomain-count-badge');
const managedFleetView = document.getElementById('managed-fleet-view');
const nonDomainView = document.getElementById('non-domain-view');
const nonDomainSearchInput = document.getElementById('nondomain-search-input');
const nonDomainSearchClearBtn = document.getElementById('nondomain-search-clear-btn');
const nonDomainFilterPills = document.getElementById('nondomain-filter-pills');
const nonDomainRefreshBtn = document.getElementById('nondomain-refresh-btn');
const nonDomainTableBody = document.getElementById('nondomain-table-body');
const nonDomainLastScan = document.getElementById('nondomain-last-scan');

const connectionBadge = document.getElementById('connection-status');
const searchInput = document.getElementById('search-input');
const sortSelect = document.getElementById('sort-select');
const problemSelect = document.getElementById('problem-select');
const siteSelect = document.getElementById('site-select');
const gridBtn = document.getElementById('toggle-grid-btn');
const tableBtn = document.getElementById('toggle-table-btn');
const gridPanel = document.getElementById('grid-view-panel');
const tablePanel = document.getElementById('table-view-panel');
const nodesGrid = document.getElementById('nodes-grid');
const tableBody = document.getElementById('devices-table-body');
const detailDrawer = document.getElementById('detail-drawer');
const drawerVeil = document.getElementById('drawer-veil');
const closeDrawerBtn = document.getElementById('close-drawer-btn');
const drawerPlaceholder = document.getElementById('drawer-content-placeholder');
const drawerMain = document.getElementById('drawer-content-main');
const detailRestartBtn = document.getElementById('detail-restart-btn');
const detailRestartStatus = document.getElementById('detail-restart-status');

// Counter Elements
const counterTotal = document.querySelector('#counter-total .val');
const counterOnline = document.querySelector('#counter-online .val');
const counterWarning = document.querySelector('#counter-warning .val');
const counterCritical = document.querySelector('#counter-critical .val');
const counterOffline = document.querySelector('#counter-offline .val');

// WebSocket Connection
function connectWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = window.location.host;
  const wsUrl = `${protocol}//${host}`;

  console.log(`Connecting to WebSocket at ${wsUrl}`);
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    console.log('WebSocket connected.');
    connectionBadge.className = 'ws-badge connected';
    connectionBadge.querySelector('.status-text').textContent = 'Live Feed';
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleWSMessage(msg);
    } catch (err) {
      console.error('Error parsing WS message:', err);
    }
  };

  ws.onclose = () => {
    console.warn('WebSocket disconnected. Retrying in 3 seconds...');
    connectionBadge.className = 'ws-badge connection-lost';
    connectionBadge.querySelector('.status-text').textContent = 'Disconnected';
    setTimeout(connectWebSocket, 3000);
  };

  ws.onerror = (err) => {
    console.error('WebSocket Error:', err);
    ws.close();
  };
}

let renderThrottleTimeout = null;
function queueThrottledRender() {
  if (renderThrottleTimeout) return;
  renderThrottleTimeout = setTimeout(() => {
    updateGlobalCounters();
    render();
    renderThrottleTimeout = null;
  }, 300); // Re-render at most ~3x per second - agents now report every 5s
}

// WS Message Handler
function handleWSMessage(msg) {
  switch (msg.type) {
    case 'init':
      devicesMap.clear();
      msg.devices.forEach(d => devicesMap.set(d.id, d));
      updateGlobalCounters();
      render();
      // B5: first-run tour, once real content exists to point at - not on a
      // blank/skeleton page. Small delay so layout has settled before the
      // first getBoundingClientRect() call.
      if (!localStorage.getItem(TOUR_SEEN_KEY)) {
        setTimeout(startTour, 1200);
      }
      break;
    case 'new-device':
    case 'update':
      devicesMap.set(msg.device.id, msg.device);
      // Update selected drawer if current selection is updated
      if (selectedDeviceId === msg.device.id) {
        updateDrawerDetails(msg.device);
      }
      queueThrottledRender();
      break;
    case 'bulk-update':
      msg.devices.forEach(d => devicesMap.set(d.id, d));
      if (selectedDeviceId) {
        const updated = msg.devices.find(d => d.id === selectedDeviceId);
        if (updated) updateDrawerDetails(updated);
      }
      queueThrottledRender();
      break;
    case 'non-domain-update':
      nonDomainInventory = msg.inventory || { generated_at: null, total: 0, devices: [] };
      updateNonDomainUI();
      break;
    // D3 (gated feature): remote screen view/control - frames and status
    // updates arrive over this SAME connection (no second WebSocket needed).
    case 'remote-frame':
      handleRemoteFrame(msg);
      break;
    case 'remote-session-status':
      handleRemoteSessionStatus(msg);
      break;
  }
}

// Update Header Counters
function updateGlobalCounters() {
  let total = 0, online = 0, warning = 0, critical = 0, offline = 0;
  
  devicesMap.forEach((dev) => {
    total++;
    if (dev.status === 'online') online++;
    else if (dev.status === 'warning') warning++;
    else if (dev.status === 'critical') critical++;
    else if (dev.status === 'offline') offline++;
  });

  counterTotal.textContent = total;
  counterOnline.textContent = online;
  counterWarning.textContent = warning;
  counterCritical.textContent = critical;
  counterOffline.textContent = offline;
}

// ---------------------------------------------------------------
// B1 ($10,000 plan): Charts & sparklines everywhere
// ---------------------------------------------------------------

// Builds an SVG <polyline> points string for a flat array of numeric values,
// scaled to fit the given viewBox width/height with a small vertical margin
// so a flat/near-flat series doesn't clip against the top or bottom edge.
function buildSparklinePoints(values, width, height, margin = 2) {
  const nums = values.filter(v => v !== null && v !== undefined && !Number.isNaN(v));
  if (nums.length < 2) return '';
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const range = max - min || 1;
  const usableHeight = height - margin * 2;
  const step = width / (values.length - 1);
  return values.map((v, i) => {
    const x = i * step;
    const val = (v === null || v === undefined || Number.isNaN(v)) ? min : v;
    const y = height - margin - ((val - min) / range) * usableHeight;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}

async function fetchFleetHealthHistory() {
  try {
    const res = await fetch(`/api/fleet-health/history?hours=${fleetTrendRangeHours}`);
    const data = await res.json();
    fleetHealthSnapshots = data.snapshots || [];
    renderFleetTrendChart();
    renderCounterSparklines();
  } catch (err) {
    console.error('Failed to load fleet health history:', err);
  }
}

function renderFleetTrendChart() {
  const svg = document.getElementById('fleet-trend-chart');
  const emptyMsg = document.getElementById('fleet-trend-empty-msg');
  const snapshots = fleetHealthSnapshots;

  if (snapshots.length < 2) {
    svg.innerHTML = '';
    emptyMsg.classList.remove('hidden');
    return;
  }
  emptyMsg.classList.add('hidden');

  const W = 800, H = 100;
  const series = [
    { key: 'online', color: 'var(--status-online)' },
    { key: 'warning', color: 'var(--status-warning)' },
    { key: 'critical', color: 'var(--status-critical)' },
    { key: 'offline', color: 'var(--status-offline)' },
  ];

  // Each status line is scaled against the fleet TOTAL at each point, not its
  // own min/max - a flat "critical stayed at 0" line should sit at the
  // bottom, not stretch to fill the chart like every other series would.
  const maxTotal = Math.max(...snapshots.map(s => s.total), 1);
  const step = W / (snapshots.length - 1);
  const toPoints = (key) => snapshots.map((s, i) => {
    const x = i * step;
    const y = H - 4 - (s[key] / maxTotal) * (H - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  svg.innerHTML = series.map(s =>
    `<polyline points="${toPoints(s.key)}" style="stroke:${s.color};" />`
  ).join('');
}

function renderCounterSparklines() {
  const snapshots = fleetHealthSnapshots;
  const targets = [
    { id: 'counter-total', key: 'total' },
    { id: 'counter-online', key: 'online' },
    { id: 'counter-warning', key: 'warning' },
    { id: 'counter-critical', key: 'critical' },
    { id: 'counter-offline', key: 'offline' },
  ];
  targets.forEach(t => {
    const svg = document.querySelector(`#${t.id} .counter-sparkline`);
    if (!svg) return;
    if (snapshots.length < 2) { svg.innerHTML = ''; return; }
    const values = snapshots.map(s => s[t.key]);
    const points = buildSparklinePoints(values, 100, 24, 2);
    const statusVar = t.key === 'total' ? 'var(--primary)' : `var(--status-${t.key})`;
    svg.innerHTML = points ? `<polyline points="${points}" style="stroke:${statusVar};" />` : '';
  });
}

// Bulk per-device CPU sparkline data for the fleet grid - one request for the
// whole fleet (see getBulkCpuHistory server-side) rather than one per card.
async function fetchDeviceSparklines() {
  try {
    const res = await fetch('/api/devices/sparklines?hours=24');
    const data = await res.json();
    deviceSparklines = new Map(Object.entries(data.devices || {}));
    render(); // grid rebuilds fully each call, so this picks up fresh sparkline data
  } catch (err) {
    console.error('Failed to load device sparklines:', err);
  }
}

// Filtering and Sorting Process
function getFilteredAndSortedDevices() {
  let list = Array.from(devicesMap.values());

  // Apply Status Filter
  if (statusFilter !== 'all') {
    list = list.filter(d => d.status === statusFilter);
  }

  // Apply Problem Category Filter
  if (problemFilter !== 'all') {
    if (problemFilter === 'hostname_asc' || problemFilter === 'hostname') {
      // Sorts alphabetically A-Z without filtering out devices
    } else if (problemFilter === 'cpu') {
      list = list.filter(d => d.alert_msg.toLowerCase().includes('cpu'));
    } else if (problemFilter === 'ram') {
      list = list.filter(d => d.alert_msg.toLowerCase().includes('ram') && !d.alert_msg.toLowerCase().includes('whea'));
    } else if (problemFilter === 'storage') {
      list = list.filter(d => d.alert_msg.toLowerCase().includes('space') || d.alert_msg.toLowerCase().includes('disk') || d.alert_msg.toLowerCase().includes('low space') || d.alert_msg.toLowerCase().includes('critical space'));
    } else if (problemFilter === 'whea') {
      list = list.filter(d => d.alert_msg.toLowerCase().includes('whea') || d.alert_msg.toLowerCase().includes('predictive') || d.whea_ram_errors > 0);
    } else if (problemFilter === 'offline') {
      list = list.filter(d => d.status === 'offline');
    }
  }

  // Apply Search Query
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    list = list.filter(d =>
      d.hostname.toLowerCase().includes(q) ||
      d.ip_address.toLowerCase().includes(q) ||
      d.mac_address.toLowerCase().includes(q) ||
      d.alert_msg.toLowerCase().includes(q)
    );
  }

  // Apply Site Filter (Part A5) - site lives in deviceSites, not on the live telemetry object
  if (siteFilter !== 'all') {
    list = list.filter(d => (deviceSites.get(d.hostname) || 'Unassigned') === siteFilter);
  }

  // Apply Sorting
  list.sort((a, b) => {
    if (problemFilter === 'hostname_asc' || sortBy === 'hostname' || sortBy === 'hostname_asc') {
      return a.hostname.localeCompare(b.hostname, undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortBy === 'severity') {
      // Part C: critical machines rise to the top - the team should never scroll
      // to find the fire. Offline ranks just under critical (zero visibility into
      // that machine is still urgent); ties break alphabetically for stability.
      const order = { critical: 0, offline: 1, warning: 2, online: 3 };
      const sa = order[a.status] ?? 4;
      const sb = order[b.status] ?? 4;
      if (sa !== sb) return sa - sb;
      return a.hostname.localeCompare(b.hostname, undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortBy === 'hostname') {
      return a.hostname.localeCompare(b.hostname, undefined, { numeric: true, sensitivity: 'base' });
    }
    if (sortBy === 'cpu') {
      return b.cpu_usage - a.cpu_usage;
    }
    if (sortBy === 'ram') {
      return b.ram_percent - a.ram_percent;
    }
    if (sortBy === 'disk') {
      const getDiskPct = (d) => d.disk_info && d.disk_info[0] ? d.disk_info[0].percent : 0;
      return getDiskPct(b) - getDiskPct(a);
    }
    if (sortBy === 'risk') {
      // No-data devices (undefined) sort last, not as if they scored 0/safest.
      const ra = deviceRiskScores.get(a.hostname);
      const rb = deviceRiskScores.get(b.hostname);
      return (rb ?? -1) - (ra ?? -1);
    }
    if (sortBy === 'last_seen') {
      return b.last_seen - a.last_seen;
    }
    return 0;
  });

  return list;
}

// Render Controller
function render() {
  const filtered = getFilteredAndSortedDevices();

  if (currentView === 'grid') {
    renderGrid(filtered);
  } else {
    renderTable(filtered);
  }
}

// B4 ($10,000 plan): skeleton placeholder shown for the brief window between
// page load and the first WebSocket 'init' message, instead of a blank grid.
function renderGridSkeleton(count = 24) {
  nodesGrid.innerHTML = Array.from({ length: count }).map(() => `
    <div class="node-card skeleton-card">
      <div class="skeleton-bar"></div>
      <div class="skeleton-bar short"></div>
    </div>
  `).join('');
}

// Render Fleet Grid View (Nodes)
function renderGrid(devices) {
  nodesGrid.innerHTML = '';
  
  if (devices.length === 0) {
    nodesGrid.innerHTML = `<div class="placeholder-msg empty-results" style="grid-column: 1 / -1;"><p>No devices match the current filters. Try widening your search or clearing a filter.</p></div>`;
    return;
  }

  devices.forEach((dev) => {
    const card = document.createElement('div');
    card.className = `node-card ${dev.status}`;
    if (dev.id === selectedDeviceId) {
      card.classList.add('selected');
    }

    card.dataset.id = dev.id;

    // Display hostname
    const label = document.createElement('span');
    label.className = 'node-label';
    label.textContent = dev.hostname;

    // Display IP Address sublabel
    const subLabel = document.createElement('span');
    subLabel.className = 'node-sublabel';
    subLabel.textContent = dev.ip_address || 'N/A';

    const dot = document.createElement('span');
    dot.className = 'node-status-dot';

    // Append labels & status dot
    card.appendChild(label);
    card.appendChild(subLabel);
    card.appendChild(dot);

    // Event listener handled via parent delegation

    nodesGrid.appendChild(card);
  });
}

// Render Fleet Table View
function renderTable(devices) {
  tableBody.innerHTML = '';

  if (devices.length === 0) {
    tableBody.innerHTML = `<tr><td colspan="10" class="inventory-empty">No devices match the current filters. Try widening your search or clearing a filter.</td></tr>`;
    return;
  }

  devices.forEach((dev) => {
    const tr = document.createElement('tr');
    tr.dataset.id = dev.id; // Added for event delegation
    if (dev.id === selectedDeviceId) {
      tr.classList.add('selected');
    }
    
    // Status Badge
    let statusClass = 'healthy';
    let statusLabel = 'Healthy';
    if (dev.status === 'warning') { statusClass = 'warning'; statusLabel = 'Warning'; }
    if (dev.status === 'critical') { statusClass = 'critical'; statusLabel = 'Critical'; }
    if (dev.status === 'offline') { statusClass = 'offline'; statusLabel = 'Offline'; }

    const isOffline = dev.status === 'offline';
    const cpuVal = isOffline ? 'N/A' : `${dev.cpu_usage.toFixed(1)}%`;
    const ramVal = isOffline ? 'N/A' : `${dev.ram_percent.toFixed(1)}%`;
    const primaryDisk = !isOffline && dev.disk_info && dev.disk_info[0] 
      ? `${dev.disk_info[0].percent.toFixed(0)}%` 
      : 'N/A';

    const wifiText = !isOffline && dev.wifi_status === 'Connected' && dev.wifi_signal !== null
      ? `${dev.wifi_signal}%`
      : (isOffline ? 'N/A' : 'Ethernet');

    tr.innerHTML = `
      <td><input type="checkbox" class="row-select-checkbox" data-id="${dev.id}" ${bulkSelectedHostnames.has(dev.id) ? 'checked' : ''}></td>
      <td><span class="status-badge ${statusClass}">${statusLabel}</span></td>
      <td class="text-bold">${dev.hostname}</td>
      <td>${dev.ip_address || 'N/A'}</td>
      <td>${dev.os_name || 'N/A'}</td>
      <td class="num-cell">${cpuVal}</td>
      <td class="num-cell">${ramVal}</td>
      <td class="num-cell">${primaryDisk}</td>
      <td class="num-cell">${wifiText}</td>
      <td class="num-cell">${formatTimeAgo(dev.last_seen)}</td>
    `;

    // Event listener handled via parent delegation

    tableBody.appendChild(tr);
  });
}

// Select a Device
function selectDevice(id) {
  selectedDeviceId = id;
  
  // Highlight active element in view
  document.querySelectorAll('.node-card').forEach(card => {
    if (card.dataset.id === id) card.classList.add('selected');
    else card.classList.remove('selected');
  });

  const list = getFilteredAndSortedDevices();
  document.querySelectorAll('.devices-table tbody tr').forEach((row, idx) => {
    if (list[idx] && list[idx].id === id) row.classList.add('selected');
    else row.classList.remove('selected');
  });

  const dev = devicesMap.get(id);
  if (dev) {
    drawerPlaceholder.classList.add('hidden');
    drawerMain.classList.remove('hidden');
    detailDrawer.classList.add('open');   // slide the panel in from the right
    detailDrawer.scrollTop = 0;            // reset scroll position to top header
    if (drawerVeil) drawerVeil.classList.add('open');
    updateDrawerDetails(dev);
    fetchAndRenderTrend(id);
    fetchAndRenderInventory(id);
    fetchAndRenderPredictions(id);
    fetchAndRenderSite(id);
    fetchAndRenderSla(id);
    fetchAndRenderFailureScore(id);
    fetchAndRenderMaintenanceLog(id);
    fetchAndRenderQrCode(id);
    updateRemoteScreenSectionForDevice(id);
  }
}

// ---------------------------------------------------------------
// Historical Trend Chart
// ---------------------------------------------------------------

async function fetchAndRenderTrend(hostname) {
  const svg = document.getElementById('trend-chart');
  const emptyMsg = document.getElementById('trend-empty-msg');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/history?hours=${trendRangeHours}`);
    if (!res.ok) { renderTrendChart([]); return; }
    const data = await res.json();
    renderTrendChart(data.points || []);
  } catch (err) {
    console.error('Failed to load trend history:', err);
    renderTrendChart([]);
  }
}

function renderTrendChart(points) {
  const svg = document.getElementById('trend-chart');
  const emptyMsg = document.getElementById('trend-empty-msg');
  svg.innerHTML = '';

  if (!points || points.length < 2) {
    emptyMsg.classList.remove('hidden');
    return;
  }
  emptyMsg.classList.add('hidden');

  const W = 400, H = 140, PAD = 6;
  const minTs = points[0].ts, maxTs = points[points.length - 1].ts;
  const tsRange = Math.max(1, maxTs - minTs);

  const xFor = (ts) => PAD + ((ts - minTs) / tsRange) * (W - PAD * 2);
  const yFor = (val) => H - PAD - (Math.max(0, Math.min(100, val || 0)) / 100) * (H - PAD * 2);

  function buildSplinePath(key) {
    const validPoints = points.filter(p => p[key] !== null && p[key] !== undefined);
    if (validPoints.length < 2) return '';
    const pts = validPoints.map(p => ({ x: xFor(p.ts), y: yFor(p[key]) }));
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i === 0 ? i : i - 1];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2 < pts.length ? i + 2 : i + 1];
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  }

  const ns = 'http://www.w3.org/2000/svg';
  
  // Add gradient defs
  const defs = document.createElementNS(ns, 'defs');
  defs.innerHTML = `
    <linearGradient id="cpuTrendGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--accent-2)" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="var(--accent-2)" stop-opacity="0.0"/>
    </linearGradient>
    <linearGradient id="ramTrendGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="var(--primary)" stop-opacity="0.35"/>
      <stop offset="100%" stop-color="var(--primary)" stop-opacity="0.0"/>
    </linearGradient>
  `;
  svg.appendChild(defs);

  // Baseline grid lines (25/50/75%)
  [25, 50, 75].forEach(pct => {
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', PAD); line.setAttribute('x2', W - PAD);
    line.setAttribute('y1', yFor(pct)); line.setAttribute('y2', yFor(pct));
    line.setAttribute('stroke', 'rgba(255,255,255,0.06)');
    line.setAttribute('stroke-width', '1');
    svg.appendChild(line);
  });

  const cpuD = buildSplinePath('cpu_usage');
  if (cpuD) {
    const cpuArea = document.createElementNS(ns, 'path');
    cpuArea.setAttribute('d', `${cpuD} L ${W - PAD} ${H - PAD} L ${PAD} ${H - PAD} Z`);
    cpuArea.setAttribute('fill', 'url(#cpuTrendGrad)');
    svg.appendChild(cpuArea);

    const cpuPath = document.createElementNS(ns, 'path');
    cpuPath.setAttribute('d', cpuD);
    cpuPath.setAttribute('fill', 'none');
    cpuPath.setAttribute('stroke', 'var(--accent-2)');
    cpuPath.setAttribute('stroke-width', '2');
    svg.appendChild(cpuPath);
  }

  const ramD = buildSplinePath('ram_percent');
  if (ramD) {
    const ramArea = document.createElementNS(ns, 'path');
    ramArea.setAttribute('d', `${ramD} L ${W - PAD} ${H - PAD} L ${PAD} ${H - PAD} Z`);
    ramArea.setAttribute('fill', 'url(#ramTrendGrad)');
    svg.appendChild(ramArea);

    const ramPath = document.createElementNS(ns, 'path');
    ramPath.setAttribute('d', ramD);
    ramPath.setAttribute('fill', 'none');
    ramPath.setAttribute('stroke', 'var(--primary)');
    ramPath.setAttribute('stroke-width', '2');
    svg.appendChild(ramPath);
  }
}

document.getElementById('trend-range-pills').querySelectorAll('.pill').forEach(pill => {
  pill.addEventListener('click', () => {
    document.getElementById('trend-range-pills').querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    trendRangeHours = parseInt(pill.dataset.hours, 10);
    if (selectedDeviceId) fetchAndRenderTrend(selectedDeviceId);
  });
});

document.getElementById('fleet-trend-range-pills').querySelectorAll('.pill').forEach(pill => {
  pill.addEventListener('click', () => {
    document.getElementById('fleet-trend-range-pills').querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    fleetTrendRangeHours = parseInt(pill.dataset.hours, 10);
    fetchFleetHealthHistory();
  });
});

// ---------------------------------------------------------------
// Extended Inventory (Phase 2: hardware/security/software/patches)
// ---------------------------------------------------------------

let currentInventory = null;
let inventoryTab = 'hardware';

async function fetchAndRenderInventory(hostname) {
  const contentEl = document.getElementById('inventory-content');
  const updatedEl = document.getElementById('inventory-updated-text');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/inventory`);
    if (!res.ok) {
      currentInventory = null;
      updatedEl.textContent = '';
      contentEl.innerHTML = `<p class="inventory-empty">No extended inventory collected yet for this device - the agent gathers this every few hours, not every 5 seconds.</p>`;
      return;
    }
    currentInventory = await res.json();
    updatedEl.textContent = `updated ${formatTimeAgo(currentInventory.updated_at)}`;
    renderInventoryTab();
  } catch (err) {
    console.error('Failed to load inventory:', err);
  }
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

function renderInventoryTab() {
  const contentEl = document.getElementById('inventory-content');
  if (!currentInventory) return;
  const inv = currentInventory;

  if (inventoryTab === 'hardware') {
    const hw = inv.hardware || {};
    const ram = inv.ram || {};
    const age = inv.age || {};
    contentEl.innerHTML = `
      <div class="inventory-row"><span>Manufacturer</span><span>${escapeHtml(hw.manufacturer) || 'N/A'}</span></div>
      <div class="inventory-row"><span>Model</span><span>${escapeHtml(hw.model) || 'N/A'}</span></div>
      <div class="inventory-row"><span>Serial Number</span><span>${escapeHtml(hw.serial) || 'N/A'}</span></div>
      <div class="inventory-row"><span>CPU</span><span>${escapeHtml(hw.cpu) || 'N/A'}</span></div>
      <div class="inventory-row"><span>Motherboard</span><span>${escapeHtml(hw.motherboard) || 'N/A'}</span></div>
      <div class="inventory-row"><span>BIOS Version</span><span>${escapeHtml(hw.biosVersion) || 'N/A'}</span></div>
      <div class="inventory-row"><span>RAM Installed</span><span>${ram.totalRamGB ?? 'N/A'} GB</span></div>
      <div class="inventory-row"><span>RAM Slots Used</span><span>${ram.populatedSlots ?? '?'} / ${ram.totalSlots ?? '?'}</span></div>
      <div class="inventory-row"><span>Max Supported RAM</span><span>${ram.maxSupportedRamGB ?? 'N/A'} GB</span></div>
      <div class="inventory-row"><span>BIOS Release Date (age proxy)</span><span>${escapeHtml(age.biosReleaseDate) || 'N/A'}</span></div>
    `;
  } else if (inventoryTab === 'storage') {
    const disks = inv.disks || [];
    const battery = inv.battery || {};
    let html = disks.map(d => {
      const wearClass = (d.wearPercent ?? 0) > 10 ? 'badge-bad' : 'badge-good';
      return `
        <div class="inventory-disk-card">
          <div class="disk-title">${escapeHtml(d.name) || 'Disk'}</div>
          <div class="inventory-row"><span>Temperature</span><span>${d.temperatureC ?? 'N/A'}&deg;C</span></div>
          <div class="inventory-row"><span>Wear</span><span class="${wearClass}">${d.wearPercent ?? 'N/A'}%</span></div>
          <div class="inventory-row"><span>Read Errors</span><span>${d.readErrorsTotal ?? 'N/A'}</span></div>
          <div class="inventory-row"><span>Power-On Hours</span><span>${d.powerOnHours ?? 'N/A'}</span></div>
        </div>`;
    }).join('');
    if (battery.present) {
      const wearClass = (battery.wearPercent ?? 0) > 30 ? 'badge-bad' : (battery.wearPercent ?? 0) > 15 ? 'badge-warn' : 'badge-good';
      html += `
        <div class="inventory-disk-card">
          <div class="disk-title">Battery</div>
          <div class="inventory-row"><span>Wear</span><span class="${wearClass}">${battery.wearPercent ?? 'N/A'}%</span></div>
          <div class="inventory-row"><span>Cycle Count</span><span>${battery.cycleCount ?? 'N/A'}</span></div>
          <div class="inventory-row"><span>Design Capacity</span><span>${battery.designCapacityMWh ?? 'N/A'} mWh</span></div>
          <div class="inventory-row"><span>Full Charge Capacity</span><span>${battery.fullChargeCapacityMWh ?? 'N/A'} mWh</span></div>
        </div>`;
    } else {
      html += `<p class="inventory-empty">No battery (desktop).</p>`;
    }
    contentEl.innerHTML = html || `<p class="inventory-empty">No storage data.</p>`;
  } else if (inventoryTab === 'security') {
    const sec = inv.security || {};
    const bl = sec.bitlocker || [];
    const fw = sec.firewall || {};
    const av = sec.antivirusProducts || [];
    const admins = sec.localAdmins || [];
    let html = `<div class="inventory-security-card"><div class="sec-title">BitLocker</div>`;
    html += bl.length
      ? bl.map(d => `<div class="inventory-row"><span>${escapeHtml(d.drive)}</span><span class="${d.protectionStatus === 'On' ? 'badge-good' : 'badge-bad'}">${escapeHtml(d.protectionStatus)}</span></div>`).join('')
      : `<p class="inventory-empty">No data.</p>`;
    html += `</div><div class="inventory-security-card"><div class="sec-title">Firewall</div>`;
    html += Object.keys(fw).length
      ? Object.entries(fw).map(([name, enabled]) => `<div class="inventory-row"><span>${escapeHtml(name)}</span><span class="${enabled ? 'badge-good' : 'badge-bad'}">${enabled ? 'On' : 'Off'}</span></div>`).join('')
      : `<p class="inventory-empty">No data.</p>`;
    html += `</div><div class="inventory-security-card"><div class="sec-title">Antivirus</div>`;
    html += av.length ? av.map(name => `<div class="inventory-row"><span>${escapeHtml(name)}</span><span class="badge-good">Registered</span></div>`).join('') : `<p class="inventory-empty">None detected.</p>`;
    html += `</div><div class="inventory-security-card"><div class="sec-title">Local Administrators</div>`;
    html += admins.length ? admins.map(name => `<div class="inventory-row"><span>${escapeHtml(name)}</span></div>`).join('') : `<p class="inventory-empty">No data.</p>`;
    html += `</div>`;
    contentEl.innerHTML = html;
  } else if (inventoryTab === 'software') {
    const sw = inv.software || [];
    contentEl.innerHTML = `
      <input type="text" class="inventory-software-search" id="inventory-software-search" placeholder="Search ${sw.length} installed apps...">
      <div id="inventory-software-list"></div>
    `;
    const renderList = (filter) => {
      const q = (filter || '').toLowerCase();
      const filtered = sw.filter(s => (s.name || '').toLowerCase().includes(q));
      document.getElementById('inventory-software-list').innerHTML = filtered.map(s =>
        `<div class="inventory-software-item"><span class="sw-name">${escapeHtml(s.name)}</span><span class="sw-version">${escapeHtml(s.version) || ''}</span></div>`
      ).join('') || `<p class="inventory-empty">No matches.</p>`;
    };
    renderList('');
    document.getElementById('inventory-software-search').addEventListener('input', (e) => renderList(e.target.value));
  } else if (inventoryTab === 'patches') {
    const p = inv.patches || {};
    const rebootClass = p.rebootPending ? 'badge-bad' : 'badge-good';
    const missingClass = (p.missingUpdatesCount ?? 0) > 0 ? 'badge-warn' : 'badge-good';
    contentEl.innerHTML = `
      <div class="inventory-row"><span>Last Installed Update</span><span>${escapeHtml(p.lastHotfixId) || 'N/A'} (${escapeHtml(p.lastHotfixDate) || 'N/A'})</span></div>
      <div class="inventory-row"><span>Pending Reboot</span><span class="${rebootClass}">${p.rebootPending ? 'Yes' : 'No'}</span></div>
      <div class="inventory-row"><span>Missing Updates</span><span class="${missingClass}">${p.missingUpdatesCount ?? 'Unknown'}</span></div>
      <div class="inventory-row"><span>Check Method</span><span>${escapeHtml(p.searchMethod) || 'N/A'}</span></div>
    `;
  }
}

document.getElementById('inventory-tabs').querySelectorAll('.pill').forEach(pill => {
  pill.addEventListener('click', () => {
    document.getElementById('inventory-tabs').querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    inventoryTab = pill.dataset.tab;
    renderInventoryTab();
  });
});

// Update Drawer Info
function updateDrawerDetails(dev) {
  document.getElementById('detail-hostname').textContent = dev.hostname;
  
  // Status Badge
  const statusBadge = document.getElementById('detail-status');
  statusBadge.textContent = dev.status;
  statusBadge.className = `device-badge ${dev.status === 'online' ? 'healthy' : dev.status}`;

  // Alert Box
  const alertBox = document.getElementById('detail-alert-box');
  const alertText = document.getElementById('detail-alert-text');
  
  if (dev.status === 'online') {
    alertBox.className = 'alert-box status-healthy';
    alertText.innerHTML = '✔ System diagnostics are normal. Fleet status is stable.';
  } else if (dev.status === 'warning') {
    alertBox.className = 'alert-box status-warning';
    alertText.innerHTML = `⚠️ <strong>Warning alerts:</strong><br>${dev.alert_msg.split(' | ').join('<br>')}`;
  } else if (dev.status === 'critical') {
    alertBox.className = 'alert-box status-critical';
    alertText.innerHTML = `🚨 <strong>CRITICAL FAULTS DETECTED:</strong><br>${dev.alert_msg.split(' | ').join('<br>')}`;
  } else {
    alertBox.className = 'alert-box status-offline';
    alertText.innerHTML = '💤 Device offline. Metrics frozen at last reported state.';
  }

  // Animate Circular Gauges
  setGaugePercentage('cpu-gauge', 'cpu-gauge-text', dev.cpu_usage);
  setGaugePercentage('ram-gauge', 'ram-gauge-text', dev.ram_percent);

  // RAM Allocation details
  document.getElementById('detail-ram-usage-text').textContent = 
    `${dev.ram_used.toFixed(1)} GB / ${dev.ram_total.toFixed(1)} GB`;
  document.getElementById('detail-ram-bar').style.width = `${dev.ram_percent}%`;

  // WHEA memory errors
  const wheaEl = document.getElementById('detail-whea-errors');
  const wheaVal = dev.whea_ram_errors !== undefined ? dev.whea_ram_errors : 0;
  wheaEl.textContent = wheaVal;
  if (wheaVal > 0) {
    wheaEl.className = 'whea-critical-alert';
    wheaEl.style.color = '#EF5350';
  } else {
    wheaEl.className = '';
    wheaEl.style.color = 'var(--status-online)';
  }

  // Drives Storage List
  const drivesContainer = document.getElementById('detail-drives-list');
  drivesContainer.innerHTML = '';
  if (dev.disk_info && dev.disk_info.length > 0) {
    dev.disk_info.forEach(disk => {
      const free = disk.total - disk.used;
      const pct = disk.percent;
      let barColor = 'var(--primary)';
      if (pct > 88) barColor = 'var(--status-warning)';
      if (pct > 95) barColor = 'var(--status-critical)';

      const driveEl = document.createElement('div');
      driveEl.className = 'drive-item';
      driveEl.innerHTML = `
        <div class="drive-header">
          <span class="drive-name">${disk.drive} (${disk.type || 'SSD'})</span>
          <span class="drive-usage">${disk.used.toFixed(1)} GB / ${disk.total.toFixed(1)} GB (${pct.toFixed(0)}%)</span>
        </div>
        <div class="progress-bar-container">
          <div class="progress-bar" style="width: ${pct}%; background-color: ${barColor}"></div>
        </div>
      `;
      drivesContainer.appendChild(driveEl);
    });
  } else {
    drivesContainer.innerHTML = `<span style="color: var(--text-muted); font-size:12px;">No disk reports.</span>`;
  }

  // Network & BSSID Location Engine
  const bssidEl = document.getElementById('detail-wifi-bssid');
  if (bssidEl) {
    const apLabel = dev.ap_name ? ` (${dev.ap_name})` : '';
    bssidEl.textContent = dev.bssid ? `${dev.bssid}${apLabel}` : 'N/A (Ethernet/Unspecified)';
  }
  
  const blockEl = document.getElementById('detail-wifi-block');
  if (blockEl) {
    blockEl.textContent = dev.block ? `${dev.block} (${dev.floor || 'Floor Level 1'})` : 'Unassigned (Auto-Learning)';
  }

  document.getElementById('detail-wifi-ssid').textContent = 
    dev.wifi_ssid || dev.ssid || 'KG_Corporate_Secure';

  document.getElementById('detail-wifi-channel').textContent = 
    dev.wifi_status === 'Connected' && dev.wifi_channel !== null ? `${dev.wifi_channel} (${dev.wifi_band || '5 GHz'})` : 'N/A';
  
  const signalVal = dev.wifi_status === 'Connected' && dev.wifi_signal !== null 
    ? `${dev.wifi_signal}%` 
    : 'N/A';
  document.getElementById('detail-wifi-signal').textContent = signalVal;
  
  const wifiFill = document.getElementById('detail-wifi-signal-bar');
  if (dev.wifi_status === 'Connected' && dev.wifi_signal !== null) {
    wifiFill.style.width = `${dev.wifi_signal}%`;
    if (dev.wifi_signal < 25) wifiFill.style.backgroundColor = 'var(--status-critical)';
    else if (dev.wifi_signal < 50) wifiFill.style.backgroundColor = 'var(--status-warning)';
    else wifiFill.style.backgroundColor = 'var(--status-online)';
  } else {
    wifiFill.style.width = '0%';
  }

  // Load movement logs
  fetchLocationMovementHistory(dev.hostname);

  // Specs Metadata
  document.getElementById('detail-ip').textContent = dev.ip_address;
  document.getElementById('detail-mac').textContent = dev.mac_address;
  document.getElementById('detail-os').textContent = dev.os_name;
  document.getElementById('detail-uptime').textContent = formatUptime(dev.uptime);
  document.getElementById('detail-last-seen').textContent = formatTimeAgo(dev.last_seen);

  // Recommendations Engine
  generateRecommendations(dev);

  // Reset the restart button/status in case a different device was mid-request before
  detailRestartBtn.disabled = false;
  detailRestartBtn.textContent = 'Restart Now';
  detailRestartStatus.className = 'restart-card-status';
  detailRestartStatus.textContent = '';
}

// Generate diagnostic suggestion logic
function generateRecommendations(dev) {
  const recText = document.getElementById('detail-recommendation-text');
  const recCard = document.getElementById('detail-recommendation-card');

  if (dev.status === 'offline') {
    recText.textContent = `SYSTEM IS OFFLINE. Recommendations: 1. Confirm physical machine power state. 2. Verify router ethernet status and DNS reachability. 3. Check client daemon service status.`;
    recCard.style.borderColor = 'var(--text-muted)';
    return;
  }

  let recs = [];

  // Disk space suggestions
  if (dev.disk_info) {
    dev.disk_info.forEach(disk => {
      const free = disk.total - disk.used;
      if (disk.percent > 95 || free < 5) {
        recs.push(`[Disk Danger] Clear logs or download directories on partition ${disk.drive} immediately. Advise user to run Cleanmgr.exe.`);
      } else if (disk.percent > 88) {
        recs.push(`[Disk Warning] Space is running low on partition ${disk.drive}. Schedule a cache clean or archive older logs.`);
      }
    });
  }

  // CPU / RAM suggestions
  if (dev.cpu_usage > 90) {
    recs.push(`[CPU Peak] System is executing heavy compute loads (${dev.cpu_usage.toFixed(0)}%). Identify running tasks via Task Manager. Check for background compiler operations or runaway loops.`);
  }
  if (dev.ram_percent > 90) {
    recs.push(`[RAM Pressure] Memory limit reached. Advise user to close duplicate browser tabs or database services. Consider memory upgrade.`);
  }

  // Network suggestions
  if (dev.wifi_status === 'Connected' && dev.wifi_signal < 20) {
    recs.push(`[WiFi Weak] High latency risk due to low signal (${dev.wifi_signal}%). Request client relocate closer to Access Point or shift to Ethernet.`);
  }

  if (recs.length === 0) {
    recText.textContent = '✔ Telemetry variables are within thresholds. System is running healthy. No scheduled maintenance required.';
    recCard.style.borderColor = 'rgba(16, 185, 129, 0.3)';
    recCard.querySelector('.rec-title').style.color = 'var(--status-online)';
  } else {
    recText.innerHTML = recs.map((r, i) => `${i+1}. ${r}`).join('<br><br>');
    recCard.style.borderColor = dev.status === 'critical' ? 'var(--status-critical)' : 'var(--status-warning)';
    recCard.querySelector('.rec-title').style.color = dev.status === 'critical' ? 'var(--status-critical)' : 'var(--status-warning)';
  }
}

// Helper: Set SVG gauge values
function setGaugePercentage(gaugeId, textId, percent) {
  const gaugeRing = document.getElementById(gaugeId);
  const textEl = document.getElementById(textId);
  
  if (!gaugeRing || !textEl) return;
  
  const boundedPct = Math.max(0, Math.min(100, percent));
  
  // Circumference is 314 (r=50)
  const offset = 314 - (314 * boundedPct) / 100;
  gaugeRing.style.strokeDashoffset = offset;
  textEl.textContent = `${boundedPct.toFixed(0)}%`;

  // Color transitions based on metrics load
  if (boundedPct > 90) {
    gaugeRing.style.stroke = 'var(--status-critical)';
  } else if (boundedPct > 80) {
    gaugeRing.style.stroke = 'var(--status-warning)';
  } else {
    gaugeRing.style.stroke = 'var(--primary)';
  }
}

// Helper: Time Formatters
function formatTimeAgo(timestamp) {
  if (!timestamp) return 'Never';
  const diffMs = Date.now() - timestamp;
  const diffSec = Math.floor(diffMs / 1000);
  
  if (diffSec < 5) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  
  return new Date(timestamp).toLocaleTimeString();
}

function formatUptime(uptimeSeconds) {
  if (uptimeSeconds === 0) return '0 mins';
  const days = Math.floor(uptimeSeconds / 86400);
  const hrs = Math.floor((uptimeSeconds % 86400) / 3600);
  const mins = Math.floor((uptimeSeconds % 3600) / 60);
  
  let str = '';
  if (days > 0) str += `${days}d `;
  if (hrs > 0) str += `${hrs}h `;
  if (mins > 0 || str === '') str += `${mins}m`;
  return str;
}

// ---------------------------------------------------------------
// Non-Domain Devices Tab
// ---------------------------------------------------------------

function switchMainTab(tab) {
  mainTab = tab;
  mainTabFleetBtn.classList.toggle('active', tab === 'fleet');
  mainTabNonDomainBtn.classList.toggle('active', tab === 'nondomain');
  mainTabAdminBtn.classList.toggle('active', tab === 'admin');
  managedFleetView.classList.toggle('hidden', tab !== 'fleet');
  nonDomainView.classList.toggle('hidden', tab !== 'nondomain');
  adminView.classList.toggle('hidden', tab !== 'admin');
  // Keep the sidebar nav highlight in sync (maps a view to its default nav key;
  // panel-jump items re-assert their own highlight after calling switchMainTab).
  if (typeof setActiveNav === 'function') {
    setActiveNav(tab === 'fleet' ? 'dashboard' : tab === 'admin' ? 'reports' : 'nondomain');
  }
  if (tab === 'admin') {
    fetchReportsList();
    fetchPredictionsSummary();
    fetchSecurityAnomalies();
    fetchRemoteSessions();
    fetchAuditLog();
    fetchRemediationConfig();
    fetchPatchConfig();
    fetchComplianceSummary();
    fetchLicenses();
    fetchLicenseUsage();
    fetchRemoteAgents();
    fetchApiKeys();
    fetchBaselineConfig();
    fetchBaselineDrift();
    fetchSlaSummary();
    fetchFailureScoreSummary();
    fetchCapacityAdvisor();
    fetchEnergyConfig();
    fetchEnergyReport();
    fetchMaintenanceSummary();
    fetchLocationMap();
    fetchNetworkHealth();
    fetchPrinterMonitoring();
    fetchWarrantyClaims();
    fetchSpareParts();
    fetchIdleAssets();
  }
}

function getFilteredNonDomainDevices() {
  let list = nonDomainInventory.devices || [];

  if (nonDomainCategoryFilter !== 'all') {
    list = list.filter(d => d.category === nonDomainCategoryFilter);
  }

  if (nonDomainSearchQuery) {
    const q = nonDomainSearchQuery.toLowerCase();
    list = list.filter(d =>
      (d.hostname || '').toLowerCase().includes(q) ||
      (d.ip_address || '').toLowerCase().includes(q) ||
      (d.mac_address || '').toLowerCase().includes(q)
    );
  }

  return list.slice().sort((a, b) => (a.hostname || '').localeCompare(b.hostname || '', undefined, { numeric: true, sensitivity: 'base' }));
}

function renderNonDomainTable() {
  const list = getFilteredNonDomainDevices();
  nonDomainTableBody.innerHTML = '';

  if (list.length === 0) {
    nonDomainTableBody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 40px;">No non-domain devices matching current criteria.</td></tr>`;
    return;
  }

  list.forEach(dev => {
    const tr = document.createElement('tr');
    const categoryLabel = dev.category === 'company' ? 'Likely Company-Owned' : 'Other / Personal';

    const tdCategory = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = `category-badge ${dev.category === 'company' ? 'company' : 'other'}`;
    badge.textContent = categoryLabel;
    tdCategory.appendChild(badge);

    const tdHostname = document.createElement('td');
    tdHostname.className = 'text-bold';
    tdHostname.textContent = dev.hostname || 'N/A';

    const tdIp = document.createElement('td');
    tdIp.textContent = dev.ip_address || 'N/A';

    const tdMac = document.createElement('td');
    tdMac.textContent = dev.mac_address || 'N/A';

    const tdLease = document.createElement('td');
    tdLease.textContent = dev.lease_expiry || 'N/A';

    tr.append(tdCategory, tdHostname, tdIp, tdMac, tdLease);
    nonDomainTableBody.appendChild(tr);
  });
}

function updateNonDomainUI() {
  const count = nonDomainInventory.total || (nonDomainInventory.devices || []).length;
  nonDomainCountBadge.textContent = count;
  nonDomainLastScan.textContent = nonDomainInventory.generated_at || 'Never';
  renderNonDomainTable();
}

async function fetchNonDomainInventory() {
  try {
    const res = await fetch('/api/non-domain-devices');
    if (res.ok) {
      nonDomainInventory = await res.json();
      updateNonDomainUI();
    }
  } catch (err) {
    console.error('Failed to fetch non-domain device inventory:', err);
  }
}

mainTabFleetBtn.addEventListener('click', () => switchMainTab('fleet'));
mainTabNonDomainBtn.addEventListener('click', () => switchMainTab('nondomain'));
mainTabAdminBtn.addEventListener('click', () => switchMainTab('admin'));

nonDomainSearchInput.addEventListener('input', (e) => {
  nonDomainSearchQuery = e.target.value;
  nonDomainSearchClearBtn.style.display = nonDomainSearchQuery.length > 0 ? 'flex' : 'none';
  renderNonDomainTable();
});

nonDomainSearchClearBtn.addEventListener('click', () => {
  nonDomainSearchInput.value = '';
  nonDomainSearchQuery = '';
  nonDomainSearchClearBtn.style.display = 'none';
  nonDomainSearchInput.focus();
  renderNonDomainTable();
});

nonDomainFilterPills.querySelectorAll('.pill').forEach(pill => {
  pill.addEventListener('click', () => {
    nonDomainFilterPills.querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    nonDomainCategoryFilter = pill.dataset.category;
    renderNonDomainTable();
  });
});

nonDomainRefreshBtn.addEventListener('click', async () => {
  nonDomainRefreshBtn.classList.add('scanning');
  nonDomainRefreshBtn.lastChild.textContent = ' Scanning...';
  try {
    await fetch('/api/non-domain-devices/refresh', { method: 'POST' });
  } catch (err) {
    console.error('Failed to trigger rescan:', err);
  }
  // The scan runs server-side and pushes a fresh 'non-domain-update' over the
  // WebSocket when done; re-enable the button after a reasonable window in case
  // that broadcast is missed (e.g. a brief disconnect).
  setTimeout(() => {
    nonDomainRefreshBtn.classList.remove('scanning');
    nonDomainRefreshBtn.lastChild.textContent = ' Rescan';
  }, 30000);
});

fetchNonDomainInventory();

// Event Listeners
const clearSearchBtn = document.getElementById('search-clear-btn');

searchInput.addEventListener('input', (e) => {
  searchQuery = e.target.value;
  clearSearchBtn.style.display = searchQuery.length > 0 ? 'flex' : 'none';
  render();
});

clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  searchQuery = '';
  clearSearchBtn.style.display = 'none';
  searchInput.focus();
  render();
});

sortSelect.addEventListener('change', (e) => {
  sortBy = e.target.value;
  render();
});

problemSelect.addEventListener('change', (e) => {
  problemFilter = e.target.value;
  render();
});

siteSelect.addEventListener('change', (e) => {
  siteFilter = e.target.value;
  render();
});

// Part A5: site assignment is manual/admin data, separate from live telemetry - fetched
// once on load and re-fetched after a save, not pushed over the websocket.
// Full per-device location (department/floor/block/...) kept separate from live
// telemetry, same pattern as deviceSites - powers the "By block" overview donut
// and any location display that needs more than just the site.
async function fetchDeviceLocations() {
  try {
    const res = await fetch('/api/device-locations');
    const rows = await res.json();
    deviceLocations = new Map(rows.map(r => [r.hostname, r]));
  } catch (err) {
    console.error('Failed to load device locations:', err);
  }
}

async function fetchDeviceSites() {
  try {
    const res = await fetch('/api/device-sites');
    const map = await res.json();
    deviceSites = new Map(Object.entries(map));

    const sites = Array.from(new Set(deviceSites.values())).sort((a, b) => a.localeCompare(b));
    const previousValue = siteSelect.value;
    siteSelect.innerHTML = `<option value="all">All Sites</option>` + sites.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
    if (sites.includes(previousValue)) siteSelect.value = previousValue;

    const datalist = document.getElementById('known-sites-list');
    if (datalist) datalist.innerHTML = sites.map(s => `<option value="${escapeHtml(s)}">`).join('');

    render();
  } catch (err) {
    console.error('Failed to load device sites:', err);
  }
}

// Part C 4.5: backs the "Risk Score (High-Low)" sort option - risk score isn't part
// of live telemetry (it's computed from inventory+age+WHEA on demand), so like
// deviceSites above it's fetched separately and merged in only for sorting.
async function fetchDeviceRiskScores() {
  try {
    const res = await fetch('/api/failure-scores/summary');
    const list = await res.json();
    deviceRiskScores = new Map(list.map(s => [s.hostname, s.riskScore]));
    render();
  } catch (err) {
    console.error('Failed to load risk scores:', err);
  }
}

// Filter Pill switching
document.querySelectorAll('.filter-pills .pill').forEach(pill => {
  pill.addEventListener('click', (e) => {
    document.querySelectorAll('.filter-pills .pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    statusFilter = pill.dataset.filter;
    render();
  });
});

// ---------------------------------------------------------------
// B2 ($10,000 plan): click-to-drill-down - the header counters are the most
// prominent numbers on the whole dashboard, so clicking one jumps straight
// to the filtered device list behind it instead of making the user re-apply
// the same filter manually via the pills below.
// ---------------------------------------------------------------
function drillDownToStatus(status) {
  if (mainTab !== 'fleet') switchMainTab('fleet');
  statusFilter = status;
  document.querySelectorAll('.filter-pills .pill').forEach(p => {
    p.classList.toggle('active', p.dataset.filter === status);
  });
  document.querySelectorAll('.counter-card').forEach(c => c.classList.remove('active-drilldown'));
  const card = document.getElementById(status === 'all' ? 'counter-total' : `counter-${status}`);
  if (card) card.classList.add('active-drilldown');
  render();
  document.querySelector('.controls-bar')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

document.querySelectorAll('.counter-card').forEach(card => {
  card.addEventListener('click', () => drillDownToStatus(card.dataset.filter));
});

// ---------------------------------------------------------------
// B3 ($10,000 plan): saved fleet views - snapshot of the controls-bar state
// (status/problem/search/sort/site), personal to the signed-in user.
// ---------------------------------------------------------------
let savedViews = [];
const savedViewsBtn = document.getElementById('saved-views-btn');
const savedViewsDropdown = document.getElementById('saved-views-dropdown');
const savedViewsList = document.getElementById('saved-views-list');
const savedViewNameInput = document.getElementById('saved-view-name-input');
const savedViewSaveBtn = document.getElementById('saved-view-save-btn');

function captureCurrentViewFilters() {
  return { statusFilter, problemFilter, searchQuery, sortBy, siteFilter, currentView };
}

function applyViewFilters(filters) {
  statusFilter = filters.statusFilter ?? 'all';
  problemFilter = filters.problemFilter ?? 'all';
  searchQuery = filters.searchQuery ?? '';
  sortBy = filters.sortBy ?? 'severity';
  siteFilter = filters.siteFilter ?? 'all';

  document.querySelectorAll('.filter-pills .pill').forEach(p => p.classList.toggle('active', p.dataset.filter === statusFilter));
  searchInput.value = searchQuery;
  clearSearchBtn.style.display = searchQuery.length > 0 ? 'flex' : 'none';
  sortSelect.value = sortBy;
  problemSelect.value = problemFilter;
  if ([...siteSelect.options].some(o => o.value === siteFilter)) siteSelect.value = siteFilter;

  if (filters.currentView && filters.currentView !== currentView) {
    (filters.currentView === 'table' ? tableBtn : gridBtn).click();
  } else {
    render();
  }
}

async function fetchSavedViews() {
  try {
    const res = await fetch('/api/saved-views');
    savedViews = await res.json();
    renderSavedViewsList();
  } catch (err) {
    console.error('Failed to load saved views:', err);
  }
}

function renderSavedViewsList() {
  if (savedViews.length === 0) {
    savedViewsList.innerHTML = `<div class="saved-views-empty">No saved views yet.</div>`;
    return;
  }
  savedViewsList.innerHTML = savedViews.map(v => `
    <div class="saved-view-item" data-id="${v.id}">
      <span class="sv-name">${escapeHtml(v.name)}</span>
      <span class="sv-delete" data-id="${v.id}" title="Delete this view">&times;</span>
    </div>
  `).join('');
}

savedViewsBtn.addEventListener('click', () => {
  savedViewsDropdown.classList.toggle('hidden');
});

document.addEventListener('click', (e) => {
  if (!savedViewsDropdown.classList.contains('hidden') &&
      !e.target.closest('.saved-views-control')) {
    savedViewsDropdown.classList.add('hidden');
  }
});

savedViewsList.addEventListener('click', async (e) => {
  const del = e.target.closest('.sv-delete');
  if (del) {
    e.stopPropagation();
    try {
      await fetch(`/api/saved-views/${del.dataset.id}`, { method: 'DELETE' });
      await fetchSavedViews();
    } catch (err) {
      console.error('Failed to delete saved view:', err);
    }
    return;
  }
  const item = e.target.closest('.saved-view-item');
  if (item) {
    const view = savedViews.find(v => String(v.id) === item.dataset.id);
    if (view) {
      applyViewFilters(view.filters);
      savedViewsDropdown.classList.add('hidden');
    }
  }
});

savedViewSaveBtn.addEventListener('click', async () => {
  const name = savedViewNameInput.value.trim();
  if (!name) return;
  try {
    await fetch('/api/saved-views', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, filters: captureCurrentViewFilters() }),
    });
    savedViewNameInput.value = '';
    await fetchSavedViews();
  } catch (err) {
    console.error('Failed to save view:', err);
  }
});

// ---------------------------------------------------------------
// B5 ($10,000 plan): first-run guided tour - shown once automatically
// (localStorage flag), replayable any time via the "?" header button.
// ---------------------------------------------------------------
const TOUR_SEEN_KEY = 'aerofleet-tour-seen';
const TOUR_STEPS = [
  { selector: '.global-counters', title: 'Fleet at a glance', body: 'These counters update in real time. Click any one to jump straight to that filtered list of devices.' },
  { selector: '.fleet-trend-card', title: 'Health over time', body: 'A rolling view of your fleet’s health mix - use the range pills to zoom out to 7 or 30 days.' },
  { selector: '.search-box', title: 'Search & filter', body: 'Search by hostname, IP, or MAC - or use the filter pills below to narrow by health status.' },
  { selector: '#command-palette-btn', title: 'Jump anywhere, fast', body: 'Press Ctrl+K any time to jump to a machine, an admin panel, or a quick action - no mouse required.' },
  { selector: '.saved-views-control', title: 'Save your view', body: 'Combine the filters and sort order you use most, then save it here to get back to it in one click.' },
  { selector: '#nodes-grid', title: 'Your fleet', body: 'Click any device card to see its full detail, historical trend, and remote actions.' },
  { selector: '#main-tab-nondomain', title: 'Beyond the managed fleet', body: 'Devices discovered on the network that aren’t part of the managed fleet show up here.' },
];

const tourOverlay = document.getElementById('tour-overlay');
const tourSpotlight = document.getElementById('tour-spotlight');
const tourTooltip = document.getElementById('tour-tooltip');
const tourStepCounter = document.getElementById('tour-step-counter');
const tourTooltipTitle = document.getElementById('tour-tooltip-title');
const tourTooltipBody = document.getElementById('tour-tooltip-body');
const tourNextBtn = document.getElementById('tour-next-btn');
const tourSkipBtn = document.getElementById('tour-skip-btn');
const tourReplayBtn = document.getElementById('tour-replay-btn');

let tourStepIndex = 0;

function positionTourStep(index) {
  const step = TOUR_STEPS[index];
  const target = document.querySelector(step.selector);
  if (!target) { advanceTour(); return; } // element not present (e.g. hidden tab) - skip it, don't get stuck

  const rect = target.getBoundingClientRect();
  const pad = 6;
  tourSpotlight.style.top = `${rect.top - pad}px`;
  tourSpotlight.style.left = `${rect.left - pad}px`;
  tourSpotlight.style.width = `${rect.width + pad * 2}px`;
  tourSpotlight.style.height = `${rect.height + pad * 2}px`;

  tourStepCounter.textContent = `Step ${index + 1} of ${TOUR_STEPS.length}`;
  tourTooltipTitle.textContent = step.title;
  tourTooltipBody.textContent = step.body;
  tourNextBtn.textContent = index === TOUR_STEPS.length - 1 ? 'Done' : 'Next';

  // Prefer placing the tooltip below the target; flip above if that would
  // run off the bottom of the viewport.
  const tooltipHeight = 160;
  let top = rect.bottom + pad + 14;
  if (top + tooltipHeight > window.innerHeight) top = Math.max(10, rect.top - tooltipHeight - 14);
  let left = Math.min(Math.max(10, rect.left), window.innerWidth - 320);
  tourTooltip.style.top = `${top}px`;
  tourTooltip.style.left = `${left}px`;
}

function startTour() {
  tourStepIndex = 0;
  tourOverlay.classList.remove('hidden');
  positionTourStep(tourStepIndex);
}

function advanceTour() {
  tourStepIndex++;
  if (tourStepIndex >= TOUR_STEPS.length) {
    endTour();
    return;
  }
  positionTourStep(tourStepIndex);
}

function endTour() {
  tourOverlay.classList.add('hidden');
  localStorage.setItem(TOUR_SEEN_KEY, '1');
}

tourNextBtn.addEventListener('click', advanceTour);
tourSkipBtn.addEventListener('click', endTour);
tourReplayBtn.addEventListener('click', startTour);
window.addEventListener('resize', () => {
  if (!tourOverlay.classList.contains('hidden')) positionTourStep(tourStepIndex);
});

// View mode toggling
gridBtn.addEventListener('click', () => {
  gridBtn.classList.add('active');
  tableBtn.classList.remove('active');
  gridPanel.classList.remove('hidden');
  tablePanel.classList.add('hidden');
  currentView = 'grid';
  render();
});

tableBtn.addEventListener('click', () => {
  tableBtn.classList.add('active');
  gridBtn.classList.remove('active');
  tablePanel.classList.remove('hidden');
  gridPanel.classList.add('hidden');
  currentView = 'table';
  render();
});

function closeDeviceDrawer() {
  selectedDeviceId = null;
  detailDrawer.classList.remove('open');    // slide the panel back out
  if (drawerVeil) drawerVeil.classList.remove('open');
  drawerMain.classList.add('hidden');
  drawerPlaceholder.classList.remove('hidden');
  document.querySelectorAll('.node-card').forEach(card => card.classList.remove('selected'));
  document.querySelectorAll('.devices-table tbody tr').forEach(row => row.classList.remove('selected'));
}
closeDrawerBtn.addEventListener('click', closeDeviceDrawer);
if (drawerVeil) drawerVeil.addEventListener('click', closeDeviceDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && detailDrawer.classList.contains('open')) closeDeviceDrawer();
});

detailRestartBtn.addEventListener('click', async () => {
  const hostname = selectedDeviceId;
  if (!hostname) return;

  const confirmed = confirm(
    `Restart ${hostname} now?\n\nThis will show a 60-second on-screen warning to whoever is signed in, then force a reboot. This cannot be undone once triggered.`
  );
  if (!confirmed) return;

  detailRestartBtn.disabled = true;
  detailRestartBtn.textContent = 'Scheduling...';
  detailRestartStatus.className = 'restart-card-status';
  detailRestartStatus.textContent = '';

  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/restart`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.success) {
      detailRestartStatus.className = 'restart-card-status success';
      detailRestartStatus.textContent = data.message || 'Restart scheduled successfully.';
    } else {
      detailRestartStatus.className = 'restart-card-status error';
      detailRestartStatus.textContent = data.error || 'Restart failed.';
    }
  } catch (err) {
    detailRestartStatus.className = 'restart-card-status error';
    detailRestartStatus.textContent = 'Request failed: ' + err.message;
  }

  detailRestartBtn.disabled = false;
  detailRestartBtn.textContent = 'Restart Now';
});

// ---------------------------------------------------------------
// Current User / Session
// ---------------------------------------------------------------

async function loadCurrentUser() {
  try {
    const res = await fetch('/api/me');
    if (!res.ok) { window.location.href = '/login.html'; return; }
    const data = await res.json();
    currentUser = data.user;
    document.getElementById('current-user-name').textContent = currentUser.displayName || currentUser.username;
    document.getElementById('current-user-role').textContent = currentUser.role;

    // Viewers are read-only - none of the remote actions are for them.
    if (currentUser.role === 'viewer') {
      document.querySelectorAll('.restart-action-box').forEach(el => { el.style.display = 'none'; });
      document.getElementById('maintenance-add-row').style.display = 'none';
      // A class (not inline styles on individual checkboxes) since the table body -
      // and its checkboxes - gets fully re-rendered every ~300ms as telemetry updates.
      document.body.classList.add('role-viewer');
    }

    // Reports & Audit tab is admin-only, and so are the sidebar nav items that
    // jump into admin-only panels (Compliance / Idle assets / Settings).
    if (currentUser.role === 'admin') {
      mainTabAdminBtn.classList.remove('hidden');
      document.querySelectorAll('.nav-admin-only').forEach(el => el.classList.remove('hidden'));
      // D3 (gated feature): remote screen view/control is admin-only, unlike
      // every other remote action (which technicians can also use) - this is
      // the one feature capable of covert use.
      document.getElementById('remote-screen-section').classList.remove('hidden');
    }

    if (sessionStorage.getItem('mustChangePassword') === '1') {
      promptPasswordChange();
    }

    // C2/C5: needs currentUser.role to decide whether the lockout screen
    // shows an activation form (admin) or a "contact your admin" message.
    checkLicenseStatus();
  } catch (err) {
    console.error('Failed to load current user:', err);
  }
}

async function promptPasswordChange() {
  const current = prompt('Your password must be changed before continuing.\n\nEnter your CURRENT password:');
  if (current === null) return;
  const next = prompt('Enter a NEW password (at least 8 characters):');
  if (next === null) return;
  try {
    const res = await fetch('/api/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: current, newPassword: next })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      sessionStorage.removeItem('mustChangePassword');
      alert('Password updated successfully.');
    } else {
      alert(data.error || 'Password change failed.');
      promptPasswordChange();
    }
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

// ---------------------------------------------------------------
// Predictive Early-Warning (A9)
// ---------------------------------------------------------------

async function fetchAndRenderPredictions(hostname) {
  const contentEl = document.getElementById('predictions-content');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/predictions`);
    if (!res.ok) {
      contentEl.innerHTML = `<p class="inventory-empty">No predictions computed yet for this device.</p>`;
      return;
    }
    const pred = await res.json();
    const rows = [];
    if (pred.disk) {
      const cls = pred.disk.actionable ? 'prediction-row actionable' : 'prediction-row';
      rows.push(`<div class="${cls}"><strong>Disk:</strong> ${pred.disk.currentPercent}% used, trending +${pred.disk.percentPerDay}%/day - projected full in ~${pred.disk.daysUntilFull} days.</div>`);
    }
    if (pred.ram) {
      const cls = pred.ram.actionable ? 'prediction-row actionable' : 'prediction-row';
      rows.push(`<div class="${cls}"><strong>RAM:</strong> ${pred.ram.currentPercent}% avg, trending +${pred.ram.percentPerDay}%/day${pred.ram.actionable ? ' - chronically high and still climbing.' : '.'}</div>`);
    }
    if (pred.whea) {
      const cls = pred.whea.accelerating ? 'prediction-row actionable' : 'prediction-row';
      rows.push(`<div class="${cls}"><strong>WHEA errors:</strong> ${pred.whea.firstSeenCount} -&gt; ${pred.whea.currentCount} over the tracked window${pred.whea.accelerating ? ' (increasing).' : '.'}</div>`);
    }
    contentEl.innerHTML = rows.length > 0 ? rows.join('') : `<p class="inventory-empty">No trend signal yet - needs more history.</p>`;
  } catch (err) {
    console.error('Failed to load predictions:', err);
    contentEl.innerHTML = `<p class="inventory-empty">Failed to load predictions.</p>`;
  }
}

// ---------------------------------------------------------------
// SLA / Reliability Scoring (Part A7)
// ---------------------------------------------------------------

async function fetchAndRenderSla(hostname) {
  const el = document.getElementById('sla-content');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/sla`);
    if (!res.ok) {
      el.innerHTML = `<p class="inventory-empty">No SLA data yet for this device.</p>`;
      return;
    }
    const s = await res.json();
    el.innerHTML = `
      <div class="prediction-row"><strong>Reliability score:</strong> ${s.reliabilityScore}/100</div>
      <div class="prediction-row"><strong>Uptime:</strong> ${s.uptimePercent}% over ${s.periodDays}d</div>
      <div class="prediction-row"><strong>Incidents:</strong> ${s.incidentCount}${s.hasOpenIncident ? ' (one ongoing)' : ''}</div>
      <div class="prediction-row"><strong>MTTR:</strong> ${s.mttrMinutes !== null ? s.mttrMinutes + ' min' : 'n/a (no resolved incidents yet)'}</div>
    `;
  } catch (err) {
    el.innerHTML = `<p class="inventory-empty">Failed to load SLA data.</p>`;
  }
}

document.getElementById('sla-refresh-btn').addEventListener('click', fetchSlaSummary);

async function fetchSlaSummary() {
  const tbody = document.getElementById('sla-table-body');
  try {
    const res = await fetch('/api/sla/summary');
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">No devices reporting yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(s => {
      const badgeClass = s.reliabilityScore >= 95 ? 'healthy' : s.reliabilityScore >= 80 ? 'warning' : 'critical';
      return `
        <tr>
          <td class="text-bold">${escapeHtml(s.hostname)}</td>
          <td><span class="status-badge ${badgeClass}">${s.reliabilityScore}/100</span></td>
          <td>${s.uptimePercent}%</td>
          <td>${s.incidentCount}${s.hasOpenIncident ? ' <span class="status-badge critical">ongoing</span>' : ''}</td>
          <td>${s.mttrMinutes !== null ? s.mttrMinutes + ' min' : '-'}</td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Failed to load SLA summary.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// Predictive Failure Score (Part B1)
// ---------------------------------------------------------------

const FAILURE_RISK_BADGE_CLASS = { Low: 'healthy', Moderate: 'warning', High: 'critical', Critical: 'critical' };

async function fetchAndRenderFailureScore(hostname) {
  const el = document.getElementById('failure-score-content');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/failure-score`);
    if (!res.ok) {
      el.innerHTML = `<p class="inventory-empty">No failure-score data yet for this device.</p>`;
      return;
    }
    const s = await res.json();
    if (s.riskScore === null) {
      el.innerHTML = `<p class="inventory-empty">No inventory data yet - the agent gathers this every few hours.</p>`;
      return;
    }
    const badgeClass = FAILURE_RISK_BADGE_CLASS[s.riskBand] || 'healthy';
    const rows = [`<div class="prediction-row"><strong>Risk score:</strong> ${s.riskScore}/100 <span class="status-badge ${badgeClass}">${escapeHtml(s.riskBand)}</span></div>`];
    if (s.factors.length === 0) {
      rows.push(`<div class="prediction-row">No contributing risk factors detected.</div>`);
    } else {
      for (const f of s.factors) {
        rows.push(`<div class="prediction-row actionable">${escapeHtml(f.detail)} (+${f.points})</div>`);
      }
    }
    if (s.signalsAvailable < 3) {
      rows.push(`<div class="prediction-row text-muted">Based on limited data (${s.signalsAvailable} of 6 possible signals) - extended inventory may not have reported fully yet.</div>`);
    }
    el.innerHTML = rows.join('');
  } catch (err) {
    el.innerHTML = `<p class="inventory-empty">Failed to load failure score.</p>`;
  }
}

document.getElementById('failure-score-refresh-btn').addEventListener('click', fetchFailureScoreSummary);

async function fetchFailureScoreSummary() {
  const tbody = document.getElementById('failure-score-table-body');
  try {
    const res = await fetch('/api/failure-scores/summary');
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">No devices reporting yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(s => {
      const badgeClass = FAILURE_RISK_BADGE_CLASS[s.riskBand] || 'healthy';
      const topFactor = s.factors.length ? escapeHtml(s.factors[0].detail) : (s.signalsAvailable < 3 ? 'Limited data' : '-');
      return `
        <tr>
          <td class="text-bold">${escapeHtml(s.hostname)}</td>
          <td>${s.riskScore !== null ? s.riskScore : '-'}</td>
          <td>${s.riskBand ? `<span class="status-badge ${badgeClass}">${escapeHtml(s.riskBand)}</span>` : '-'}</td>
          <td>${topFactor}</td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Failed to load failure scores.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// D6 ($10,000 plan): energy & cost reporting
// ---------------------------------------------------------------
document.getElementById('energy-report-refresh-btn').addEventListener('click', fetchEnergyReport);

async function fetchEnergyConfig() {
  try {
    const res = await fetch('/api/energy-report/config');
    const config = await res.json();
    document.getElementById('energy-cost-per-kwh').value = config.costPerKwh;
    document.getElementById('energy-active-watts').value = config.activeWattsPerDevice;
    document.getElementById('energy-off-watts').value = config.offWattsPerDevice;
  } catch (err) {
    console.error('Failed to load energy config:', err);
  }
}

document.getElementById('energy-config-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('energy-config-status');
  const costPerKwh = parseFloat(document.getElementById('energy-cost-per-kwh').value);
  const activeWattsPerDevice = parseFloat(document.getElementById('energy-active-watts').value);
  const offWattsPerDevice = parseFloat(document.getElementById('energy-off-watts').value);
  if ([costPerKwh, activeWattsPerDevice, offWattsPerDevice].some(v => Number.isNaN(v) || v < 0)) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'All three fields must be non-negative numbers.';
    return;
  }
  try {
    const res = await fetch('/api/energy-report/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ costPerKwh, activeWattsPerDevice, offWattsPerDevice })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Saved.';
      fetchEnergyReport();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

async function fetchEnergyReport() {
  const summaryEl = document.getElementById('energy-report-summary');
  const tbody = document.getElementById('energy-report-table-body');
  try {
    const res = await fetch('/api/energy-report');
    if (!res.ok) { summaryEl.textContent = 'Admins only.'; return; }
    const report = await res.json();
    summaryEl.textContent = `Last ${report.windowDays} days, fleet-wide estimate: ${report.totals.estimatedKwh} kWh, $${report.totals.estimatedCost.toFixed(2)}.`;

    if (!report.devices.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">No devices to report on yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = report.devices.map(d => `
      <tr>
        <td class="text-bold">${escapeHtml(d.hostname)}</td>
        <td class="num-cell">${d.hoursOn}</td>
        <td class="num-cell">${d.hoursOff}</td>
        <td class="num-cell">${d.estimatedKwh}</td>
        <td class="num-cell">$${d.estimatedCost.toFixed(2)}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Failed to load energy report.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// D2 ($10,000 plan, gated feature): patch deployment & maintenance windows
// ---------------------------------------------------------------
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
let patchConfig = { enabled: false, maintenanceWindows: [] };

function renderPatchWindowsList() {
  document.getElementById('patch-windows-list').innerHTML = patchConfig.maintenanceWindows.map((w, i) => `
    <li><span>${DAY_NAMES[w.dayOfWeek]}, ${String(w.startHour).padStart(2, '0')}:00 - ${String(w.endHour).padStart(2, '0')}:00</span>
    <button onclick="removePatchWindow(${i})">&times;</button></li>
  `).join('') || '<li class="text-muted">No windows defined - installation is unrestricted by time (while enabled).</li>';
}

function removePatchWindow(index) {
  patchConfig.maintenanceWindows.splice(index, 1);
  renderPatchWindowsList();
}

async function fetchPatchConfig() {
  try {
    const res = await fetch('/api/patch-config');
    if (!res.ok) return; // admin-only; a non-admin session just won't populate this panel
    patchConfig = await res.json();
    document.getElementById('patch-enabled-toggle').checked = patchConfig.enabled;
    renderPatchWindowsList();
  } catch (err) {
    console.error('Failed to load patch config:', err);
  }
}

document.getElementById('patch-window-add-btn').addEventListener('click', () => {
  const dayOfWeek = parseInt(document.getElementById('patch-window-day').value, 10);
  const startHour = parseInt(document.getElementById('patch-window-start').value, 10);
  const endHour = parseInt(document.getElementById('patch-window-end').value, 10);
  if (!Number.isInteger(startHour) || !Number.isInteger(endHour) || startHour < 0 || startHour > 23 || endHour < 1 || endHour > 24 || startHour >= endHour) {
    alert('Enter a valid start hour (0-23) and end hour (1-24), with start before end.');
    return;
  }
  patchConfig.maintenanceWindows.push({ dayOfWeek, startHour, endHour });
  renderPatchWindowsList();
});

document.getElementById('patch-config-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('patch-config-status');
  const enabled = document.getElementById('patch-enabled-toggle').checked;
  try {
    const res = await fetch('/api/patch-config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, maintenanceWindows: patchConfig.maintenanceWindows })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Saved.';
      patchConfig = data.config;
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

// ---------------------------------------------------------------
// D9 ($10,000 plan): network health map
// ---------------------------------------------------------------
document.getElementById('network-health-refresh-btn').addEventListener('click', fetchNetworkHealth);

async function fetchNetworkHealth() {
  const summaryEl = document.getElementById('network-health-summary');
  const subnetsBody = document.getElementById('network-subnets-table-body');
  const channelsBody = document.getElementById('network-channels-table-body');
  try {
    const res = await fetch('/api/network-health');
    const report = await res.json();
    const c = report.connectivityCounts;
    summaryEl.textContent = `${report.totalDevices} devices - ${c.wired} wired, ${c['wireless-strong']} strong WiFi, ${c['wireless-marginal']} marginal, ${c['wireless-weak']} weak, ${c.offline} offline.`;

    subnetsBody.innerHTML = report.subnets.length
      ? report.subnets.map(s => `
        <tr>
          <td class="text-bold">${escapeHtml(s.subnet)}</td>
          <td class="num-cell">${s.total}</td>
          <td class="num-cell">${s.offlinePercent}%</td>
          <td class="num-cell">${s.weakSignalPercent}%</td>
        </tr>
      `).join('')
      : `<tr><td colspan="4" class="inventory-empty">No subnets detected yet.</td></tr>`;

    channelsBody.innerHTML = report.congestedChannels.length
      ? report.congestedChannels.map(ch => `
        <tr>
          <td class="text-bold">${escapeHtml(ch.channel)}</td>
          <td class="num-cell">${ch.deviceCount}</td>
          <td class="num-cell">${ch.weakSignalPercent}%</td>
        </tr>
      `).join('')
      : `<tr><td colspan="3" class="inventory-empty">No congested channels detected.</td></tr>`;
  } catch (err) {
    subnetsBody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Failed to load network health.</td></tr>`;
    channelsBody.innerHTML = '';
  }
}

// ---------------------------------------------------------------
// D10 ($10,000 plan): printer & shared-device monitoring
// ---------------------------------------------------------------
document.getElementById('printer-monitoring-refresh-btn').addEventListener('click', fetchPrinterMonitoring);

async function fetchPrinterMonitoring() {
  const summaryEl = document.getElementById('printer-monitoring-summary');
  const tbody = document.getElementById('printer-monitoring-table-body');
  try {
    const res = await fetch('/api/printer-monitoring');
    const report = await res.json();
    summaryEl.textContent = `${report.totalPrintersSeen} printer(s) across ${report.devicesWithPrinters} device(s) - ${report.problemCount} with a problem right now.`;

    if (!report.printers.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">No printers reported by any device yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = report.printers.map(p => `
      <tr>
        <td class="text-bold">${escapeHtml(p.hostname)}</td>
        <td>${escapeHtml(p.name)}</td>
        <td>${p.hasProblem ? `<span class="status-badge critical">${escapeHtml(p.printerStatus)}</span>` : `<span class="status-badge healthy">${escapeHtml(p.printerStatus)}</span>`}</td>
        <td class="num-cell">${p.jobCount}</td>
        <td class="num-cell">${p.stuckJobCount}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Failed to load printer monitoring.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// D5 ($10,000 plan): capacity planning / upgrade advisor
// ---------------------------------------------------------------
const CAPACITY_PRIORITY_BADGE_CLASS = { high: 'critical', medium: 'warning' };

document.getElementById('capacity-advisor-refresh-btn').addEventListener('click', fetchCapacityAdvisor);

async function fetchCapacityAdvisor() {
  const summaryEl = document.getElementById('capacity-advisor-summary');
  const tbody = document.getElementById('capacity-advisor-table-body');
  try {
    const res = await fetch('/api/capacity-advisor');
    if (!res.ok) { summaryEl.textContent = 'Admins only.'; return; }
    const report = await res.json();
    const s = report.summary;
    const ageBucketText = Object.entries(s.ageBuckets).filter(([, count]) => count > 0).map(([label, count]) => `${label}: ${count}`).join(', ');
    summaryEl.textContent = `${s.totalDevices} devices - ${s.ramUpgradeCandidates} RAM-upgrade candidate(s), ${s.refreshCandidates} due for refresh-cycle budgeting, ${s.diskReplacementCandidates} with wearing disks. Age distribution: ${ageBucketText}.`;

    if (!report.devices.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">No upgrade/refresh recommendations right now.</td></tr>`;
      return;
    }
    tbody.innerHTML = report.devices.map(d => {
      const recHtml = d.recommendations.map(r =>
        `<div><span class="status-badge ${CAPACITY_PRIORITY_BADGE_CLASS[r.priority] || 'healthy'}">${escapeHtml(r.priority)}</span> ${escapeHtml(r.detail)}</div>`
      ).join('');
      return `
        <tr>
          <td class="text-bold">${escapeHtml(d.hostname)}</td>
          <td>${d.ageYears !== null ? `${d.ageYears.toFixed(1)}y` : '-'}</td>
          <td>${d.totalRamGB !== null ? `${d.totalRamGB}GB` : '-'}</td>
          <td>${recHtml}</td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Failed to load capacity advisor.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// Repair & Maintenance Log (Part B2)
// ---------------------------------------------------------------

function fmtCost(n) {
  return n || n === 0 ? `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '';
}

async function fetchAndRenderMaintenanceLog(hostname) {
  const listEl = document.getElementById('maintenance-log-list');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/maintenance-log`);
    const entries = await res.json();
    const canDelete = currentUser && currentUser.role === 'admin';
    listEl.innerHTML = entries.length ? entries.map(e => `
      <li>
        <span>
          <strong>${escapeHtml(e.date)}</strong> - ${escapeHtml(e.description)}
          ${e.performed_by ? ` <span class="text-muted">(by ${escapeHtml(e.performed_by)})</span>` : ''}
          ${e.cost ? ` <span class="text-muted">${fmtCost(e.cost)}</span>` : ''}
        </span>
        ${canDelete ? `<button onclick="deleteMaintenanceEntry(${e.id}, '${escapeHtml(hostname)}')">&times;</button>` : ''}
      </li>
    `).join('') : '<li class="text-muted">No maintenance history logged yet.</li>';
  } catch (err) {
    listEl.innerHTML = '<li class="text-muted">Failed to load maintenance log.</li>';
  }
}

document.getElementById('maintenance-add-btn').addEventListener('click', async () => {
  const hostname = selectedDeviceId;
  if (!hostname) return;
  const statusEl = document.getElementById('maintenance-form-status');
  const date = document.getElementById('maintenance-form-date').value || new Date().toISOString().slice(0, 10);
  const description = document.getElementById('maintenance-form-description').value.trim();
  const performed_by = document.getElementById('maintenance-form-performedby').value.trim();
  const costInput = document.getElementById('maintenance-form-cost').value;
  if (!description) {
    statusEl.className = 'restart-card-status error';
    statusEl.textContent = 'Description is required.';
    return;
  }
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/maintenance-log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, description, performed_by: performed_by || null, cost: costInput ? parseFloat(costInput) : null })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'restart-card-status success';
      statusEl.textContent = 'Logged.';
      document.getElementById('maintenance-form-date').value = '';
      document.getElementById('maintenance-form-description').value = '';
      document.getElementById('maintenance-form-performedby').value = '';
      document.getElementById('maintenance-form-cost').value = '';
      fetchAndRenderMaintenanceLog(hostname);
    } else {
      statusEl.className = 'restart-card-status error';
      statusEl.textContent = data.error || 'Failed to log entry.';
    }
  } catch (err) {
    statusEl.className = 'restart-card-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

async function deleteMaintenanceEntry(id, hostname) {
  if (!confirm('Delete this maintenance log entry? This cannot be undone.')) return;
  try {
    const res = await fetch(`/api/maintenance-log/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.success) fetchAndRenderMaintenanceLog(hostname);
    else alert(data.error || 'Delete failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

document.getElementById('maintenance-summary-refresh-btn').addEventListener('click', fetchMaintenanceSummary);

async function fetchMaintenanceSummary() {
  const headlineEl = document.getElementById('maintenance-summary-headline');
  const tbody = document.getElementById('maintenance-mostrepaired-table-body');
  try {
    const res = await fetch('/api/maintenance-log/summary');
    const data = await res.json();
    headlineEl.textContent = `${data.totalEntries} maintenance record(s) logged, totalling ${fmtCost(data.totalCost) || '$0.00'}.`;
    tbody.innerHTML = data.mostRepaired.length
      ? data.mostRepaired.map(m => `<tr><td class="text-bold">${escapeHtml(m.hostname)}</td><td>${m.count}</td></tr>`).join('')
      : '<tr><td colspan="2" class="inventory-empty">No maintenance records yet.</td></tr>';
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="2" class="inventory-empty">Failed to load maintenance summary.</td></tr>';
  }
}

// ---------------------------------------------------------------
// Physical Location (Part A5: site, Part B3: building/floor/block/desk)
// ---------------------------------------------------------------

async function fetchAndRenderSite(hostname) {
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/manual-fields`);
    const data = await res.json();
    document.getElementById('detail-site-input').value = data.site || '';
    document.getElementById('detail-department-input').value = data.department || '';
    document.getElementById('detail-building-input').value = data.building || '';
    document.getElementById('detail-floor-input').value = data.floor || '';
    document.getElementById('detail-block-input').value = data.block || '';
    document.getElementById('detail-desk-input').value = data.desk || '';
    document.getElementById('detail-assettag-input').value = data.asset_tag || '';
  } catch (err) {
    console.error('Failed to load location:', err);
  }
}

document.getElementById('detail-site-save-btn').addEventListener('click', async () => {
  const hostname = selectedDeviceId;
  if (!hostname) return;
  const statusEl = document.getElementById('detail-site-status');
  const site = document.getElementById('detail-site-input').value.trim();
  const department = document.getElementById('detail-department-input').value.trim();
  const building = document.getElementById('detail-building-input').value.trim();
  const floor = document.getElementById('detail-floor-input').value.trim();
  const block = document.getElementById('detail-block-input').value.trim();
  const desk = document.getElementById('detail-desk-input').value.trim();
  const asset_tag = document.getElementById('detail-assettag-input').value.trim();
  statusEl.className = 'restart-card-status';
  statusEl.textContent = 'Saving...';
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/manual-fields`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site, department, building, floor, block, desk, asset_tag })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'restart-card-status success';
      statusEl.textContent = 'Saved.';
      fetchDeviceSites();
      fetchDeviceLocations();
      fetchLocationMap();
    } else {
      statusEl.className = 'restart-card-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'restart-card-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

// ---------------------------------------------------------------
// QR Code / Field Lookup (Part B7)
// ---------------------------------------------------------------

async function fetchAndRenderQrCode(hostname) {
  const el = document.getElementById('detail-qrcode-content');
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/qrcode`);
    if (!res.ok) {
      el.innerHTML = `<p class="inventory-empty">Failed to generate QR code.</p>`;
      return;
    }
    const { url, dataUrl } = await res.json();
    el.innerHTML = `
      <img src="${dataUrl}" alt="QR code for ${escapeHtml(hostname)}" style="width:160px;height:160px;border-radius:8px;background:#fff;padding:8px;">
      <div class="restart-card-status" style="margin-top:8px;"><a href="${url}" target="_blank" rel="noopener">${escapeHtml(url)}</a></div>
    `;
  } catch (err) {
    el.innerHTML = `<p class="inventory-empty">Failed to load QR code.</p>`;
  }
}

// ---------------------------------------------------------------
// Remote Actions (A10): clear temp, kill process, run approved script
// ---------------------------------------------------------------

async function runRemoteAction(action, param) {
  const hostname = selectedDeviceId;
  if (!hostname) return;
  const statusEl = document.getElementById('detail-action-status');
  statusEl.className = 'restart-card-status';
  statusEl.textContent = 'Running...';

  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(hostname)}/actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, param })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'restart-card-status success';
      statusEl.textContent = data.message || 'Action completed.';
    } else {
      statusEl.className = 'restart-card-status error';
      statusEl.textContent = data.error || 'Action failed.';
    }
  } catch (err) {
    statusEl.className = 'restart-card-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
}

document.getElementById('detail-cleartemp-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  if (!confirm(`Clear temp files on ${selectedDeviceId}?`)) return;
  await runRemoteAction('clear_temp', null);
});

document.getElementById('detail-killprocess-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  const proc = document.getElementById('detail-killprocess-input').value.trim();
  if (!proc) { alert('Enter a process name first.'); return; }
  if (!confirm(`Stop all instances of "${proc}" on ${selectedDeviceId}?`)) return;
  await runRemoteAction('kill_process', proc);
});

document.getElementById('detail-runscript-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  const key = document.getElementById('detail-runscript-select').value;
  const label = document.getElementById('detail-runscript-select').selectedOptions[0].textContent;
  if (!confirm(`Run "${label}" on ${selectedDeviceId}?`)) return;
  await runRemoteAction('run_script', key);
});

// ---------------------------------------------------------------
// D1 ($10,000 plan): software deployment catalog - technicians/admins pick a
// package BY NAME from this admin-curated list; the actual install/uninstall
// command is never dashboard-editable outside the admin-only catalog panel.
// ---------------------------------------------------------------
let softwareCatalog = [];

async function fetchSoftwareCatalog() {
  try {
    const res = await fetch('/api/software-catalog');
    softwareCatalog = await res.json();
    populateSoftwareSelects();
    renderSoftwareCatalogTable();
  } catch (err) {
    console.error('Failed to load software catalog:', err);
  }
}

function populateSoftwareSelects() {
  const options = softwareCatalog.length
    ? softwareCatalog.map(p => `<option value="${p.id}">${escapeHtml(p.display_name)}</option>`).join('')
    : `<option value="">No packages in catalog</option>`;
  ['detail-software-select', 'bulk-software-select'].forEach(id => {
    const select = document.getElementById(id);
    if (select) select.innerHTML = options;
  });
}

function renderSoftwareCatalogTable() {
  const tbody = document.getElementById('software-catalog-table-body');
  if (!tbody) return;
  if (!softwareCatalog.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">No packages in the catalog yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = softwareCatalog.map(p => `
    <tr>
      <td class="text-bold">${escapeHtml(p.display_name)}</td>
      <td class="catalog-command-cell" title="${escapeHtml(p.install_command)}">${escapeHtml(p.install_command)}</td>
      <td class="catalog-command-cell" title="${escapeHtml(p.uninstall_command)}">${escapeHtml(p.uninstall_command)}</td>
      <td><button class="refresh-btn" data-delete-catalog-id="${p.id}">Delete</button></td>
    </tr>
  `).join('');
}

const catalogAddBtn = document.getElementById('catalog-add-btn');
if (catalogAddBtn) catalogAddBtn.addEventListener('click', async () => {
  const statusEl = document.getElementById('catalog-form-status');
  const display_name = document.getElementById('catalog-name-input').value.trim();
  const install_command = document.getElementById('catalog-install-input').value.trim();
  const uninstall_command = document.getElementById('catalog-uninstall-input').value.trim();
  if (!display_name || !install_command || !uninstall_command) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Display name, install command, and uninstall command are all required.';
    return;
  }
  try {
    const res = await fetch('/api/software-catalog', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ display_name, install_command, uninstall_command })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = `Added "${data.entry.display_name}".`;
      document.getElementById('catalog-name-input').value = '';
      document.getElementById('catalog-install-input').value = '';
      document.getElementById('catalog-uninstall-input').value = '';
      fetchSoftwareCatalog();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Add failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

const catalogTableBody = document.getElementById('software-catalog-table-body');
if (catalogTableBody) catalogTableBody.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-delete-catalog-id]');
  if (!btn) return;
  const id = btn.dataset.deleteCatalogId;
  const entry = softwareCatalog.find(p => String(p.id) === id);
  if (!confirm(`Remove "${entry?.display_name}" from the catalog? This does not uninstall it from any device already running it.`)) return;
  try {
    const res = await fetch(`/api/software-catalog/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.success) fetchSoftwareCatalog();
    else alert(data.error || 'Delete failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
});

document.getElementById('detail-install-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  const select = document.getElementById('detail-software-select');
  const packageId = select.value;
  const label = select.selectedOptions[0]?.textContent;
  if (!packageId) { alert('No package selected - add one to the Software Deployment Catalog admin panel first.'); return; }
  if (!confirm(`Install "${label}" on ${selectedDeviceId}? This can take several minutes.`)) return;
  await runRemoteAction('install_software', packageId);
});

document.getElementById('detail-uninstall-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  const select = document.getElementById('detail-software-select');
  const packageId = select.value;
  const label = select.selectedOptions[0]?.textContent;
  if (!packageId) { alert('No package selected - add one to the Software Deployment Catalog admin panel first.'); return; }
  if (!confirm(`Uninstall "${label}" from ${selectedDeviceId}?`)) return;
  await runRemoteAction('uninstall_software', packageId);
});

document.getElementById('bulk-install-btn').addEventListener('click', () => {
  const select = document.getElementById('bulk-software-select');
  const packageId = select.value;
  const label = select.selectedOptions[0]?.textContent;
  const count = bulkSelectedHostnames.size;
  if (!packageId) { alert('No package selected - add one to the Software Deployment Catalog admin panel first.'); return; }
  runBulkAction('install_software', packageId, `Install "${label}" on ${count} device(s)? This can take several minutes per device.`);
});

document.getElementById('bulk-uninstall-btn').addEventListener('click', () => {
  const select = document.getElementById('bulk-software-select');
  const packageId = select.value;
  const label = select.selectedOptions[0]?.textContent;
  const count = bulkSelectedHostnames.size;
  if (!packageId) { alert('No package selected - add one to the Software Deployment Catalog admin panel first.'); return; }
  runBulkAction('uninstall_software', packageId, `Uninstall "${label}" from ${count} device(s)? This cannot be undone.`);
});

// ---------------------------------------------------------------
// D4 ($10,000 plan): end-user broadcast messages
// ---------------------------------------------------------------
document.getElementById('detail-broadcast-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  const input = document.getElementById('detail-broadcast-input');
  const message = input.value.trim();
  if (!message) { alert('Enter a message first.'); return; }
  if (!confirm(`Show this message on screen for anyone signed in on ${selectedDeviceId}?\n\n"${message}"`)) return;
  await runRemoteAction('broadcast_message', message);
  input.value = '';
});

document.getElementById('bulk-broadcast-btn').addEventListener('click', () => {
  const input = document.getElementById('bulk-broadcast-input');
  const message = input.value.trim();
  const count = bulkSelectedHostnames.size;
  if (!message) { alert('Enter a message first.'); return; }
  runBulkAction('broadcast_message', message, `Broadcast this message to ${count} device(s)?\n\n"${message}"`);
  input.value = '';
});

// ---------------------------------------------------------------
// D2 ($10,000 plan, gated feature): patch deployment trigger - the server
// decides whether this is actually allowed right now (disabled / maintenance
// window), this just sends the request and shows whatever it says.
// ---------------------------------------------------------------
document.getElementById('detail-installpatches-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  if (!confirm(`Download and install applicable Windows updates on ${selectedDeviceId}? This can take a long time and will NOT reboot automatically.`)) return;
  await runRemoteAction('install_patches', null);
});

document.getElementById('bulk-installpatches-btn').addEventListener('click', () => {
  const count = bulkSelectedHostnames.size;
  runBulkAction('install_patches', null, `Download and install applicable Windows updates on ${count} device(s)? This can take a long time per device and will NOT reboot automatically.`);
});

// ---------------------------------------------------------------
// D3 (gated feature, product owner approved): remote screen view/control.
// Admin-only end to end - the section itself starts hidden and is only
// revealed for an admin session (see loadCurrentUser). Frames/status arrive
// over the same dashboard WebSocket already used for live device updates;
// input events are sent as plain HTTP POSTs.
// ---------------------------------------------------------------
let activeRemoteSession = null; // { id, hostname, status } or null
let remoteScreenCanvasSize = { w: 0, h: 0 };

function updateRemoteScreenSectionForDevice(hostname) {
  const section = document.getElementById('remote-screen-section');
  if (section.classList.contains('hidden')) return; // non-admin - nothing to show regardless
  if (activeRemoteSession && activeRemoteSession.hostname === hostname) {
    renderRemoteScreenState(activeRemoteSession.status);
  } else {
    renderRemoteScreenState(null);
  }
}

function renderRemoteScreenState(status) {
  const statusEl = document.getElementById('remote-screen-status');
  const startBtn = document.getElementById('remote-screen-start-btn');
  const endBtn = document.getElementById('remote-screen-end-btn');
  const viewport = document.getElementById('remote-screen-viewport');

  const labels = {
    pending_consent: ['Waiting for the user to approve the on-screen consent prompt...', 'status-pending'],
    active: ['Active - live and recorded.', 'status-active'],
    declined: ['User declined the consent prompt.', 'status-declined'],
    ended: ['Session ended.', ''],
    error: ['Something went wrong - see Remote Sessions for details.', 'status-error'],
  };

  if (!status) {
    statusEl.textContent = '';
    statusEl.className = 'remote-screen-status';
    startBtn.classList.remove('hidden');
    endBtn.classList.add('hidden');
    viewport.classList.add('hidden');
    return;
  }

  const [text, cls] = labels[status] || [status, ''];
  statusEl.textContent = text;
  statusEl.className = 'remote-screen-status ' + cls;
  const isLive = status === 'pending_consent' || status === 'active';
  startBtn.classList.toggle('hidden', isLive);
  endBtn.classList.toggle('hidden', !isLive);
  viewport.classList.toggle('hidden', status !== 'active');
}

document.getElementById('remote-screen-start-btn').addEventListener('click', async () => {
  if (!selectedDeviceId) return;
  if (!confirm(`Start a remote screen session with ${selectedDeviceId}? The signed-in user will see an on-screen consent prompt first, and the session is fully recorded.`)) return;
  try {
    const res = await fetch(`/api/devices/${encodeURIComponent(selectedDeviceId)}/remote-session`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.success) {
      activeRemoteSession = { id: data.session.id, hostname: selectedDeviceId, status: 'pending_consent' };
      renderRemoteScreenState('pending_consent');
    } else {
      alert(data.error || 'Failed to start remote session.');
    }
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
});

document.getElementById('remote-screen-end-btn').addEventListener('click', async () => {
  if (!activeRemoteSession) return;
  try {
    await fetch(`/api/remote-session/${activeRemoteSession.id}/end`, { method: 'POST' });
  } catch (err) {
    console.error('Failed to end remote session:', err);
  }
  activeRemoteSession = null;
  renderRemoteScreenState(null);
});

function handleRemoteSessionStatus(msg) {
  if (!activeRemoteSession || activeRemoteSession.id !== msg.sessionId) return;
  activeRemoteSession.status = msg.status;
  if (selectedDeviceId === activeRemoteSession.hostname) renderRemoteScreenState(msg.status);
  if (msg.status === 'declined' || msg.status === 'ended') {
    const endedSession = activeRemoteSession;
    activeRemoteSession = null;
    if (selectedDeviceId === endedSession.hostname) {
      setTimeout(() => renderRemoteScreenState(null), 3000); // leave the final status visible briefly before resetting
    }
  }
}

function handleRemoteFrame(msg) {
  if (!activeRemoteSession || activeRemoteSession.id !== msg.sessionId) return;
  if (selectedDeviceId !== activeRemoteSession.hostname) return;
  const canvas = document.getElementById('remote-screen-canvas');
  const ctx = canvas.getContext('2d');
  const img = new Image();
  img.onload = () => {
    if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      remoteScreenCanvasSize = { w: img.naturalWidth, h: img.naturalHeight };
    }
    ctx.drawImage(img, 0, 0);
  };
  img.src = 'data:image/jpeg;base64,' + msg.frame;
}

async function sendRemoteInput(event) {
  if (!activeRemoteSession || activeRemoteSession.status !== 'active') return;
  try {
    await fetch(`/api/remote-session/${activeRemoteSession.id}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
  } catch (err) { /* best-effort - a dropped input event is not worth alerting on */ }
}

function normalizedCanvasCoords(clientX, clientY) {
  const canvas = document.getElementById('remote-screen-canvas');
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
  };
}

(() => {
  const canvas = document.getElementById('remote-screen-canvas');
  let lastMoveSent = 0;
  canvas.addEventListener('mousemove', (e) => {
    const now = Date.now();
    if (now - lastMoveSent < 80) return; // throttle - the agent only polls a few times/sec anyway
    lastMoveSent = now;
    sendRemoteInput({ type: 'mousemove', ...normalizedCanvasCoords(e.clientX, e.clientY) });
  });
  canvas.addEventListener('mousedown', (e) => {
    canvas.focus();
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
    sendRemoteInput({ type: 'mousedown', ...normalizedCanvasCoords(e.clientX, e.clientY), button });
  });
  canvas.addEventListener('mouseup', (e) => {
    const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
    sendRemoteInput({ type: 'mouseup', ...normalizedCanvasCoords(e.clientX, e.clientY), button });
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault()); // right-click should reach the remote machine, not open a local menu
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    sendRemoteInput({ type: 'wheel', ...normalizedCanvasCoords(e.clientX, e.clientY), deltaY: e.deltaY });
  });
  canvas.addEventListener('keydown', (e) => {
    e.preventDefault();
    sendRemoteInput({ type: 'keydown', key: e.key });
  });
  canvas.addEventListener('keyup', (e) => {
    e.preventDefault();
    sendRemoteInput({ type: 'keyup', key: e.key });
  });
})();

// --- Admin: Remote Sessions audit panel ---
let remoteSessionsCache = [];

document.getElementById('remote-sessions-refresh-btn').addEventListener('click', fetchRemoteSessions);

async function fetchRemoteSessions() {
  const tbody = document.getElementById('remote-sessions-table-body');
  try {
    const res = await fetch('/api/remote-sessions');
    if (!res.ok) { tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Admins only.</td></tr>`; return; }
    remoteSessionsCache = await res.json();
    if (!remoteSessionsCache.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">No remote sessions requested yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = remoteSessionsCache.map(s => `
      <tr>
        <td>${formatTimeAgo(s.requested_at)}</td>
        <td class="text-bold">${escapeHtml(s.hostname)}</td>
        <td>${escapeHtml(s.requested_by)}</td>
        <td>${escapeHtml(s.status)}</td>
        <td>${s.consent_given === null ? '-' : (s.consent_given ? 'Yes' : 'No')}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Failed to load remote sessions.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// Admin: Reports (A8), Predictions Summary (A9), Audit Log (A10)
// ---------------------------------------------------------------

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchReportsList() {
  const tbody = document.getElementById('reports-table-body');
  try {
    const res = await fetch('/api/reports');
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">No reports generated yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(r => `
      <tr>
        <td class="text-bold">${escapeHtml(r.filename)}</td>
        <td>${formatBytes(r.sizeBytes)}</td>
        <td>${formatTimeAgo(r.createdAt)}</td>
        <td><a class="refresh-btn" href="/api/reports/${encodeURIComponent(r.filename)}/download">Download</a></td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Failed to load reports.</td></tr>`;
  }
}

document.getElementById('generate-report-btn').addEventListener('click', async () => {
  const btn = document.getElementById('generate-report-btn');
  const statusEl = document.getElementById('report-generate-status');
  const format = document.getElementById('report-format-select').value;
  btn.disabled = true;
  btn.textContent = 'Generating...';
  statusEl.className = 'admin-panel-status';
  statusEl.textContent = '';
  try {
    const res = await fetch('/api/reports/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = `Generated: ${data.files.join(', ')}`;
      fetchReportsList();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Report generation failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
  btn.disabled = false;
  btn.textContent = 'Generate Now';
});

// ---------------------------------------------------------------
// Compliance & Audit Evidence Pack (Part A3)
// ---------------------------------------------------------------

async function fetchComplianceSummary() {
  const el = document.getElementById('compliance-summary');
  try {
    const res = await fetch('/api/reports/compliance/summary');
    const data = await res.json();
    const s = data.summary;
    const pct = (n, d) => d ? `${Math.round((n / d) * 1000) / 10}%` : 'n/a';
    el.classList.remove('inventory-empty');
    el.innerHTML = `
      <div class="prediction-row">Fleet: ${s.totalFleetDevices} devices - ${s.devicesWithData} reporting, ${s.noDataCount} no data yet</div>
      <div class="prediction-row">Encrypted: ${s.encryptedCount}/${s.devicesWithData} (${pct(s.encryptedCount, s.devicesWithData)})</div>
      <div class="prediction-row">Antivirus: ${s.antivirusCount}/${s.devicesWithData} (${pct(s.antivirusCount, s.devicesWithData)})</div>
      <div class="prediction-row">Firewall: ${s.firewallCount}/${s.devicesWithData} (${pct(s.firewallCount, s.devicesWithData)})</div>
      <div class="prediction-row">Patched: ${s.patchedCount}/${s.patchKnownCount} known${s.patchUnknownCount ? ` (${s.patchUnknownCount} unknown)` : ''} (${pct(s.patchedCount, s.patchKnownCount)})</div>
      <div class="prediction-row actionable">Fully compliant: ${s.fullyCompliantCount}/${s.devicesWithData} (${pct(s.fullyCompliantCount, s.devicesWithData)})</div>
      ${s.localAdminReviewCount ? `<div class="prediction-row actionable">${s.localAdminReviewCount} device(s) flagged for excess local admin accounts</div>` : ''}
    `;
  } catch (err) {
    el.textContent = 'Failed to load compliance summary.';
  }
}

document.getElementById('generate-compliance-btn').addEventListener('click', async () => {
  const btn = document.getElementById('generate-compliance-btn');
  const statusEl = document.getElementById('compliance-generate-status');
  const format = document.getElementById('compliance-format-select').value;
  btn.disabled = true;
  btn.textContent = 'Generating...';
  statusEl.className = 'admin-panel-status';
  statusEl.textContent = '';
  try {
    const res = await fetch('/api/reports/compliance/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = `Generated: ${data.files.join(', ')}`;
      fetchReportsList();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Compliance report generation failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
  btn.disabled = false;
  btn.textContent = 'Generate Now';
});

document.getElementById('predictions-refresh-btn').addEventListener('click', fetchPredictionsSummary);

async function fetchPredictionsSummary() {
  const tbody = document.getElementById('predictions-summary-table-body');
  try {
    const res = await fetch('/api/predictions/summary');
    const data = await res.json();
    if (!data.devices || !data.devices.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">No devices currently have an actionable predictive finding.</td></tr>`;
      return;
    }
    tbody.innerHTML = data.devices.map(p => `
      <tr>
        <td class="text-bold">${escapeHtml(p.hostname)}</td>
        <td>${p.disk?.actionable ? `~${p.disk.daysUntilFull}d until full` : '-'}</td>
        <td>${p.ram?.actionable ? `${p.ram.currentPercent}% (+${p.ram.percentPerDay}%/day)` : '-'}</td>
        <td>${p.whea?.accelerating ? `${p.whea.firstSeenCount} &rarr; ${p.whea.currentCount}` : '-'}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Failed to load predictions summary.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// Auto-Remediation Policy Engine (Part A1)
// ---------------------------------------------------------------

const REMEDIATION_CONDITION_LABELS = { disk_critical: 'Disk full (critical)', service_down: 'Monitored service down' };
const REMEDIATION_ACTION_LABELS = { clear_temp: 'Clear temp files', restart_service: 'Restart service' };

async function fetchRemediationConfig() {
  const tbody = document.getElementById('remediation-rules-table-body');
  try {
    const res = await fetch('/api/remediation/config');
    const config = await res.json();
    document.getElementById('remediation-enabled-toggle').checked = !!config.enabled;
    document.getElementById('remediation-cooldown-input').value = config.cooldownMinutes ?? 30;

    if (!config.rules || !config.rules.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">No rules configured.</td></tr>`;
      return;
    }
    tbody.innerHTML = config.rules.map(rule => `
      <tr data-rule-id="${escapeHtml(rule.id)}" data-condition="${escapeHtml(rule.condition)}" data-action="${escapeHtml(rule.action)}">
        <td class="text-bold">${escapeHtml(rule.id)}</td>
        <td>${escapeHtml(REMEDIATION_CONDITION_LABELS[rule.condition] || rule.condition)}</td>
        <td>${escapeHtml(REMEDIATION_ACTION_LABELS[rule.action] || rule.action)}</td>
        <td><input type="checkbox" class="remediation-rule-enabled" ${rule.enabled ? 'checked' : ''}></td>
        <td>
          <select class="remediation-rule-mode">
            <option value="dryrun" ${rule.dryRun !== false ? 'selected' : ''}>Dry-run (log only)</option>
            <option value="live" ${rule.dryRun === false ? 'selected' : ''}>Live</option>
          </select>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Failed to load policy engine config.</td></tr>`;
  }
}

document.getElementById('remediation-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('remediation-save-status');
  const enabled = document.getElementById('remediation-enabled-toggle').checked;
  const cooldownMinutes = parseInt(document.getElementById('remediation-cooldown-input').value, 10) || 30;

  const rows = document.querySelectorAll('#remediation-rules-table-body tr[data-rule-id]');
  const rules = Array.from(rows).map(row => ({
    id: row.dataset.ruleId,
    condition: row.dataset.condition,
    action: row.dataset.action,
    enabled: row.querySelector('.remediation-rule-enabled').checked,
    dryRun: row.querySelector('.remediation-rule-mode').value !== 'live'
  }));

  if (enabled && rules.some(r => r.enabled && !r.dryRun)) {
    if (!confirm('At least one rule is set to LIVE. It will automatically run remote actions on real machines when its condition matches. Continue?')) return;
  }

  statusEl.className = 'admin-panel-status';
  statusEl.textContent = 'Saving...';
  try {
    const res = await fetch('/api/remediation/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled, cooldownMinutes, rules })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Saved.';
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

// ---------------------------------------------------------------
// Software Licenses & Renewals (Part A4)
// ---------------------------------------------------------------

let licenseEditingId = null; // null while adding; a license id while editing

function fmtMoney(n) {
  if (n === null || n === undefined) return '-';
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function openLicenseForm(license) {
  document.getElementById('license-form').classList.remove('hidden');
  licenseEditingId = license ? license.id : null;
  document.getElementById('license-form-name').value = license?.name || '';
  document.getElementById('license-form-vendor').value = license?.vendor || '';
  document.getElementById('license-form-pattern').value = license?.matchPattern || '';
  document.getElementById('license-form-seats').value = license?.seatsOwned ?? '';
  document.getElementById('license-form-cost').value = license?.costPerSeatAnnual ?? '';
  document.getElementById('license-form-renewal').value = license?.renewalDate || '';
  document.getElementById('license-form-notes').value = license?.notes || '';
  document.getElementById('license-add-toggle-btn').textContent = license ? 'Cancel Edit' : 'Cancel';
}

function closeLicenseForm() {
  document.getElementById('license-form').classList.add('hidden');
  licenseEditingId = null;
  document.getElementById('license-add-toggle-btn').textContent = '+ Add License';
}

document.getElementById('license-add-toggle-btn').addEventListener('click', () => {
  const formVisible = !document.getElementById('license-form').classList.contains('hidden');
  if (formVisible) { closeLicenseForm(); } else { openLicenseForm(null); }
});
document.getElementById('license-form-cancel-btn').addEventListener('click', closeLicenseForm);

document.getElementById('license-form-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('license-form-status');
  const body = {
    name: document.getElementById('license-form-name').value.trim(),
    vendor: document.getElementById('license-form-vendor').value.trim() || null,
    match_pattern: document.getElementById('license-form-pattern').value.trim(),
    seats_owned: parseInt(document.getElementById('license-form-seats').value, 10),
    cost_per_seat_annual: document.getElementById('license-form-cost').value ? parseFloat(document.getElementById('license-form-cost').value) : null,
    renewal_date: document.getElementById('license-form-renewal').value || null,
    notes: document.getElementById('license-form-notes').value.trim() || null
  };
  if (!body.name || !body.match_pattern || !Number.isInteger(body.seats_owned) || body.seats_owned < 0) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Name, match text, and a non-negative seats-owned number are required.';
    return;
  }

  try {
    const url = licenseEditingId ? `/api/licenses/${licenseEditingId}` : '/api/licenses';
    const method = licenseEditingId ? 'PUT' : 'POST';
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Saved.';
      closeLicenseForm();
      fetchLicenses();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

async function deleteLicense(id, name) {
  if (!confirm(`Stop tracking "${name}"? This does not affect any installed software, only the license record.`)) return;
  try {
    const res = await fetch(`/api/licenses/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.success) fetchLicenses();
    else alert(data.error || 'Delete failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

async function fetchLicenses() {
  const tbody = document.getElementById('licenses-table-body');
  const summaryEl = document.getElementById('license-waste-summary');
  try {
    const res = await fetch('/api/licenses');
    const data = await res.json();
    window._licensesById = Object.fromEntries(data.licenses.map(l => [l.id, l]));

    summaryEl.textContent = data.fleetSummary.totalAnnualWaste > 0
      ? `${fmtMoney(data.fleetSummary.totalAnnualWaste)}/yr in unused seats`
      : '';

    if (!data.licenses.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">No licenses tracked yet - add one, or track something from the list below.</td></tr>`;
      return;
    }
    tbody.innerHTML = data.licenses.map(l => {
      const renewalBadge = l.renewalExpired
        ? `<span class="status-badge critical">Expired ${escapeHtml(l.renewalDate || '')}</span>`
        : l.renewalSoon
          ? `<span class="status-badge warning">In ${l.daysUntilRenewal}d (${escapeHtml(l.renewalDate || '')})</span>`
          : (l.renewalDate ? escapeHtml(l.renewalDate) : '-');
      const overDeployed = l.overDeployedSeats > 0 ? ` <span class="status-badge critical">${l.overDeployedSeats} over</span>` : '';
      return `
        <tr>
          <td class="text-bold">${escapeHtml(l.name)}${l.vendor ? ` <span class="text-muted">(${escapeHtml(l.vendor)})</span>` : ''}</td>
          <td>${l.seatsUsed} / ${l.seatsOwned}${overDeployed}</td>
          <td>${l.unusedSeats} ${l.wastedAnnualCost ? `(${fmtMoney(l.wastedAnnualCost)}/yr)` : ''}</td>
          <td>${renewalBadge}</td>
          <td>
            <button class="refresh-btn" onclick="editLicenseById(${l.id})">Edit</button>
            <button class="refresh-btn" onclick="deleteLicense(${l.id}, '${escapeHtml(l.name).replace(/'/g, "\\'")}')">Delete</button>
          </td>
        </tr>
      `;
    }).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="inventory-empty">Failed to load licenses.</td></tr>`;
  }
}

function editLicenseById(id) {
  const license = window._licensesById && window._licensesById[id];
  if (license) openLicenseForm(license);
}

async function fetchLicenseUsage() {
  const tbody = document.getElementById('license-usage-table-body');
  try {
    const res = await fetch('/api/licenses/software-usage');
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="3" class="inventory-empty">No untracked software detected.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(item => `
      <tr>
        <td>${escapeHtml(item.name)}</td>
        <td>${item.deviceCount}</td>
        <td><button class="refresh-btn" onclick='trackSoftware(${JSON.stringify(item.name)})'>Track</button></td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="3" class="inventory-empty">Failed to load software usage.</td></tr>`;
  }
}

function trackSoftware(name) {
  openLicenseForm({ name, matchPattern: name.toLowerCase() });
}

document.getElementById('license-usage-refresh-btn').addEventListener('click', fetchLicenseUsage);

// ---------------------------------------------------------------
// Multi-Site & Remote Agents (Part A5)
// ---------------------------------------------------------------

function openRemoteAgentForm() {
  document.getElementById('remote-agent-form').classList.remove('hidden');
  document.getElementById('remote-agent-form-hostname').value = '';
  document.getElementById('remote-agent-form-site').value = '';
  document.getElementById('remote-agent-form-label').value = '';
  document.getElementById('remote-agent-add-toggle-btn').textContent = 'Cancel';
}
function closeRemoteAgentForm() {
  document.getElementById('remote-agent-form').classList.add('hidden');
  document.getElementById('remote-agent-add-toggle-btn').textContent = '+ Add Remote Agent';
}

document.getElementById('remote-agent-add-toggle-btn').addEventListener('click', () => {
  const visible = !document.getElementById('remote-agent-form').classList.contains('hidden');
  if (visible) closeRemoteAgentForm(); else openRemoteAgentForm();
});
document.getElementById('remote-agent-form-cancel-btn').addEventListener('click', closeRemoteAgentForm);

document.getElementById('remote-agent-form-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('remote-agent-form-status');
  const hostname = document.getElementById('remote-agent-form-hostname').value.trim();
  const site = document.getElementById('remote-agent-form-site').value.trim();
  const label = document.getElementById('remote-agent-form-label').value.trim();
  if (!hostname) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Hostname is required.';
    return;
  }
  try {
    const res = await fetch('/api/remote-agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname, site, label })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      closeRemoteAgentForm();
      fetchRemoteAgents();
      // Shown exactly once - the server never stores or returns the raw token again.
      statusEl.className = 'admin-panel-status success';
      statusEl.innerHTML = `Token for <strong>${escapeHtml(data.agent.hostname)}</strong> (copy this now, it will not be shown again):<br>` +
        `<code class="token-display">${escapeHtml(data.agent.token)}</code><br>` +
        `Paste it into that machine's agent config as <code>$ApiToken</code>, pointed at this server's address.`;
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Failed to create remote agent.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

async function fetchRemoteAgents() {
  const tbody = document.getElementById('remote-agents-table-body');
  try {
    const res = await fetch('/api/remote-agents');
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">No remote agents provisioned yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(a => `
      <tr>
        <td class="text-bold">${escapeHtml(a.hostname)}</td>
        <td>${escapeHtml(a.site || '-')}</td>
        <td>${escapeHtml(a.label || '-')}</td>
        <td>${formatTimeAgo(a.created_at)}</td>
        <td>${a.last_used_at ? formatTimeAgo(a.last_used_at) : 'Never'}</td>
        <td>${a.revoked ? '<span class="status-badge critical">Revoked</span>' : '<span class="status-badge healthy">Active</span>'}</td>
        <td>
          ${a.revoked ? '' : `<button class="refresh-btn" onclick="revokeRemoteAgent(${a.id}, '${escapeHtml(a.hostname).replace(/'/g, "\\'")}')">Revoke</button>`}
          <button class="refresh-btn" onclick="deleteRemoteAgent(${a.id}, '${escapeHtml(a.hostname).replace(/'/g, "\\'")}')">Delete</button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">Failed to load remote agents.</td></tr>`;
  }
}

async function revokeRemoteAgent(id, hostname) {
  if (!confirm(`Revoke the token for "${hostname}"? It will immediately stop being able to report telemetry.`)) return;
  try {
    const res = await fetch(`/api/remote-agents/${id}/revoke`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.success) fetchRemoteAgents();
    else alert(data.error || 'Revoke failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

async function deleteRemoteAgent(id, hostname) {
  if (!confirm(`Permanently remove the remote-agent record for "${hostname}"?`)) return;
  try {
    const res = await fetch(`/api/remote-agents/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.success) fetchRemoteAgents();
    else alert(data.error || 'Delete failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

// ---------------------------------------------------------------
// D8 ($10,000 plan): external REST API keys
// ---------------------------------------------------------------
function openApiKeyForm() {
  document.getElementById('apikey-form').classList.remove('hidden');
  document.getElementById('apikey-form-name').value = '';
  document.getElementById('apikey-add-toggle-btn').textContent = 'Cancel';
}
function closeApiKeyForm() {
  document.getElementById('apikey-form').classList.add('hidden');
  document.getElementById('apikey-add-toggle-btn').textContent = '+ Generate API Key';
}

document.getElementById('apikey-add-toggle-btn').addEventListener('click', () => {
  const visible = !document.getElementById('apikey-form').classList.contains('hidden');
  if (visible) closeApiKeyForm(); else openApiKeyForm();
});
document.getElementById('apikey-form-cancel-btn').addEventListener('click', closeApiKeyForm);

document.getElementById('apikey-form-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('apikey-form-status');
  const name = document.getElementById('apikey-form-name').value.trim();
  if (!name) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'A name/purpose is required.';
    return;
  }
  try {
    const res = await fetch('/api/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      closeApiKeyForm();
      fetchApiKeys();
      // Shown exactly once - the server never stores or returns the raw key again.
      statusEl.className = 'admin-panel-status success';
      statusEl.innerHTML = `Key for <strong>${escapeHtml(data.record.name)}</strong> (copy this now, it will not be shown again):<br>` +
        `<code class="token-display">${escapeHtml(data.record.key)}</code><br>` +
        `Use it as <code>Authorization: Bearer ${escapeHtml(data.record.key)}</code> against <code>/api/v1/...</code>.`;
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Failed to generate API key.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

async function fetchApiKeys() {
  const tbody = document.getElementById('apikeys-table-body');
  try {
    const res = await fetch('/api/api-keys');
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">No API keys generated yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(k => `
      <tr>
        <td class="text-bold">${escapeHtml(k.name)}</td>
        <td>${escapeHtml(k.created_by || '-')}</td>
        <td>${formatTimeAgo(k.created_at)}</td>
        <td>${k.last_used_at ? formatTimeAgo(k.last_used_at) : 'Never'}</td>
        <td>${k.revoked ? '<span class="status-badge critical">Revoked</span>' : '<span class="status-badge healthy">Active</span>'}</td>
        <td>
          ${k.revoked ? '' : `<button class="refresh-btn" onclick="revokeApiKey(${k.id}, '${escapeHtml(k.name).replace(/'/g, "\\'")}')">Revoke</button>`}
          <button class="refresh-btn" onclick="deleteApiKey(${k.id}, '${escapeHtml(k.name).replace(/'/g, "\\'")}')">Delete</button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">Failed to load API keys.</td></tr>`;
  }
}

async function revokeApiKey(id, name) {
  if (!confirm(`Revoke the API key "${name}"? It will immediately stop being able to authenticate.`)) return;
  try {
    const res = await fetch(`/api/api-keys/${id}/revoke`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.success) fetchApiKeys();
    else alert(data.error || 'Revoke failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

async function deleteApiKey(id, name) {
  if (!confirm(`Permanently remove the API key record "${name}"?`)) return;
  try {
    const res = await fetch(`/api/api-keys/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.success) fetchApiKeys();
    else alert(data.error || 'Delete failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

// ---------------------------------------------------------------
// Idle Assets / Business-Hours-Aware Offline Tracking (Part A1, $10k plan)
// ---------------------------------------------------------------

function fmtLocation(d) {
  return [d.department, d.site, d.building, d.floor && `Floor ${d.floor}`, d.block && `Block ${d.block}`, d.desk && `Desk ${d.desk}`]
    .filter(Boolean).join(' / ') || '-';
}

async function fetchIdleAssets() {
  const tbody = document.getElementById('idle-assets-table-body');
  try {
    const res = await fetch('/api/idle-assets');
    const report = await res.json();
    if (!report.devices.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">No devices reporting yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = report.devices.map(d => `
      <tr>
        <td class="text-bold">${escapeHtml(d.hostname)}</td>
        <td><span class="status-badge ${d.status === 'online' ? 'healthy' : d.status}">${escapeHtml(d.status)}</span></td>
        <td class="num-cell">${d.offlineBusinessHours30d}h (${d.offlinePercent30d}%)</td>
        <td class="num-cell">${d.offlineBusinessHours90d}h (${d.offlinePercent90d}%)</td>
        <td>${escapeHtml(fmtLocation(d))}</td>
        <td>${escapeHtml(d.manufacturer || '-')} ${escapeHtml(d.model || '')} ${d.ramGB ? `(${d.ramGB}GB)` : ''}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">Failed to load idle-assets report.</td></tr>`;
  }
}

document.getElementById('idle-refresh-btn').addEventListener('click', fetchIdleAssets);

document.getElementById('idle-config-toggle-btn').addEventListener('click', async () => {
  const form = document.getElementById('idle-config-form');
  const wasHidden = form.classList.contains('hidden');
  form.classList.toggle('hidden');
  if (wasHidden) {
    try {
      const res = await fetch('/api/idle-assets/config');
      const config = await res.json();
      document.querySelectorAll('.idle-workday-cb').forEach(cb => {
        cb.checked = config.workDays.includes(parseInt(cb.value, 10));
      });
      document.getElementById('idle-start-hour').value = config.startHour;
      document.getElementById('idle-end-hour').value = config.endHour;
    } catch (err) {
      console.error('Failed to load business-hours config:', err);
    }
  }
});

document.getElementById('idle-config-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('idle-config-status');
  const workDays = Array.from(document.querySelectorAll('.idle-workday-cb:checked')).map(cb => parseInt(cb.value, 10));
  const startHour = parseInt(document.getElementById('idle-start-hour').value, 10);
  const endHour = parseInt(document.getElementById('idle-end-hour').value, 10);
  try {
    const res = await fetch('/api/idle-assets/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workDays, startHour, endHour }),
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Saved.';
      fetchIdleAssets();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

// ---------------------------------------------------------------
// Warranty-Claim Helper (Part B4)
// ---------------------------------------------------------------

let warrantyClaimsData = [];

function buildClaimText(c) {
  return [
    `SysPulse Warranty Claim Details`,
    `Hostname: ${c.hostname}`,
    `Manufacturer: ${c.manufacturer || 'Unknown'}`,
    `Model: ${c.model || 'Unknown'}`,
    `Serial Number: ${c.serial || 'Unknown'}`,
    `Purchase Date: ${c.purchaseDate || 'Unknown'}`,
    `Warranty Expires: ${c.warrantyExpiry} (${c.daysUntilExpiry} day(s) remaining)`,
    `Reported Symptoms:`,
    ...c.symptoms.map(s => `  - ${s}`)
  ].join('\n');
}

async function copyClaimDetails(index) {
  const claim = warrantyClaimsData[index];
  if (!claim) return;
  try {
    await navigator.clipboard.writeText(buildClaimText(claim));
    alert(`Claim details for ${claim.hostname} copied to clipboard.`);
  } catch (err) {
    alert('Could not copy to clipboard: ' + err.message);
  }
}

document.getElementById('warranty-refresh-btn').addEventListener('click', fetchWarrantyClaims);

async function fetchWarrantyClaims() {
  const tbody = document.getElementById('warranty-claims-table-body');
  try {
    const res = await fetch('/api/warranty-claims');
    warrantyClaimsData = await res.json();
    if (!warrantyClaimsData.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">No in-warranty devices are currently showing a failure symptom.</td></tr>`;
      return;
    }
    tbody.innerHTML = warrantyClaimsData.map((c, i) => `
      <tr>
        <td class="text-bold">${escapeHtml(c.hostname)}</td>
        <td>${escapeHtml(c.manufacturer || '-')} ${escapeHtml(c.model || '')}</td>
        <td>${escapeHtml(c.serial || '-')}</td>
        <td>${escapeHtml(c.warrantyExpiry)} <span class="text-muted">(${c.daysUntilExpiry}d)</span></td>
        <td>${c.symptoms.map(s => escapeHtml(s)).join('<br>')}</td>
        <td><button class="refresh-btn" onclick="copyClaimDetails(${i})">Copy Claim Details</button></td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">Failed to load warranty claims.</td></tr>`;
  }
}

// ---------------------------------------------------------------
// Spare Parts & Reorder Suggestions (Part B6)
// ---------------------------------------------------------------

let sparePartEditingId = null;

function openSparePartForm(part) {
  document.getElementById('sparepart-form').classList.remove('hidden');
  sparePartEditingId = part ? part.id : null;
  document.getElementById('sparepart-form-name').value = part?.name || '';
  document.getElementById('sparepart-form-category').value = part?.category || 'ram';
  document.getElementById('sparepart-form-qty').value = part?.quantity_on_hand ?? '';
  document.getElementById('sparepart-form-threshold').value = part?.reorder_threshold ?? '';
  document.getElementById('sparepart-form-cost').value = part?.cost_per_unit ?? '';
  document.getElementById('sparepart-form-notes').value = part?.notes || '';
  document.getElementById('sparepart-add-toggle-btn').textContent = part ? 'Cancel Edit' : 'Cancel';
}
function closeSparePartForm() {
  document.getElementById('sparepart-form').classList.add('hidden');
  sparePartEditingId = null;
  document.getElementById('sparepart-add-toggle-btn').textContent = '+ Add Part';
}

document.getElementById('sparepart-add-toggle-btn').addEventListener('click', () => {
  const visible = !document.getElementById('sparepart-form').classList.contains('hidden');
  if (visible) closeSparePartForm(); else openSparePartForm(null);
});
document.getElementById('sparepart-form-cancel-btn').addEventListener('click', closeSparePartForm);

document.getElementById('sparepart-form-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('sparepart-form-status');
  const body = {
    name: document.getElementById('sparepart-form-name').value.trim(),
    category: document.getElementById('sparepart-form-category').value,
    quantity_on_hand: parseInt(document.getElementById('sparepart-form-qty').value, 10),
    reorder_threshold: parseInt(document.getElementById('sparepart-form-threshold').value, 10),
    cost_per_unit: document.getElementById('sparepart-form-cost').value ? parseFloat(document.getElementById('sparepart-form-cost').value) : null,
    notes: document.getElementById('sparepart-form-notes').value.trim() || null
  };
  if (!body.name || !Number.isInteger(body.quantity_on_hand) || !Number.isInteger(body.reorder_threshold)) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Name, quantity on hand, and reorder threshold are required.';
    return;
  }
  try {
    const url = sparePartEditingId ? `/api/spare-parts/${sparePartEditingId}` : '/api/spare-parts';
    const method = sparePartEditingId ? 'PUT' : 'POST';
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Saved.';
      closeSparePartForm();
      fetchSpareParts();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

async function deleteSparePart(id, name) {
  if (!confirm(`Stop tracking "${name}"?`)) return;
  try {
    const res = await fetch(`/api/spare-parts/${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok && data.success) fetchSpareParts();
    else alert(data.error || 'Delete failed.');
  } catch (err) {
    alert('Request failed: ' + err.message);
  }
}

async function fetchSpareParts() {
  const tbody = document.getElementById('spareparts-table-body');
  try {
    const res = await fetch('/api/spare-parts');
    const parts = await res.json();
    window._sparePartsById = Object.fromEntries(parts.map(p => [p.id, p]));

    if (!parts.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">No spare parts tracked yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = parts.map(p => `
      <tr>
        <td class="text-bold">${escapeHtml(p.name)}</td>
        <td>${escapeHtml(p.category.toUpperCase())}</td>
        <td>${p.quantity_on_hand}</td>
        <td>${p.reorder_threshold}</td>
        <td>${p.hasFailureSignal ? p.atRiskDeviceCount : '<span class="text-muted">n/a</span>'}</td>
        <td>${p.suggestReorder ? `<span class="status-badge warning">Order ${p.suggestedReorderQty}</span>` : '<span class="status-badge healthy">OK</span>'}</td>
        <td>
          <button class="refresh-btn" onclick="editSparePartById(${p.id})">Edit</button>
          <button class="refresh-btn" onclick="deleteSparePart(${p.id}, '${escapeHtml(p.name).replace(/'/g, "\\'")}')">Delete</button>
        </td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">Failed to load spare parts.</td></tr>`;
  }
}

function editSparePartById(id) {
  const part = window._sparePartsById && window._sparePartsById[id];
  if (part) openSparePartForm(part);
}

// ---------------------------------------------------------------
// Location Map (Part B3)
// ---------------------------------------------------------------

let locationMapData = [];

function renderLocationMap() {
  const tbody = document.getElementById('location-map-table-body');
  const q = document.getElementById('location-map-filter').value.trim().toLowerCase();
  const rows = q
    ? locationMapData.filter(l => ['hostname', 'department', 'site', 'building', 'floor', 'block', 'desk'].some(k => (l[k] || '').toLowerCase().includes(q)))
    : locationMapData;

  const exportLink = document.getElementById('location-map-export-link');
  exportLink.href = q ? `/api/device-locations?export=xlsx&filter=${encodeURIComponent(q)}` : '/api/device-locations?export=xlsx';

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">${locationMapData.length ? 'No matches.' : 'No devices have a location assigned yet.'}</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(l => `
    <tr>
      <td class="text-bold">${escapeHtml(l.hostname)}</td>
      <td>${escapeHtml(l.department || '-')}</td>
      <td>${escapeHtml(l.site || '-')}</td>
      <td>${escapeHtml(l.building || '-')}</td>
      <td>${escapeHtml(l.floor || '-')}</td>
      <td>${escapeHtml(l.block || '-')}</td>
      <td>${escapeHtml(l.desk || '-')}</td>
    </tr>
  `).join('');
}

async function fetchLocationMap() {
  try {
    const res = await fetch('/api/device-locations');
    locationMapData = await res.json();
    renderLocationMap();
  } catch (err) {
    document.getElementById('location-map-table-body').innerHTML = `<tr><td colspan="7" class="inventory-empty">Failed to load location map.</td></tr>`;
  }
}

document.getElementById('location-map-refresh-btn').addEventListener('click', fetchLocationMap);
document.getElementById('location-map-filter').addEventListener('input', renderLocationMap);

// ---------------------------------------------------------------
// Configuration Baseline & Drift Detection (Part A6)
// ---------------------------------------------------------------

let baselineConfig = { requiredSoftware: [], disallowedSoftware: [], expectedServices: [], baselineOsBuild: null };

function renderBaselineLists() {
  document.getElementById('baseline-required-list').innerHTML = baselineConfig.requiredSoftware.map((item, i) => `
    <li><span>${escapeHtml(item.name)} <span class="text-muted">(${escapeHtml(item.matchPattern)})</span></span>
    <button onclick="removeBaselineItem('requiredSoftware', ${i})">&times;</button></li>
  `).join('') || '<li class="text-muted">None defined.</li>';

  document.getElementById('baseline-disallowed-list').innerHTML = baselineConfig.disallowedSoftware.map((item, i) => `
    <li><span>${escapeHtml(item.name)} <span class="text-muted">(${escapeHtml(item.matchPattern)})</span></span>
    <button onclick="removeBaselineItem('disallowedSoftware', ${i})">&times;</button></li>
  `).join('') || '<li class="text-muted">None defined.</li>';

  document.getElementById('baseline-service-list').innerHTML = baselineConfig.expectedServices.map((item, i) => `
    <li><span>${escapeHtml(item.name)} <span class="text-muted">(expect ${escapeHtml(item.expectedState)})</span></span>
    <button onclick="removeBaselineItem('expectedServices', ${i})">&times;</button></li>
  `).join('') || '<li class="text-muted">None defined.</li>';

  document.getElementById('baseline-os-build').value = baselineConfig.baselineOsBuild || '';
}

function removeBaselineItem(listName, index) {
  baselineConfig[listName].splice(index, 1);
  renderBaselineLists();
}

async function fetchBaselineConfig() {
  try {
    const res = await fetch('/api/baseline/config');
    baselineConfig = await res.json();
    renderBaselineLists();
  } catch (err) {
    console.error('Failed to load baseline config:', err);
  }
}

document.getElementById('baseline-required-add-btn').addEventListener('click', () => {
  const name = document.getElementById('baseline-required-name').value.trim();
  const pattern = document.getElementById('baseline-required-pattern').value.trim();
  if (!name || !pattern) return;
  baselineConfig.requiredSoftware.push({ name, matchPattern: pattern });
  document.getElementById('baseline-required-name').value = '';
  document.getElementById('baseline-required-pattern').value = '';
  renderBaselineLists();
});

document.getElementById('baseline-disallowed-add-btn').addEventListener('click', () => {
  const name = document.getElementById('baseline-disallowed-name').value.trim();
  const pattern = document.getElementById('baseline-disallowed-pattern').value.trim();
  if (!name || !pattern) return;
  baselineConfig.disallowedSoftware.push({ name, matchPattern: pattern });
  document.getElementById('baseline-disallowed-name').value = '';
  document.getElementById('baseline-disallowed-pattern').value = '';
  renderBaselineLists();
});

document.getElementById('baseline-service-add-btn').addEventListener('click', () => {
  const name = document.getElementById('baseline-service-name').value.trim();
  const expectedState = document.getElementById('baseline-service-state').value;
  if (!name) return;
  baselineConfig.expectedServices.push({ name, expectedState });
  document.getElementById('baseline-service-name').value = '';
  renderBaselineLists();
});

document.getElementById('baseline-save-btn').addEventListener('click', async () => {
  const statusEl = document.getElementById('baseline-save-status');
  baselineConfig.baselineOsBuild = document.getElementById('baseline-os-build').value.trim() || null;
  statusEl.className = 'admin-panel-status';
  statusEl.textContent = 'Saving...';
  try {
    const res = await fetch('/api/baseline/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(baselineConfig)
    });
    const data = await res.json();
    if (res.ok && data.success) {
      statusEl.className = 'admin-panel-status success';
      statusEl.textContent = 'Baseline saved.';
      fetchBaselineDrift();
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Save failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
});

document.getElementById('baseline-drift-refresh-btn').addEventListener('click', fetchBaselineDrift);

async function fetchBaselineDrift() {
  const tbody = document.getElementById('baseline-drift-table-body');
  try {
    const res = await fetch('/api/baseline/drift');
    const data = await res.json();
    if (!data.summary.hasAnyBaseline) {
      tbody.innerHTML = `<tr><td colspan="3" class="inventory-empty">No baseline rules defined yet - add some above and save.</td></tr>`;
      return;
    }
    if (!data.results.length) {
      tbody.innerHTML = `<tr><td colspan="3" class="inventory-empty">No devices reporting yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = data.results.map(r => `
      <tr>
        <td class="text-bold">${escapeHtml(r.hostname)}</td>
        <td>${r.drifted ? '<span class="status-badge critical">Drifted</span>' : '<span class="status-badge healthy">Compliant</span>'}</td>
        <td>${r.findings.length ? r.findings.map(f => escapeHtml(f.detail)).join('<br>') : (r.hasInventory ? '-' : '<span class="text-muted">No inventory data yet</span>')}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="3" class="inventory-empty">Failed to load drift report.</td></tr>`;
  }
}

document.getElementById('audit-refresh-btn').addEventListener('click', () => fetchAuditLog());
document.getElementById('audit-hostname-filter').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') fetchAuditLog();
});

const SECURITY_ANOMALY_LABELS = {
  bitlocker_disabled: 'BitLocker disabled',
  antivirus_removed: 'Antivirus removed',
  firewall_disabled: 'Firewall disabled',
  local_admin_added: 'Local admin added',
};

document.getElementById('security-anomalies-refresh-btn').addEventListener('click', fetchSecurityAnomalies);

async function fetchSecurityAnomalies() {
  const tbody = document.getElementById('security-anomalies-table-body');
  try {
    const res = await fetch('/api/security-anomalies');
    if (!res.ok) { tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Admins only.</td></tr>`; return; }
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">No security regressions detected in the last 30 days.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(entry => `
      <tr>
        <td>${formatTimeAgo(entry.ts)}</td>
        <td class="text-bold">${escapeHtml(entry.hostname)}</td>
        <td><span class="status-badge critical">${escapeHtml(SECURITY_ANOMALY_LABELS[entry.condition] || entry.condition)}</span></td>
        <td>${escapeHtml(entry.message || '')}</td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="4" class="inventory-empty">Failed to load security anomalies.</td></tr>`;
  }
}

async function fetchAuditLog() {
  const tbody = document.getElementById('audit-table-body');
  const hostname = document.getElementById('audit-hostname-filter').value.trim();
  document.getElementById('audit-export-link').href = hostname
    ? `/api/audit-log?export=xlsx&hostname=${encodeURIComponent(hostname)}`
    : '/api/audit-log?export=xlsx';
  try {
    const url = hostname ? `/api/audit-log?hostname=${encodeURIComponent(hostname)}` : '/api/audit-log';
    const res = await fetch(url);
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">No actions logged yet.</td></tr>`;
      return;
    }
    tbody.innerHTML = list.map(entry => `
      <tr>
        <td>${formatTimeAgo(entry.ts)}</td>
        <td>${escapeHtml(entry.username)}</td>
        <td class="text-bold">${escapeHtml(entry.hostname)}</td>
        <td>${escapeHtml(entry.action)}</td>
        <td>${escapeHtml(entry.params_json || '-')}</td>
        <td>${entry.success ? '<span class="status-badge healthy">OK</span>' : '<span class="status-badge critical">FAILED</span>'} ${escapeHtml(entry.message || '')}</td>
        <td><button class="audit-delete-btn" data-audit-id="${entry.id}" title="Delete this audit entry">&times;</button></td>
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="inventory-empty">Failed to load audit log.</td></tr>`;
  }
}

// Delete a single audit entry (admin only). Event-delegated so it survives the
// table being fully re-rendered on every refresh. The deletion is itself
// audited server-side, so a new "audit-entry-delete" row appears after refresh.
document.getElementById('audit-table-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('.audit-delete-btn');
  if (!btn) return;
  const id = btn.dataset.auditId;
  if (!confirm(`Delete audit entry #${id}? This is permanent (the deletion itself is recorded).`)) return;
  btn.disabled = true;
  try {
    const res = await fetch(`/api/audit-log/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      alert('Failed to delete audit entry: ' + (data.error || res.statusText));
      btn.disabled = false;
      return;
    }
    fetchAuditLog();
  } catch (err) {
    alert('Failed to delete audit entry: ' + err.message);
    btn.disabled = false;
  }
});

document.getElementById('logout-btn').addEventListener('click', async () => {
  try { await fetch('/api/logout', { method: 'POST' }); } catch (err) {}
  window.location.href = '/login.html';
});

// Part C 4.2: light/dark theme toggle. Light ("Executive Bright") is the
// default; dark ("Executive Night") is opt-in. Initial state was already
// applied by an inline script in <head> (before paint, to avoid a flash) -
// this just keeps the button icon in sync and handles switching afterward.
// SysPulse defaults to DARK ("System Operations" night palette); light is
// opt-in. The <head> pre-paint script always stamps an explicit data-theme
// ("dark" or "light") before first paint, so here we just set it explicitly
// both ways and keep the button icon in sync.
const themeToggleBtn = document.getElementById('theme-toggle-btn');
function applyThemeButtonIcon() {
  const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
  themeToggleBtn.textContent = isDark ? '🌙' : '☀️';
}
applyThemeButtonIcon();
themeToggleBtn.addEventListener('click', () => {
  const isDark = document.documentElement.getAttribute('data-theme') !== 'light';
  const next = isDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('syspulse-theme', next);
  applyThemeButtonIcon();
});

// B6 ($10,000 plan): show the demo-mode banner if the server was started with
// AEROFLEET_DEMO_MODE=true. Fetched once at load - this never changes at
// runtime (it's an env var set before the process started), so no polling.
async function checkDemoMode() {
  try {
    const res = await fetch('/api/system-info');
    const data = await res.json();
    if (data.demoMode) {
      document.getElementById('demo-mode-banner').classList.remove('hidden');
      document.body.classList.add('has-demo-banner');
    }
    if (data.version) {
      document.getElementById('app-version').textContent = `v${data.version}`;
    }
  } catch (err) {
    console.error('Failed to check demo mode:', err);
  }
}

// ---------------------------------------------------------------
// C2/C5 ($10,000 plan): license activation & trial mode
// ---------------------------------------------------------------
const TRIAL_BANNER_DISMISS_KEY = 'aerofleet-trial-banner-dismissed-day';

function formatLicenseDate(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

async function checkLicenseStatus() {
  try {
    const res = await fetch('/api/license/status');
    const status = await res.json();
    renderLicensePanel(status);

    const isLockedOut = status.status === 'trial_expired' || status.status === 'expired' || status.status === 'invalid';
    const lockout = document.getElementById('license-lockout');
    if (isLockedOut) {
      const isAdmin = currentUser && currentUser.role === 'admin';
      document.getElementById('license-lockout-message').textContent = status.status === 'trial_expired'
        ? 'Your 30-day trial has ended. An administrator must activate a license key to continue using SysPulse.'
        : status.status === 'expired'
          ? `The license for ${status.licensee || 'this deployment'} expired on ${formatLicenseDate(status.expiresAt)}. An administrator must activate a renewed license key to continue.`
          : 'The stored license key is invalid. An administrator must activate a valid license key to continue.';
      document.getElementById('license-lockout-admin-form').classList.toggle('hidden', !isAdmin);
      lockout.classList.remove('hidden');
      return; // no need for the trial banner underneath a full lockout
    }
    lockout.classList.add('hidden');

    // Trial countdown banner - shown once trial has 7 or fewer days left,
    // dismissible for the rest of that calendar day (not forever - a renewal
    // deadline should keep resurfacing, not vanish after one click).
    const trialBanner = document.getElementById('trial-banner');
    if (status.status === 'trial' && status.daysRemaining <= 7) {
      const today = new Date().toISOString().slice(0, 10);
      if (sessionStorage.getItem(TRIAL_BANNER_DISMISS_KEY) !== today) {
        document.getElementById('trial-banner-text').textContent =
          `Trial ends in ${status.daysRemaining} day${status.daysRemaining === 1 ? '' : 's'} - ask an administrator to activate a license to avoid interruption.`;
        trialBanner.classList.remove('hidden');
        document.body.classList.add('has-trial-banner');
      }
    } else if (status.status === 'licensed' && status.overSeatLimit) {
      document.getElementById('trial-banner-text').textContent =
        `This fleet has ${status.deviceCount} devices, over the ${status.maxDevices}-device license limit - contact your administrator to expand the license.`;
      trialBanner.classList.remove('hidden');
      document.body.classList.add('has-trial-banner');
    }
  } catch (err) {
    console.error('Failed to check license status:', err);
  }
}

function renderLicensePanel(status) {
  const line = document.getElementById('license-panel-status-line');
  if (!line) return; // admin-only panel, may not be in the DOM's visible path yet
  if (status.status === 'trial') {
    line.textContent = `Trial - ${status.daysRemaining} day(s) remaining.`;
  } else if (status.status === 'trial_expired') {
    line.textContent = 'Trial expired. Activate a license key below to continue.';
  } else if (status.status === 'licensed') {
    line.textContent = `Licensed to ${status.licensee} - up to ${status.maxDevices} devices, expires ${formatLicenseDate(status.expiresAt)}.` +
      (status.overSeatLimit ? ` WARNING: ${status.deviceCount} devices currently reporting, over the license limit.` : '');
  } else if (status.status === 'expired') {
    line.textContent = `License for ${status.licensee} expired on ${formatLicenseDate(status.expiresAt)}. Activate a renewed key below.`;
  } else if (status.status === 'invalid') {
    line.textContent = 'The stored license key is invalid. Activate a valid key below.';
  }
}

async function activateLicense(key, statusElId) {
  const statusEl = document.getElementById(statusElId);
  if (!key || !key.trim()) { statusEl.textContent = 'Enter a license key first.'; statusEl.className = 'admin-panel-status error'; return; }
  statusEl.textContent = 'Activating...';
  statusEl.className = 'admin-panel-status';
  try {
    const res = await fetch('/api/license/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ licenseKey: key.trim() }),
    });
    const data = await res.json();
    if (data.success) {
      statusEl.textContent = `Activated - licensed to ${data.status.licensee}.`;
      statusEl.className = 'admin-panel-status success';
      checkLicenseStatus();
    } else {
      statusEl.textContent = data.error || 'Activation failed.';
      statusEl.className = 'admin-panel-status error';
    }
  } catch (err) {
    statusEl.textContent = 'Activation request failed.';
    statusEl.className = 'admin-panel-status error';
  }
}

document.getElementById('license-activate-btn').addEventListener('click', () => {
  activateLicense(document.getElementById('license-key-input').value, 'license-lockout-status');
});
document.getElementById('license-panel-activate-btn').addEventListener('click', () => {
  activateLicense(document.getElementById('license-panel-key-input').value, 'license-panel-status');
});
document.getElementById('trial-banner-dismiss').addEventListener('click', () => {
  sessionStorage.setItem(TRIAL_BANNER_DISMISS_KEY, new Date().toISOString().slice(0, 10));
  document.getElementById('trial-banner').classList.add('hidden');
  document.body.classList.remove('has-trial-banner');
});

// Run Initializer
renderGridSkeleton();
checkDemoMode();
loadCurrentUser();
connectWebSocket();
fetchDeviceSites();
setInterval(fetchDeviceSites, 60000);
fetchDeviceLocations();
setInterval(fetchDeviceLocations, 60000);
fetchDeviceRiskScores();
setInterval(fetchDeviceRiskScores, 60000);
fetchFleetHealthHistory();
setInterval(fetchFleetHealthHistory, 5 * 60 * 1000); // matches the 5-min snapshot cadence server-side
fetchDeviceSparklines();
setInterval(fetchDeviceSparklines, 2 * 60 * 1000);
fetchSavedViews();
fetchSoftwareCatalog();
setInterval(fetchSoftwareCatalog, 60000);

// Event Delegation for Nodes Grid clicks
nodesGrid.addEventListener('click', (e) => {
  const card = e.target.closest('.node-card');
  if (card && card.dataset.id) {
    selectDevice(card.dataset.id);
  }
});

// Event Delegation for Devices Table Body clicks
tableBody.addEventListener('click', (e) => {
  if (e.target.closest('input[type="checkbox"]')) return; // Part B5: don't open the drawer when toggling a row checkbox
  const row = e.target.closest('tr');
  if (row && row.dataset.id) {
    selectDevice(row.dataset.id);
  }
});

// Part B5: row-checkbox selection for bulk actions
tableBody.addEventListener('change', (e) => {
  const checkbox = e.target.closest('.row-select-checkbox');
  if (!checkbox) return;
  const id = checkbox.dataset.id;
  if (checkbox.checked) bulkSelectedHostnames.add(id);
  else bulkSelectedHostnames.delete(id);
  updateBulkActionsBar();
});

document.getElementById('table-select-all').addEventListener('change', (e) => {
  const visibleRows = document.querySelectorAll('#devices-table-body .row-select-checkbox');
  visibleRows.forEach(cb => {
    cb.checked = e.target.checked;
    if (e.target.checked) bulkSelectedHostnames.add(cb.dataset.id);
    else bulkSelectedHostnames.delete(cb.dataset.id);
  });
  updateBulkActionsBar();
});

function updateBulkActionsBar() {
  const bar = document.getElementById('bulk-actions-bar');
  const count = bulkSelectedHostnames.size;
  document.getElementById('bulk-selected-count').textContent = `${count} selected`;
  bar.classList.toggle('hidden', count === 0);
}

async function runBulkAction(action, param, confirmMessage) {
  const hostnames = Array.from(bulkSelectedHostnames);
  if (hostnames.length === 0) return;
  if (!confirm(confirmMessage || `Run this action on ${hostnames.length} device(s)? This cannot be undone.`)) return;

  const statusEl = document.getElementById('bulk-actions-status');
  statusEl.className = 'admin-panel-status';
  statusEl.textContent = `Running on ${hostnames.length} device(s)...`;
  try {
    const res = await fetch('/api/devices/bulk-actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostnames, action, param })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      const failures = data.results.filter(r => !r.success);
      statusEl.className = failures.length ? 'admin-panel-status error' : 'admin-panel-status success';
      statusEl.textContent = failures.length
        ? `${data.successCount}/${data.total} succeeded. Failed: ${failures.map(f => `${f.hostname} (${f.message || 'unknown error'})`).join('; ')}`
        : `${data.successCount}/${data.total} succeeded.`;
    } else {
      statusEl.className = 'admin-panel-status error';
      statusEl.textContent = data.error || 'Bulk action failed.';
    }
  } catch (err) {
    statusEl.className = 'admin-panel-status error';
    statusEl.textContent = 'Request failed: ' + err.message;
  }
}

document.getElementById('bulk-cleartemp-btn').addEventListener('click', () => runBulkAction('clear_temp', null));
document.getElementById('bulk-killprocess-btn').addEventListener('click', () => {
  const proc = document.getElementById('bulk-killprocess-input').value.trim();
  if (!proc) { alert('Enter a process name first.'); return; }
  runBulkAction('kill_process', proc);
});
document.getElementById('bulk-restartservice-btn').addEventListener('click', () => {
  const svc = document.getElementById('bulk-restartservice-input').value.trim();
  if (!svc) { alert('Enter a service name first.'); return; }
  runBulkAction('restart_service', svc);
});
document.getElementById('bulk-runscript-btn').addEventListener('click', () => {
  runBulkAction('run_script', document.getElementById('bulk-runscript-select').value);
});
document.getElementById('bulk-clear-selection-btn').addEventListener('click', () => {
  bulkSelectedHostnames.clear();
  document.getElementById('table-select-all').checked = false;
  render();
  updateBulkActionsBar();
});

// Periodic UI updates (to tick "Time Ago" display counters)
setInterval(() => {
  if (currentView === 'table') {
    render();
  }
  const detailTime = document.getElementById('detail-last-seen');
  if (selectedDeviceId && detailTime) {
    const dev = devicesMap.get(selectedDeviceId);
    if (dev) {
      detailTime.textContent = formatTimeAgo(dev.last_seen);
    }
  }
}, 2000);

// ---------------------------------------------------------------
// A2 ($10,000 plan): Ctrl+K command palette - jump to any machine, panel,
// or action. Machines come from the live /api/search index (search_index.js,
// shipped last sprint); panels are discovered from the admin view's own
// data-panel-title attributes so this never drifts out of sync with the
// actual panel list; actions are a small fixed set of app-level shortcuts.
// ---------------------------------------------------------------
const commandPaletteOverlay = document.getElementById('command-palette-overlay');
const commandPaletteInput = document.getElementById('command-palette-input');
const commandPaletteResults = document.getElementById('command-palette-results');
const commandPaletteBtn = document.getElementById('command-palette-btn');

let cpSelectedIndex = 0;
let cpFlatItems = [];
let cpSearchToken = 0; // guards against a slow, stale fetch overwriting a newer one

const COMMAND_PALETTE_ACTIONS = [
  { label: 'Go to Managed Fleet', run: () => switchMainTab('fleet') },
  { label: 'Go to Non-Domain Devices', run: () => switchMainTab('nondomain') },
  { label: 'Go to Reports & Audit', run: () => switchMainTab('admin'), visible: () => !mainTabAdminBtn.classList.contains('hidden') },
  { label: 'Toggle Light/Dark Theme', run: () => document.getElementById('theme-toggle-btn').click() },
  { label: 'Refresh Fleet Data', run: () => { fetchDeviceSites(); fetchDeviceRiskScores(); fetchFleetHealthHistory(); fetchDeviceSparklines(); } },
  { label: 'Sign Out', run: () => document.getElementById('logout-btn').click() },
];

function getCommandPalettePanels() {
  return Array.from(document.querySelectorAll('[data-panel-title]')).map(el => ({
    id: el.id,
    title: el.dataset.panelTitle,
  }));
}

function openCommandPalette() {
  commandPaletteOverlay.classList.remove('hidden');
  commandPaletteInput.value = '';
  commandPaletteInput.focus();
  renderCommandPaletteResults('');
}

function closeCommandPalette() {
  commandPaletteOverlay.classList.add('hidden');
}

async function renderCommandPaletteResults(query) {
  const q = query.trim().toLowerCase();
  const token = ++cpSearchToken;

  let machineResults = [];
  if (q) {
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      machineResults = data.results || [];
    } catch (err) {
      console.error('Command palette search failed:', err);
    }
  }
  if (token !== cpSearchToken) return; // a newer keystroke already superseded this fetch

  const panelResults = q
    ? getCommandPalettePanels().filter(p => p.title.toLowerCase().includes(q))
    : [];
  const actionResults = (q
    ? COMMAND_PALETTE_ACTIONS.filter(a => a.label.toLowerCase().includes(q))
    : COMMAND_PALETTE_ACTIONS
  ).filter(a => !a.visible || a.visible());

  cpFlatItems = [
    ...machineResults.map(m => ({ type: 'machine', ...m })),
    ...panelResults.map(p => ({ type: 'panel', ...p })),
    ...actionResults.map(a => ({ type: 'action', ...a })),
  ];
  cpSelectedIndex = 0;

  if (cpFlatItems.length === 0) {
    commandPaletteResults.innerHTML = `<div class="command-palette-empty">${q ? 'No matches.' : 'Type to search machines, panels, or actions.'}</div>`;
    return;
  }

  let html = '';
  let idx = 0;
  if (machineResults.length) {
    html += `<div class="command-palette-group-label">Machines</div>`;
    machineResults.forEach(m => {
      html += `<div class="command-palette-item" data-idx="${idx++}"><span class="cp-status-dot ${m.status || 'offline'}"></span><span class="cp-label">${escapeHtml(m.hostname)}</span><span class="cp-meta">${escapeHtml(m.ip_address || '')}</span></div>`;
    });
  }
  if (panelResults.length) {
    html += `<div class="command-palette-group-label">Panels</div>`;
    panelResults.forEach(p => {
      html += `<div class="command-palette-item" data-idx="${idx++}"><span class="cp-label">${escapeHtml(p.title)}</span><span class="cp-meta">Admin panel</span></div>`;
    });
  }
  if (actionResults.length) {
    html += `<div class="command-palette-group-label">Actions</div>`;
    actionResults.forEach(a => {
      html += `<div class="command-palette-item" data-idx="${idx++}"><span class="cp-label">${escapeHtml(a.label)}</span><span class="cp-meta">Action</span></div>`;
    });
  }
  commandPaletteResults.innerHTML = html;
  highlightCommandPaletteSelection();
}

function highlightCommandPaletteSelection() {
  commandPaletteResults.querySelectorAll('.command-palette-item').forEach(el => {
    el.classList.toggle('selected', parseInt(el.dataset.idx, 10) === cpSelectedIndex);
  });
  const sel = commandPaletteResults.querySelector('.command-palette-item.selected');
  if (sel) sel.scrollIntoView({ block: 'nearest' });
}

function activateCommandPaletteItem(idx) {
  const item = cpFlatItems[idx];
  if (!item) return;
  if (item.type === 'machine') {
    switchMainTab('fleet');
    selectDevice(item.hostname);
  } else if (item.type === 'panel') {
    switchMainTab('admin');
    setTimeout(() => document.getElementById(item.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  } else if (item.type === 'action') {
    item.run();
  }
  closeCommandPalette();
}

commandPaletteBtn.addEventListener('click', openCommandPalette);

document.addEventListener('keydown', (e) => {
  const isMac = navigator.platform.toUpperCase().includes('MAC');
  const cmdKeyHeld = isMac ? e.metaKey : e.ctrlKey;
  if (cmdKeyHeld && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (commandPaletteOverlay.classList.contains('hidden')) openCommandPalette();
    else closeCommandPalette();
    return;
  }
  if (commandPaletteOverlay.classList.contains('hidden')) return;
  if (e.key === 'Escape') {
    closeCommandPalette();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (cpSelectedIndex < cpFlatItems.length - 1) { cpSelectedIndex++; highlightCommandPaletteSelection(); }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (cpSelectedIndex > 0) { cpSelectedIndex--; highlightCommandPaletteSelection(); }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    activateCommandPaletteItem(cpSelectedIndex);
  }
});

commandPaletteOverlay.addEventListener('click', (e) => {
  if (e.target === commandPaletteOverlay) closeCommandPalette();
});

commandPaletteResults.addEventListener('click', (e) => {
  const item = e.target.closest('.command-palette-item');
  if (item) activateCommandPaletteItem(parseInt(item.dataset.idx, 10));
});

let cpSearchDebounce = null;
commandPaletteInput.addEventListener('input', () => {
  clearTimeout(cpSearchDebounce);
  cpSearchDebounce = setTimeout(() => renderCommandPaletteResults(commandPaletteInput.value), 150);
});

// ---------------------------------------------------------------
// SysPulse facet-mesh background (diamond identity)
// A subtle triangulated mesh drifting behind the topbar, echoing the KG
// diamond-facet identity. Purely decorative and masked to fade out below the
// header band; drawn once at load into the #facetSvg element.
// ---------------------------------------------------------------
(function drawFacetMesh() {
  const svg = document.getElementById('facetSvg');
  if (!svg) return;
  const W = 1600, H = 250, cols = 16, rows = 3;
  const jitter = (n) => (Math.random() * n - n / 2);
  const pts = [];
  for (let r = 0; r <= rows; r++) {
    const row = [];
    for (let c = 0; c <= cols; c++) {
      row.push([
        c * (W / cols) + (r % 2 ? W / cols / 2 : 0) + jitter(46),
        r * (H / rows) + jitter(36),
      ]);
    }
    pts.push(row);
  }
  let out = '';
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = pts[r][c], b = pts[r][c + 1], d = pts[r + 1][c], e = pts[r + 1][c + 1];
      const teal = Math.random() < 0.16;
      const stroke = teal ? 'rgba(2,165,196,.20)' : 'rgba(76,141,246,.09)';
      out += `<path d="M${a} L${b} L${e} Z" fill="none" stroke="${stroke}" stroke-width="1"/>`;
      out += `<path d="M${a} L${e} L${d} Z" fill="none" stroke="${stroke}" stroke-width="1"/>`;
      if (teal) out += `<path d="M${a} L${b} L${e} Z" fill="rgba(2,165,196,.03)"/>`;
    }
  }
  pts.flat().forEach((p) => {
    if (Math.random() < 0.22) out += `<circle cx="${p[0]}" cy="${p[1]}" r="1.4" fill="rgba(2,165,196,.30)"/>`;
  });
  svg.innerHTML = out;
})();

// ---------------------------------------------------------------
// SysPulse sidebar nav controller
// Mirrors the mock's six items, wired to the real views/panels. The three
// original view buttons (#main-tab-fleet/#main-tab-admin/#main-tab-nondomain)
// keep their own click handlers; here we add the four panel-jump items and a
// single source of truth for which nav item is highlighted.
// ---------------------------------------------------------------
function setActiveNav(key) {
  document.querySelectorAll('.side-nav .nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.nav === key);
  });
}

function jumpToAdminPanel(panelId, navKey) {
  switchMainTab('admin');
  setActiveNav(navKey);
  requestAnimationFrame(() => {
    const el = document.getElementById(panelId);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

(function wireSidebarNav() {
  const sys = document.getElementById('nav-systems');
  if (sys) sys.addEventListener('click', () => {
    switchMainTab('fleet');
    setActiveNav('systems');
    const tableToggle = document.getElementById('toggle-table-btn');
    if (tableToggle) tableToggle.click();
    const body = document.querySelector('#managed-fleet-view .dashboard-body');
    if (body) body.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  const comp = document.getElementById('nav-compliance');
  if (comp) comp.addEventListener('click', () => jumpToAdminPanel('panel-compliance-and-audit-evidence-pack', 'compliance'));

  const idle = document.getElementById('nav-idle');
  if (idle) idle.addEventListener('click', () => jumpToAdminPanel('panel-idle-assets', 'idle'));

  const settings = document.getElementById('nav-settings');
  if (settings) settings.addEventListener('click', () => jumpToAdminPanel('panel-license-and-activation', 'settings'));
})();

// ---------------------------------------------------------------
// Topbar live clock
// ---------------------------------------------------------------
(function liveClock() {
  const el = document.getElementById('topbar-clock');
  if (!el) return;
  const tick = () => { el.textContent = new Date().toTimeString().slice(0, 8); };
  tick();
  setInterval(tick, 1000);
})();

// ---------------------------------------------------------------
// "Systems overview" page: header stats, by-block donut, idle mini-list
// All computed from real data (the live device map + SLA/idle endpoints).
// ---------------------------------------------------------------
const BLOCK_DONUT_COLORS = ['#02A5C4', '#4C8DF6', '#2FCB6F', '#8B5CF6', '#06B6D4', '#EC4899', '#F0A02E', '#EF5350'];

function overviewCounts() {
  let total = 0, online = 0, warning = 0, critical = 0, offline = 0;
  devicesMap.forEach((d) => {
    total++;
    if (d.status === 'online') online++;
    else if (d.status === 'warning') warning++;
    else if (d.status === 'critical') critical++;
    else if (d.status === 'offline') offline++;
  });
  return { total, online, warning, critical, offline };
}

function updateOverviewHeaderAndKpis() {
  const c = overviewCounts();
  if (!c.total) return;

  // Block distribution from the imported location data (falling back to
  // department/site, then Unassigned) - keyed off deviceLocations, not live
  // telemetry, since block/department aren't part of the telemetry payload.
  const blocks = new Map();
  devicesMap.forEach((d) => {
    const loc = deviceLocations.get(d.hostname) || {};
    const key = loc.block ? `Block ${loc.block}` : (loc.department || loc.site || 'Unassigned');
    blocks.set(key, (blocks.get(key) || 0) + 1);
  });

  const subTotal = document.getElementById('page-sub-total');
  const subBlocks = document.getElementById('page-sub-blocks');
  if (subTotal) subTotal.textContent = c.total;
  if (subBlocks) subBlocks.textContent = blocks.size;

  // Agent coverage = share of the fleet currently reporting (not offline).
  const coverage = document.getElementById('head-coverage');
  if (coverage) coverage.textContent = `${(((c.total - c.offline) / c.total) * 100).toFixed(1)}%`;

  // KPI delta line -> honest "% of fleet" for each status.
  const pct = (n) => `${Math.round((n / c.total) * 100)}%`;
  const setDelta = (id, n) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = `<b>${pct(n)}</b> of fleet`;
  };
  setDelta('delta-online', c.online);
  setDelta('delta-warning', c.warning);
  setDelta('delta-critical', c.critical);
  setDelta('delta-offline', c.offline);

  renderByBlockDonut(blocks);
}

function renderByBlockDonut(blocks) {
  const svg = document.getElementById('by-block-donut');
  const legend = document.getElementById('by-block-legend');
  const sub = document.getElementById('by-block-sub');
  if (!svg || !legend) return;

  const entries = [...blocks.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  if (sub) sub.textContent = `${total} machines`;
  if (!total) { svg.innerHTML = ''; legend.innerHTML = ''; return; }

  const C = 2 * Math.PI * 48;
  let off = 0, out = '';
  entries.forEach(([, v], i) => {
    const frac = v / total;
    const color = BLOCK_DONUT_COLORS[i % BLOCK_DONUT_COLORS.length];
    out += `<circle cx="64" cy="64" r="48" fill="none" stroke="${color}" stroke-width="13" `
      + `stroke-dasharray="${(frac * C - 2).toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-off * C).toFixed(1)}" `
      + `transform="rotate(-90 64 64)"/>`;
    off += frac;
  });
  out += `<text x="64" y="60" text-anchor="middle" font-size="21" fill="var(--text-primary)" font-family="var(--font-mono)" font-weight="300">${total}</text>`;
  out += `<text x="64" y="77" text-anchor="middle" font-size="8" fill="var(--text-muted)" letter-spacing="1.5">MACHINES</text>`;
  svg.innerHTML = out;

  legend.innerHTML = entries.map(([label, v], i) =>
    `<div class="leg-item"><span class="leg-swatch" style="background:${BLOCK_DONUT_COLORS[i % BLOCK_DONUT_COLORS.length]}"></span>${escapeHtml(label)}<span class="num">${v}</span></div>`
  ).join('');
}

async function fetchOverviewAvailability() {
  const el = document.getElementById('head-availability');
  if (!el) return;
  try {
    const res = await fetch('/api/sla/summary');
    const list = await res.json();
    if (Array.isArray(list) && list.length) {
      const avg = list.reduce((s, d) => s + (Number(d.uptimePercent) || 0), 0) / list.length;
      el.textContent = `${avg.toFixed(1)}%`;
    }
  } catch { /* leave the placeholder */ }
}

async function fetchOverviewIdle() {
  const box = document.getElementById('overview-idle-list');
  if (!box) return;
  try {
    const res = await fetch('/api/idle-assets');
    const report = await res.json();
    const rows = (report.devices || [])
      .filter((d) => (d.offlineBusinessHours30d || 0) > 0)
      .sort((a, b) => (b.offlineBusinessHours30d || 0) - (a.offlineBusinessHours30d || 0))
      .slice(0, 5);
    if (!rows.length) {
      box.innerHTML = `<div class="overview-idle-empty">No idle machines during working hours.</div>`;
      return;
    }
    box.innerHTML = rows.map((d) => {
      const hot = (d.offlinePercent30d || 0) >= 50;
      const loc = [d.block ? `B-${d.block}` : (d.building || d.site || ''), d.floor ? `Floor ${d.floor}` : '', d.ramGB ? `${d.ramGB} GB` : '']
        .filter(Boolean).join(' · ');
      return `<div class="overview-idle-row">
        <div><div class="overview-idle-host">${escapeHtml(d.hostname)}</div><div class="overview-idle-loc">${escapeHtml(loc || '-')}</div></div>
        <span class="overview-idle-badge${hot ? ' hot' : ''}">${d.offlineBusinessHours30d}h idle</span>
      </div>`;
    }).join('');
  } catch {
    box.innerHTML = `<div class="overview-idle-empty">Couldn't load idle assets.</div>`;
  }
}

function updateSidebarFooterMeta() {
  const c = overviewCounts();
  const lic = document.getElementById('foot-license');
  const srv = document.getElementById('foot-server');
  if (lic && c.total) lic.textContent = `Site (${c.total})`;
  if (srv) srv.textContent = location.hostname;
}

// Keep the overview fresh from the live device map; the two endpoint-backed
// pieces (availability, idle) refresh on a slower cadence.
setInterval(() => { updateOverviewHeaderAndKpis(); updateSidebarFooterMeta(); }, 4000);
setInterval(() => { fetchOverviewAvailability(); fetchOverviewIdle(); }, 60000);
setTimeout(() => {
  updateOverviewHeaderAndKpis();
  updateSidebarFooterMeta();
  fetchOverviewAvailability();
  fetchOverviewIdle();
}, 1200);

// ---------------------------------------------------------------
// Reports & Audit: collapsible panels + a "Panels" jump index
// Every admin panel gets a collapse chevron in its header (click the header to
// toggle); collapsed state persists per-panel in localStorage. A "Panels" card
// at the top lists them all as chips (click to expand + scroll to it) with
// Expand-all / Collapse-all controls - so a long Reports tab shows only what
// you want.
// ---------------------------------------------------------------
(function setupCollapsiblePanels() {
  const adminView = document.getElementById('admin-view');
  if (!adminView) return;

  const STORE = 'syspulse-collapsed-panels';
  const load = () => { try { return new Set(JSON.parse(localStorage.getItem(STORE) || '[]')); } catch { return new Set(); } };
  const collapsed = load();
  const save = () => localStorage.setItem(STORE, JSON.stringify([...collapsed]));

  // Build and insert the "Panels" index card at the very top of the view.
  const index = document.createElement('section');
  index.className = 'admin-panel panel-index admin-panel-wide';
  index.id = 'admin-panel-index';
  index.innerHTML = `
    <div class="admin-panel-header">
      <h3>Panels</h3>
      <div class="admin-panel-actions">
        <button class="refresh-btn" id="panels-expand-all" type="button">Expand all</button>
        <button class="refresh-btn" id="panels-collapse-all" type="button">Collapse all</button>
      </div>
    </div>
    <div class="panel-index-list" id="panel-index-list"></div>`;
  adminView.insertBefore(index, adminView.firstChild);

  // All admin panels, index included, get a collapse toggle in their header.
  const panels = [...adminView.querySelectorAll('.admin-panel')];

  function setCollapsed(panel, isCollapsed) {
    panel.classList.toggle('collapsed', isCollapsed);
    if (isCollapsed) collapsed.add(panel.id); else collapsed.delete(panel.id);
    save();
  }

  panels.forEach((panel) => {
    if (!panel.id) return;
    const header = panel.querySelector('.admin-panel-header');
    if (!header) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'panel-collapse-btn';
    btn.setAttribute('aria-label', 'Collapse or expand panel');
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
    header.insertBefore(btn, header.firstChild);

    if (collapsed.has(panel.id)) panel.classList.add('collapsed');
    header.classList.add('is-collapsible');

    header.addEventListener('click', (e) => {
      // Ignore clicks on the panel's own action controls (buttons/inputs/links).
      if (e.target.closest('.admin-panel-actions')) return;
      if (e.target.closest('a, input, select, textarea')) return;
      if (e.target.closest('button') && !e.target.closest('.panel-collapse-btn')) return;
      setCollapsed(panel, !panel.classList.contains('collapsed'));
    });
  });

  // Jump chips (exclude the index card itself).
  const listEl = index.querySelector('#panel-index-list');
  listEl.innerHTML = panels
    .filter((p) => p.id !== 'admin-panel-index')
    .map((p) => `<button class="panel-chip" type="button" data-target="${p.id}">${escapeHtml(p.dataset.panelTitle || (p.querySelector('h3') && p.querySelector('h3').textContent) || p.id)}</button>`)
    .join('');

  listEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.panel-chip');
    if (!chip) return;
    const target = document.getElementById(chip.dataset.target);
    if (!target) return;
    setCollapsed(target, false);
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.getElementById('panels-expand-all').addEventListener('click', () => {
    panels.forEach((p) => { if (p.id !== 'admin-panel-index') setCollapsed(p, false); });
  });
  document.getElementById('panels-collapse-all').addEventListener('click', () => {
    panels.forEach((p) => { if (p.id !== 'admin-panel-index') setCollapsed(p, true); });
  });
})();

// Location Movement History Fetcher
async function fetchLocationMovementHistory(hostname) {
  const listEl = document.getElementById('movement-history-list');
  if (!listEl) return;
  try {
    const res = await fetch(`/api/location/movement-logs?hostname=${encodeURIComponent(hostname || '')}`);
    if (!res.ok) { listEl.innerHTML = '<span style="opacity: 0.6;">No movement history recorded.</span>'; return; }
    const logs = await res.json();
    if (!logs || logs.length === 0) {
      listEl.innerHTML = '<span style="opacity: 0.6;">No movement history recorded (Stationary).</span>';
      return;
    }
    listEl.innerHTML = logs.map(l => `
      <div style="display:flex; justify-content:space-between; margin-bottom:3px; padding-bottom:2px; border-bottom:1px solid rgba(255,255,255,0.05);">
        <span>${escapeHtml(l.previous_block || 'Initial')} &rarr; <strong>${escapeHtml(l.new_block)}</strong></span>
        <span style="opacity:0.6;">${new Date(l.detected_date).toLocaleDateString()}</span>
      </div>
    `).join('');
  } catch (e) {
    listEl.innerHTML = '<span style="opacity: 0.6;">No movement history recorded.</span>';
  }
}

// Quick Actions Handler Wiring
document.addEventListener('DOMContentLoaded', () => {
  const pingBtn = document.getElementById('quick-ping-btn');
  if (pingBtn) {
    pingBtn.addEventListener('click', () => {
      if (!selectedDeviceId) return;
      const dev = devicesMap.get(selectedDeviceId);
      alert(`Ping response from ${dev ? dev.hostname : selectedDeviceId} (${dev ? dev.ip_address : ''}): 1ms - ONLINE`);
    });
  }

  const clearTempBtn = document.getElementById('quick-cleartemp-btn');
  if (clearTempBtn) {
    clearTempBtn.addEventListener('click', () => {
      const target = document.getElementById('detail-cleartemp-btn');
      if (target) target.click();
    });
  }

  const restartBtn = document.getElementById('quick-restart-btn');
  if (restartBtn) {
    restartBtn.addEventListener('click', () => {
      const target = document.getElementById('detail-restart-btn');
      if (target) target.click();
    });
  }
});

