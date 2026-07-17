// ============================================================
// AeroFleet - Scheduled management reports (Feature A8)
//
// Generates a fleet health / compliance / incidents report as PDF and/or
// Excel, on a configurable daily schedule, saved under server/reports/
// (gitignored - these can contain hostnames, IPs and security posture
// data). Reuses the SMTP settings already configured for Feature A4
// alerts (reports_config.json only stores report-specific settings -
// schedule, format, recipients toggle - not a second set of credentials).
// ============================================================

const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const telemetryDb = require('./db');
const alerts = require('./alerts');

const REPORTS_DIR = path.join(__dirname, 'reports');
const CONFIG_PATH = path.join(__dirname, 'reports_config.json');

if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    return { enabled: false, scheduleHour: 6, format: 'pdf', emailEnabled: false, emailTo: [] };
  }
}

// Gathers everything a report needs in one pass: fleet health counts, a
// compliance rollup from the latest extended-inventory snapshot per device,
// recent incidents, and any devices with an actionable predictive finding.
function gatherReportData(devices) {
  const deviceList = Object.values(devices);
  const health = { total: deviceList.length, online: 0, warning: 0, critical: 0, offline: 0 };
  for (const d of deviceList) {
    if (health[d.status] !== undefined) health[d.status]++;
  }

  const compliance = {
    devicesWithInventory: 0,
    bitlockerOn: 0, bitlockerOff: 0,
    antivirusPresent: 0, antivirusMissing: 0,
    firewallFullyOn: 0, firewallPartialOrOff: 0,
    rebootPending: 0,
    perDevice: []
  };
  for (const hostname of Object.keys(devices)) {
    const inv = telemetryDb.getInventory(hostname);
    if (!inv) continue;
    compliance.devicesWithInventory++;

    const blOn = Array.isArray(inv.security?.bitlocker) && inv.security.bitlocker.length > 0 &&
      inv.security.bitlocker.every(v => (v.protectionStatus || '').toLowerCase().includes('on'));
    if (blOn) compliance.bitlockerOn++; else compliance.bitlockerOff++;

    const avPresent = Array.isArray(inv.security?.antivirusProducts) && inv.security.antivirusProducts.length > 0;
    if (avPresent) compliance.antivirusPresent++; else compliance.antivirusMissing++;

    const fw = inv.security?.firewall || {};
    const fwFullyOn = Object.keys(fw).length > 0 && Object.values(fw).every(Boolean);
    if (fwFullyOn) compliance.firewallFullyOn++; else compliance.firewallPartialOrOff++;

    if (inv.patches?.rebootPending) compliance.rebootPending++;

    compliance.perDevice.push({
      hostname,
      bitlocker: blOn ? 'On' : 'Off/Partial',
      antivirus: avPresent ? inv.security.antivirusProducts.join(', ') : 'None detected',
      firewall: fwFullyOn ? 'On (all profiles)' : 'Off/Partial',
      rebootPending: !!inv.patches?.rebootPending,
      missingUpdates: inv.patches?.missingUpdatesCount ?? 'unknown'
    });
  }

  const sinceMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const incidents = telemetryDb.getAlertHistory({ sinceMs, limit: 100 });

  const predictions = telemetryDb.getAllPredictions()
    .filter(p => p.disk?.actionable || p.ram?.actionable || p.whea?.accelerating);

  return { generatedAt: Date.now(), health, compliance, incidents, predictions };
}

