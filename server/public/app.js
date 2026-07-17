/* -------------------------------------------------------------
 * AEROFLEET - Frontend Controller & Real-Time Connection
 * ------------------------------------------------------------- */

let devicesMap = new Map();
let currentView = 'grid'; // 'grid' | 'table'
let statusFilter = 'all'; // 'all' | 'online' | 'warning' | 'critical' | 'offline'
let problemFilter = 'all'; // 'all' | 'cpu' | 'ram' | 'storage' | 'whea' | 'offline'
let searchQuery = '';
let sortBy = 'hostname';
let selectedDeviceId = null;
let ws = null;
let currentUser = null;
let trendRangeHours = 1;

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
const gridBtn = document.getElementById('toggle-grid-btn');
const tableBtn = document.getElementById('toggle-table-btn');
const gridPanel = document.getElementById('grid-view-panel');
const tablePanel = document.getElementById('table-view-panel');
const nodesGrid = document.getElementById('nodes-grid');
const tableBody = document.getElementById('devices-table-body');
const detailDrawer = document.getElementById('detail-drawer');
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

// Filtering and Sorting Process
function getFilteredAndSortedDevices() {
  let list = Array.from(devicesMap.values());

  // Apply Status Filter
  if (statusFilter !== 'all') {
    list = list.filter(d => d.status === statusFilter);
  }

  // Apply Problem Category Filter
  if (problemFilter !== 'all') {
    if (problemFilter === 'cpu') {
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

  // Apply Sorting
  list.sort((a, b) => {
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

// Render Fleet Grid View (Nodes)
function renderGrid(devices) {
  nodesGrid.innerHTML = '';
  
  if (devices.length === 0) {
    nodesGrid.innerHTML = `<div class="placeholder-msg" style="grid-column: 1 / -1;"><p>No devices matching current criteria.</p></div>`;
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
    tableBody.innerHTML = `<tr><td colspan="9" style="text-align: center; color: var(--text-muted); padding: 40px;">No devices matching search criteria.</td></tr>`;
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
      <td><span class="status-badge ${statusClass}">${statusLabel}</span></td>
      <td class="text-bold">${dev.hostname}</td>
      <td>${dev.ip_address || 'N/A'}</td>
      <td>${dev.os_name || 'N/A'}</td>
      <td>${cpuVal}</td>
      <td>${ramVal}</td>
      <td>${primaryDisk}</td>
      <td>${wifiText}</td>
      <td>${formatTimeAgo(dev.last_seen)}</td>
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
    updateDrawerDetails(dev);
    fetchAndRenderTrend(id);
    fetchAndRenderInventory(id);
    fetchAndRenderPredictions(id);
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

  function buildPath(key) {
    return points
      .filter(p => p[key] !== null && p[key] !== undefined)
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xFor(p.ts).toFixed(1)} ${yFor(p[key]).toFixed(1)}`)
      .join(' ');
  }

  const ns = 'http://www.w3.org/2000/svg';
  // Baseline grid lines (25/50/75%)
  [25, 50, 75].forEach(pct => {
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', PAD); line.setAttribute('x2', W - PAD);
    line.setAttribute('y1', yFor(pct)); line.setAttribute('y2', yFor(pct));
    line.setAttribute('stroke', 'rgba(255,255,255,0.06)');
    line.setAttribute('stroke-width', '1');
    svg.appendChild(line);
  });

  const cpuPath = document.createElementNS(ns, 'path');
  cpuPath.setAttribute('d', buildPath('cpu_usage'));
  cpuPath.setAttribute('fill', 'none');
  cpuPath.setAttribute('stroke', 'var(--primary)');
  cpuPath.setAttribute('stroke-width', '2');
  svg.appendChild(cpuPath);

  const ramPath = document.createElementNS(ns, 'path');
  ramPath.setAttribute('d', buildPath('ram_percent'));
  ramPath.setAttribute('fill', 'none');
  ramPath.setAttribute('stroke', 'var(--status-warning)');
  ramPath.setAttribute('stroke-width', '2');
  svg.appendChild(ramPath);
}

document.getElementById('trend-range-pills').querySelectorAll('.pill').forEach(pill => {
  pill.addEventListener('click', () => {
    document.getElementById('trend-range-pills').querySelectorAll('.pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    trendRangeHours = parseInt(pill.dataset.hours, 10);
    if (selectedDeviceId) fetchAndRenderTrend(selectedDeviceId);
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
    wheaEl.style.color = 'var(--status-critical)';
  } else {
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

  // Network & Connectivity
  document.getElementById('detail-wifi-ssid').textContent = 
    dev.wifi_status === 'Connected' ? dev.wifi_ssid : 'None (Ethernet/Offline)';
  


  document.getElementById('detail-wifi-channel').textContent = 
    dev.wifi_status === 'Connected' && dev.wifi_channel !== null ? dev.wifi_channel : 'N/A';
  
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
  if (tab === 'admin') {
    fetchReportsList();
    fetchPredictionsSummary();
    fetchAuditLog();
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

// Filter Pill switching
document.querySelectorAll('.filter-pills .pill').forEach(pill => {
  pill.addEventListener('click', (e) => {
    document.querySelectorAll('.filter-pills .pill').forEach(p => p.classList.remove('active'));
    pill.classList.add('active');
    statusFilter = pill.dataset.filter;
    render();
  });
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

closeDrawerBtn.addEventListener('click', () => {
  selectedDeviceId = null;
  drawerMain.classList.add('hidden');
  drawerPlaceholder.classList.remove('hidden');
  document.querySelectorAll('.node-card').forEach(card => card.classList.remove('selected'));
  document.querySelectorAll('.devices-table tbody tr').forEach(row => row.classList.remove('selected'));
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
    }

    // Reports & Audit tab is admin-only.
    if (currentUser.role === 'admin') {
      mainTabAdminBtn.classList.remove('hidden');
    }

    if (sessionStorage.getItem('mustChangePassword') === '1') {
      promptPasswordChange();
    }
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

document.getElementById('audit-refresh-btn').addEventListener('click', () => fetchAuditLog());
document.getElementById('audit-hostname-filter').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') fetchAuditLog();
});

async function fetchAuditLog() {
  const tbody = document.getElementById('audit-table-body');
  const hostname = document.getElementById('audit-hostname-filter').value.trim();
  try {
    const url = hostname ? `/api/audit-log?hostname=${encodeURIComponent(hostname)}` : '/api/audit-log';
    const res = await fetch(url);
    const list = await res.json();
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">No actions logged yet.</td></tr>`;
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
      </tr>
    `).join('');
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="inventory-empty">Failed to load audit log.</td></tr>`;
  }
}

document.getElementById('logout-btn').addEventListener('click', async () => {
  try { await fetch('/api/logout', { method: 'POST' }); } catch (err) {}
  window.location.href = '/login.html';
});

// Run Initializer
loadCurrentUser();
connectWebSocket();

// Event Delegation for Nodes Grid clicks
nodesGrid.addEventListener('click', (e) => {
  const card = e.target.closest('.node-card');
  if (card && card.dataset.id) {
    selectDevice(card.dataset.id);
  }
});

// Event Delegation for Devices Table Body clicks
tableBody.addEventListener('click', (e) => {
  const row = e.target.closest('tr');
  if (row && row.dataset.id) {
    selectDevice(row.dataset.id);
  }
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

