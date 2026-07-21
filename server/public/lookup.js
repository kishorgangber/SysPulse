// Part B7: standalone script for the mobile lookup page - deliberately not sharing
// app.js's scope/state, since this page has none of the fleet-wide dashboard state
// (no websocket, no grid/table, no filters) - just one device, fetched on demand.

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function timeAgo(ts) {
  if (!ts) return 'never';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

const RISK_BADGE_CLASS = { Low: 'healthy', Moderate: 'warning', High: 'critical', Critical: 'critical' };

function renderBundle(bundle) {
  const el = document.getElementById('lookup-content');
  const d = bundle.device || {};
  const m = bundle.manualFields || {};
  const fs = bundle.failureScore || {};
  const sla = bundle.sla || {};

  const statusClass = d.status === 'online' ? 'healthy' : (d.status || 'offline');
  const location = [m.site, m.building, m.floor && `Floor ${m.floor}`, m.block && `Block ${m.block}`, m.desk && `Desk ${m.desk}`]
    .filter(Boolean).join(' / ') || 'Not assigned';

  const html = `
    <div class="lookup-card">
      <div class="lookup-hostname">${escapeHtml(bundle.hostname)}</div>
      <span class="status-badge ${statusClass}">${escapeHtml(d.status || 'unknown')}</span>
      ${m.asset_tag ? `<span class="status-badge">Tag: ${escapeHtml(m.asset_tag)}</span>` : ''}
    </div>

    <div class="lookup-card">
      <h3>Live Status</h3>
      <div class="lookup-row"><span class="label">IP Address</span><span class="value">${escapeHtml(d.ip_address || 'N/A')}</span></div>
      <div class="lookup-row"><span class="label">OS</span><span class="value">${escapeHtml(d.os_name || 'N/A')}</span></div>
      <div class="lookup-row"><span class="label">CPU / RAM</span><span class="value">${d.cpu_usage?.toFixed?.(0) ?? '-'}% / ${d.ram_percent?.toFixed?.(0) ?? '-'}%</span></div>
      <div class="lookup-row"><span class="label">Last Seen</span><span class="value">${timeAgo(d.last_seen)}</span></div>
      ${d.whea_ram_errors ? `<div class="lookup-row"><span class="label">WHEA Errors</span><span class="value" style="color:var(--status-critical)">${d.whea_ram_errors}</span></div>` : ''}
    </div>

    <div class="lookup-card">
      <h3>Location</h3>
      <div class="lookup-row"><span class="label">Where</span><span class="value">${escapeHtml(location)}</span></div>
    </div>

    <div class="lookup-card">
      <h3>Hardware &amp; Warranty</h3>
      <div class="lookup-row"><span class="label">Manufacturer / Model</span><span class="value">${escapeHtml(bundle.inventory?.hardware?.manufacturer || '-')} ${escapeHtml(bundle.inventory?.hardware?.model || '')}</span></div>
      <div class="lookup-row"><span class="label">Serial</span><span class="value">${escapeHtml(bundle.inventory?.hardware?.serial || '-')}</span></div>
      <div class="lookup-row"><span class="label">Purchased</span><span class="value">${escapeHtml(m.purchase_date || '-')}</span></div>
      <div class="lookup-row"><span class="label">Warranty Expires</span><span class="value">${escapeHtml(m.warranty_expiry || '-')}</span></div>
    </div>

    <div class="lookup-card">
      <h3>Reliability &amp; Predictive Risk</h3>
      <div class="lookup-row"><span class="label">Uptime (30d)</span><span class="value">${sla.uptimePercent ?? '-'}%</span></div>
      <div class="lookup-row"><span class="label">Incidents (30d)</span><span class="value">${sla.incidentCount ?? '-'}</span></div>
      <div class="lookup-row"><span class="label">Failure Risk</span><span class="value">${fs.riskScore !== null && fs.riskScore !== undefined ? `${fs.riskScore}/100` : 'No data'} ${fs.riskBand ? `<span class="status-badge ${RISK_BADGE_CLASS[fs.riskBand] || 'healthy'}">${escapeHtml(fs.riskBand)}</span>` : ''}</span></div>
      ${(fs.factors || []).map(f => `<div class="lookup-factor">${escapeHtml(f.detail)}</div>`).join('')}
    </div>

    <div class="lookup-card">
      <h3>Recent Maintenance</h3>
      ${bundle.maintenanceLog && bundle.maintenanceLog.length
        ? bundle.maintenanceLog.map(e => `<div class="lookup-row"><span class="label">${escapeHtml(e.date)}</span><span class="value">${escapeHtml(e.description)}</span></div>`).join('')
        : '<p class="lookup-empty">No maintenance history logged yet.</p>'}
    </div>
  `;
  el.innerHTML = html;
}

async function fetchAndRenderLookup(identifier) {
  const el = document.getElementById('lookup-content');
  el.innerHTML = '<p class="lookup-empty">Loading...</p>';
  try {
    const res = await fetch(`/api/lookup/${encodeURIComponent(identifier)}`);
    if (res.status === 401) { window.location.href = '/login.html'; return; }
    if (!res.ok) {
      el.innerHTML = `<p class="lookup-empty">No device found for "${escapeHtml(identifier)}".</p>`;
      return;
    }
    const bundle = await res.json();
    renderBundle(bundle);
  } catch (err) {
    el.innerHTML = `<p class="lookup-empty">Failed to load device: ${escapeHtml(err.message)}</p>`;
  }
}

document.getElementById('lookup-go-btn').addEventListener('click', () => {
  const val = document.getElementById('lookup-input').value.trim();
  if (val) fetchAndRenderLookup(val);
});
document.getElementById('lookup-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('lookup-go-btn').click();
});

const initialId = new URLSearchParams(window.location.search).get('id');
if (initialId) {
  document.getElementById('lookup-input').value = initialId;
  fetchAndRenderLookup(initialId);
}

// Part C 4.2: same theme toggle as the main dashboard - light is the default.
const themeToggleBtn = document.getElementById('theme-toggle-btn');
function applyThemeButtonIcon() {
  themeToggleBtn.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '🌙' : '☀️';
}
applyThemeButtonIcon();
themeToggleBtn.addEventListener('click', () => {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (isDark) {
    document.documentElement.removeAttribute('data-theme');
    localStorage.setItem('aerofleet-theme', 'light');
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
    localStorage.setItem('aerofleet-theme', 'dark');
  }
  applyThemeButtonIcon();
});