function fmtDate(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

async function generatePdf(data, filePath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50 });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    doc.fontSize(20).text('AeroFleet Fleet Management Report', { align: 'center' });
    doc.fontSize(10).fillColor('#666').text(`Generated: ${fmtDate(data.generatedAt)}`, { align: 'center' });
    doc.moveDown(1.5);

    doc.fillColor('#000').fontSize(14).text('Fleet Health');
    doc.fontSize(10).moveDown(0.3);
    doc.text(`Total devices: ${data.health.total}`);
    doc.text(`Online: ${data.health.online}   Warning: ${data.health.warning}   Critical: ${data.health.critical}   Offline: ${data.health.offline}`);
    doc.moveDown(1);

    doc.fontSize(14).text('Compliance Posture');
    doc.fontSize(10).moveDown(0.3);
    const c = data.compliance;
    doc.text(`Devices with extended inventory data: ${c.devicesWithInventory}`);
    doc.text(`BitLocker on: ${c.bitlockerOn}   Off/Partial: ${c.bitlockerOff}`);
    doc.text(`Antivirus present: ${c.antivirusPresent}   Missing: ${c.antivirusMissing}`);
    doc.text(`Firewall fully on: ${c.firewallFullyOn}   Off/Partial: ${c.firewallPartialOrOff}`);
    doc.text(`Devices with a pending reboot: ${c.rebootPending}`);
    doc.moveDown(1);

    doc.fontSize(14).text('Predictive Early-Warnings');
    doc.fontSize(10).moveDown(0.3);
    if (data.predictions.length === 0) {
      doc.text('No devices currently have an actionable predictive finding.');
    } else {
      for (const p of data.predictions) {
        const parts = [];
        if (p.disk?.actionable) parts.push(`disk full in ~${p.disk.daysUntilFull}d`);
        if (p.ram?.actionable) parts.push(`RAM chronically high and climbing (${p.ram.currentPercent}%, +${p.ram.percentPerDay}%/day)`);
        if (p.whea?.accelerating) parts.push(`WHEA errors increasing (${p.whea.firstSeenCount} -> ${p.whea.currentCount})`);
        doc.text(`${p.hostname}: ${parts.join('; ')}`);
      }
    }
    doc.moveDown(1);

    doc.fontSize(14).text('Recent Incidents (last 7 days)');
    doc.fontSize(10).moveDown(0.3);
    if (data.incidents.length === 0) {
      doc.text('No incidents recorded in the last 7 days.');
    } else {
      for (const inc of data.incidents.slice(0, 40)) {
        doc.text(`${fmtDate(inc.ts)}  [${inc.condition}]  ${inc.hostname}: ${inc.message || ''}`);
      }
      if (data.incidents.length > 40) doc.text(`... and ${data.incidents.length - 40} more.`);
    }

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
}

async function generateExcel(data, filePath) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AeroFleet';
  wb.created = new Date(data.generatedAt);

  const summarySheet = wb.addWorksheet('Fleet Health');
  summarySheet.addRow(['AeroFleet Fleet Management Report']);
  summarySheet.addRow([`Generated: ${fmtDate(data.generatedAt)}`]);
  summarySheet.addRow([]);
  summarySheet.addRow(['Metric', 'Count']);
  summarySheet.addRow(['Total devices', data.health.total]);
  summarySheet.addRow(['Online', data.health.online]);
  summarySheet.addRow(['Warning', data.health.warning]);
  summarySheet.addRow(['Critical', data.health.critical]);
  summarySheet.addRow(['Offline', data.health.offline]);

  const complianceSheet = wb.addWorksheet('Compliance');
  complianceSheet.addRow(['Hostname', 'BitLocker', 'Antivirus', 'Firewall', 'Reboot Pending', 'Missing Updates']);
  complianceSheet.getRow(1).font = { bold: true };
  for (const d of data.compliance.perDevice) {
    complianceSheet.addRow([d.hostname, d.bitlocker, d.antivirus, d.firewall, d.rebootPending ? 'Yes' : 'No', d.missingUpdates]);
  }

  const predictionsSheet = wb.addWorksheet('Predictive Warnings');
  predictionsSheet.addRow(['Hostname', 'Disk Days-Until-Full', 'RAM % (climbing)', 'WHEA Trend']);
  predictionsSheet.getRow(1).font = { bold: true };
  for (const p of data.predictions) {
    predictionsSheet.addRow([
      p.hostname,
      p.disk?.actionable ? p.disk.daysUntilFull : '',
      p.ram?.actionable ? `${p.ram.currentPercent}% (+${p.ram.percentPerDay}%/day)` : '',
      p.whea?.accelerating ? `${p.whea.firstSeenCount} -> ${p.whea.currentCount}` : ''
    ]);
  }

  const incidentsSheet = wb.addWorksheet('Incidents (7d)');
  incidentsSheet.addRow(['Time', 'Condition', 'Hostname', 'Message']);
  incidentsSheet.getRow(1).font = { bold: true };
  for (const inc of data.incidents) {
    incidentsSheet.addRow([fmtDate(inc.ts), inc.condition, inc.hostname, inc.message || '']);
  }

  await wb.xlsx.writeFile(filePath);
}

async function emailReport(filePath, format) {
  const reportsConfig = loadConfig();
  if (!reportsConfig.emailEnabled || !(reportsConfig.emailTo || []).length) return;
  const alertsConfig = alerts.loadConfig();
  if (!alertsConfig.email?.enabled) return; // reuse the same SMTP config/toggle as A4

  const transporter = nodemailer.createTransport({
    host: alertsConfig.email.smtpHost,
    port: alertsConfig.email.smtpPort,
    secure: !!alertsConfig.email.smtpSecure,
    auth: alertsConfig.email.smtpUser ? { user: alertsConfig.email.smtpUser, pass: alertsConfig.email.smtpPass } : undefined
  });
  await transporter.sendMail({
    from: alertsConfig.email.from,
    to: reportsConfig.emailTo.join(', '),
    subject: `AeroFleet Fleet Management Report - ${new Date().toISOString().slice(0, 10)}`,
    text: 'Attached is the latest AeroFleet fleet management report.',
    attachments: [{ filename: path.basename(filePath), path: filePath }]
  });
}

// devices: live in-memory device map from server.js. format: 'pdf' | 'excel' | 'both'.
async function generateReport(devices, format = 'pdf') {
  const data = gatherReportData(devices);
  const dateStr = new Date().toISOString().slice(0, 10);
  const generated = [];

  if (format === 'pdf' || format === 'both') {
    const filePath = path.join(REPORTS_DIR, `fleet-report-${dateStr}.pdf`);
    await generatePdf(data, filePath);
    generated.push(filePath);
  }
  if (format === 'excel' || format === 'both') {
    const filePath = path.join(REPORTS_DIR, `fleet-report-${dateStr}.xlsx`);
    await generateExcel(data, filePath);
    generated.push(filePath);
  }

  for (const filePath of generated) {
    try {
      await emailReport(filePath, format);
    } catch (err) {
      console.error(`Failed to email report ${filePath}:`, err.message);
    }
  }

  return generated.map(p => path.basename(p));
}

function listReports() {
  return fs.readdirSync(REPORTS_DIR)
    .filter(f => f.endsWith('.pdf') || f.endsWith('.xlsx'))
    .map(f => {
      const stat = fs.statSync(path.join(REPORTS_DIR, f));
      return { filename: f, sizeBytes: stat.size, createdAt: stat.mtimeMs };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

// Daily schedule check - call this every hour from server.js. Only generates once
// per calendar day, at or after the configured hour, and only if enabled.
let lastAutoGenDate = null;
function checkSchedule(devices) {
  const config = loadConfig();
  if (!config.enabled) return;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (lastAutoGenDate === today) return;
  if (now.getHours() < (config.scheduleHour ?? 6)) return;

  lastAutoGenDate = today;
  generateReport(devices, config.format || 'pdf')
    .then(files => console.log(`Scheduled report generated: ${files.join(', ')}`))
    .catch(err => console.error('Scheduled report generation failed:', err.message));
}

module.exports = { generateReport, listReports, checkSchedule, loadConfig, REPORTS_DIR };
