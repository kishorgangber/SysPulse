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

// B7 ($10,000 plan): branded report theming. Same navy/indigo identity as the
// live dashboard and the export.js framework's own header styling (BRAND_HEADER_FILL
// there is this same navy) - one visual identity across every file the product
// generates, not three different looks depending which code path produced it.
const BRAND_NAVY = '#0F172A';
const BRAND_INDIGO = '#4F46E5';
const BRAND_NAVY_ARGB = 'FF0F172A';
const BRAND_INDIGO_ARGB = 'FF4F46E5';
const BRAND_WHITE_ARGB = 'FFFFFFFF';

// Draws the navy title banner + AEROFLEET wordmark at the current cursor
// position (page top) and returns the y-position where body content should
// start. A shared helper so both PDF reports look identical, not near-twins.
function drawPdfBanner(doc, title, subtitle) {
  const bannerHeight = 70;
  doc.rect(0, 0, doc.page.width, bannerHeight).fill(BRAND_NAVY);
  doc.fillColor('#FFFFFF').fontSize(18).font('Helvetica-Bold').text('AEROFLEET', 50, 18);
  doc.fontSize(9).font('Helvetica').fillColor('#94A3B8').text('ENTERPRISE DIAGNOSTIC CONSOLE', 50, 40);
  doc.fontSize(13).font('Helvetica-Bold').fillColor('#FFFFFF').text(title, 50, 18, { align: 'right', width: doc.page.width - 100 });
  doc.fontSize(9).font('Helvetica').fillColor('#C7D2FE').text(subtitle, 50, 40, { align: 'right', width: doc.page.width - 100 });
  doc.y = bannerHeight + 20;
  doc.fillColor('#000000').font('Helvetica');
}

// Muted page-number + brand footer on every page. Requires the document to
// be created with { bufferPages: true } and this called right before doc.end() -
// drawing footers mid-stream (e.g. via pdfkit's 'pageAdded' event) would move
// the text cursor and corrupt whatever body content comes after it on that page.
function finalizePdfFooters(doc) {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.fontSize(8).fillColor('#94A3B8').font('Helvetica')
      .text(`AeroFleet Enterprise Diagnostic Console  -  Page ${i + 1} of ${range.count}`, 50, doc.page.height - 40, { align: 'center', width: doc.page.width - 100 });
  }
}

// Excel counterpart of drawPdfBanner - a merged, navy-filled title row at the
// top of a worksheet, matching export.js's own header row treatment.
function addBrandedTitleRow(sheet, title, colCount) {
  sheet.mergeCells(1, 1, 1, Math.max(colCount, 1));
  const cell = sheet.getCell(1, 1);
  cell.value = `AEROFLEET  -  ${title}`;
  cell.font = { bold: true, size: 13, color: { argb: BRAND_WHITE_ARGB } };
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND_NAVY_ARGB } };
  sheet.getRow(1).height = 22;
}

// Bold indigo section/column header row, reused for every "Metric | Count"
// style header across both narrative reports.
function styleHeaderRow(sheet, rowIdx) {
  const row = sheet.getRow(rowIdx);
  row.eachCell({ includeEmpty: false }, (cell) => {
    cell.font = { bold: true, color: { argb: BRAND_WHITE_ARGB } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND_INDIGO_ARGB } };
  });
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    return { enabled: false, scheduleHour: 6, format: 'pdf', emailEnabled: false, emailTo: [], localAdminWarningThreshold: 3 };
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
    const doc = new PDFDocument({ margin: 50, bufferPages: true });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    drawPdfBanner(doc, 'Fleet Management Report', `Generated: ${fmtDate(data.generatedAt)}`);

    doc.fillColor(BRAND_INDIGO).fontSize(14).text('Fleet Health');
    doc.fillColor('#000').fontSize(10).moveDown(0.3);
    doc.text(`Total devices: ${data.health.total}`);
    doc.text(`Online: ${data.health.online}   Warning: ${data.health.warning}   Critical: ${data.health.critical}   Offline: ${data.health.offline}`);
    doc.moveDown(1);

    doc.fillColor(BRAND_INDIGO).fontSize(14).text('Compliance Posture');
    doc.fillColor('#000').fontSize(10).moveDown(0.3);
    const c = data.compliance;
    doc.text(`Devices with extended inventory data: ${c.devicesWithInventory}`);
    doc.text(`BitLocker on: ${c.bitlockerOn}   Off/Partial: ${c.bitlockerOff}`);
    doc.text(`Antivirus present: ${c.antivirusPresent}   Missing: ${c.antivirusMissing}`);
    doc.text(`Firewall fully on: ${c.firewallFullyOn}   Off/Partial: ${c.firewallPartialOrOff}`);
    doc.text(`Devices with a pending reboot: ${c.rebootPending}`);
    doc.moveDown(1);

    doc.fillColor(BRAND_INDIGO).fontSize(14).text('Predictive Early-Warnings');
    doc.fillColor('#000').fontSize(10).moveDown(0.3);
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

    doc.fillColor(BRAND_INDIGO).fontSize(14).text('Recent Incidents (last 7 days)');
    doc.fillColor('#000').fontSize(10).moveDown(0.3);
    if (data.incidents.length === 0) {
      doc.text('No incidents recorded in the last 7 days.');
    } else {
      for (const inc of data.incidents.slice(0, 40)) {
        doc.text(`${fmtDate(inc.ts)}  [${inc.condition}]  ${inc.hostname}: ${inc.message || ''}`);
      }
      if (data.incidents.length > 40) doc.text(`... and ${data.incidents.length - 40} more.`);
    }

    finalizePdfFooters(doc);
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
  addBrandedTitleRow(summarySheet, 'Fleet Management Report', 2);
  summarySheet.addRow([`Generated: ${fmtDate(data.generatedAt)}`]);
  summarySheet.addRow([]);
  summarySheet.addRow(['Metric', 'Count']);
  styleHeaderRow(summarySheet, 4);
  summarySheet.addRow(['Total devices', data.health.total]);
  summarySheet.addRow(['Online', data.health.online]);
  summarySheet.addRow(['Warning', data.health.warning]);
  summarySheet.addRow(['Critical', data.health.critical]);
  summarySheet.addRow(['Offline', data.health.offline]);
  summarySheet.getColumn(1).width = 24;

  const complianceSheet = wb.addWorksheet('Compliance');
  addBrandedTitleRow(complianceSheet, 'Compliance', 6);
  complianceSheet.addRow(['Hostname', 'BitLocker', 'Antivirus', 'Firewall', 'Reboot Pending', 'Missing Updates']);
  styleHeaderRow(complianceSheet, 2);
  for (const d of data.compliance.perDevice) {
    complianceSheet.addRow([d.hostname, d.bitlocker, d.antivirus, d.firewall, d.rebootPending ? 'Yes' : 'No', d.missingUpdates]);
  }

  const predictionsSheet = wb.addWorksheet('Predictive Warnings');
  addBrandedTitleRow(predictionsSheet, 'Predictive Warnings', 4);
  predictionsSheet.addRow(['Hostname', 'Disk Days-Until-Full', 'RAM % (climbing)', 'WHEA Trend']);
  styleHeaderRow(predictionsSheet, 2);
  for (const p of data.predictions) {
    predictionsSheet.addRow([
      p.hostname,
      p.disk?.actionable ? p.disk.daysUntilFull : '',
      p.ram?.actionable ? `${p.ram.currentPercent}% (+${p.ram.percentPerDay}%/day)` : '',
      p.whea?.accelerating ? `${p.whea.firstSeenCount} -> ${p.whea.currentCount}` : ''
    ]);
  }

  const incidentsSheet = wb.addWorksheet('Incidents (7d)');
  addBrandedTitleRow(incidentsSheet, 'Incidents (7d)', 4);
  incidentsSheet.addRow(['Time', 'Condition', 'Hostname', 'Message']);
  styleHeaderRow(incidentsSheet, 2);
  for (const inc of data.incidents) {
    incidentsSheet.addRow([fmtDate(inc.ts), inc.condition, inc.hostname, inc.message || '']);
  }

  await wb.xlsx.writeFile(filePath);
}

async function emailReport(filePath, subject, bodyText) {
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
    subject,
    text: bodyText,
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
      await emailReport(filePath, `AeroFleet Fleet Management Report - ${new Date().toISOString().slice(0, 10)}`, 'Attached is the latest AeroFleet fleet management report.');
    } catch (err) {
      console.error(`Failed to email report ${filePath}:`, err.message);
    }
  }

  return generated.map(p => path.basename(p));
}

// ============================================================
// Part A3: Compliance & audit reporting pack
//
// Distinct from the general fleet-management report above - this is meant to be
// handed to an auditor or cyber-insurer as evidence, so it is deliberately more
// rigorous about two things a routine ops report doesn't need to be:
//   1. Devices with NO extended-inventory data yet are listed as "No data", not
//      silently dropped from the denominator - "100% compliant" must mean 100%
//      of the whole fleet, not 100% of whichever machines happened to report in.
//   2. Patch status is tri-state (pass / fail / unknown), because the agent's own
//      missing-updates scan can genuinely fail (see agent.ps1's patches.searchMethod)
//      - an unknown scan is not the same claim as "patched" or "not patched", and
//      collapsing it into either would misstate the evidence.
// Every other control (BitLocker/AV/firewall) reuses the same detection the
// existing Compliance sheet (gatherReportData above) already uses - only the
// framing/rigor is new, not new plumbing, matching the upgrade plan's own note
// that this feature is mostly packaging on top of what A5-A7 already collect.
// ============================================================

function evaluateDeviceCompliance(hostname, inv, localAdminWarningThreshold) {
  const encrypted = Array.isArray(inv.security?.bitlocker) && inv.security.bitlocker.length > 0 &&
    inv.security.bitlocker.every(v => (v.protectionStatus || '').toLowerCase().includes('on'));
  const antivirus = Array.isArray(inv.security?.antivirusProducts) && inv.security.antivirusProducts.length > 0;
  const fw = inv.security?.firewall || {};
  const firewall = Object.keys(fw).length > 0 && Object.values(fw).every(Boolean);

  const missingUpdates = inv.patches?.missingUpdatesCount;
  const patched = missingUpdates === null || missingUpdates === undefined ? 'unknown' : (missingUpdates === 0 ? 'pass' : 'fail');
  const rebootPending = !!inv.patches?.rebootPending;

  const localAdminCount = Array.isArray(inv.security?.localAdmins) ? inv.security.localAdmins.length : null;
  const localAdminReview = localAdminCount !== null && localAdminCount > localAdminWarningThreshold;

  const knownControls = [encrypted, antivirus, firewall, patched !== 'unknown' ? patched === 'pass' : null].filter(v => v !== null);
  const passedControls = [encrypted, antivirus, firewall, ...(patched !== 'unknown' ? [patched === 'pass'] : [])].filter(Boolean).length;

  let status;
  if (encrypted && antivirus && firewall && patched === 'pass') status = 'Compliant';
  else if (!encrypted || !antivirus || !firewall || patched === 'fail') status = 'Non-Compliant';
  else status = 'Unknown/Partial'; // every known control passes, but patch status couldn't be determined

  return {
    hostname, hasData: true, status,
    encrypted, antivirus, firewall, patched, rebootPending,
    missingUpdates: missingUpdates ?? 'unknown',
    localAdminCount, localAdminReview,
    controlsPassed: passedControls, controlsKnown: knownControls.length
  };
}

function gatherComplianceData(devices) {
  const config = loadConfig();
  const localAdminWarningThreshold = config.localAdminWarningThreshold ?? 3;
  const allHostnames = Object.keys(devices);

  const perDevice = allHostnames.map(hostname => {
    const inv = telemetryDb.getInventory(hostname);
    if (!inv) return { hostname, hasData: false, status: 'No Data' };
    return evaluateDeviceCompliance(hostname, inv, localAdminWarningThreshold);
  });

  const withData = perDevice.filter(d => d.hasData);
  const patchKnown = withData.filter(d => d.patched !== 'unknown');

  const summary = {
    totalFleetDevices: allHostnames.length,
    devicesWithData: withData.length,
    noDataCount: perDevice.length - withData.length,
    encryptedCount: withData.filter(d => d.encrypted).length,
    antivirusCount: withData.filter(d => d.antivirus).length,
    firewallCount: withData.filter(d => d.firewall).length,
    patchedCount: patchKnown.filter(d => d.patched === 'pass').length,
    patchUnknownCount: withData.length - patchKnown.length,
    patchKnownCount: patchKnown.length,
    fullyCompliantCount: withData.filter(d => d.status === 'Compliant').length,
    nonCompliantCount: withData.filter(d => d.status === 'Non-Compliant').length,
    localAdminReviewCount: withData.filter(d => d.localAdminReview).length
  };

  return { generatedAt: Date.now(), summary, perDevice, localAdminWarningThreshold };
}

function pct(numerator, denominator) {
  if (!denominator) return 'n/a';
  return `${Math.round((numerator / denominator) * 1000) / 10}%`;
}

async function generateCompliancePdf(data, filePath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, bufferPages: true });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    drawPdfBanner(doc, 'Compliance & Audit Evidence Report', `As of: ${fmtDate(data.generatedAt)}`);

    const s = data.summary;
    doc.fillColor(BRAND_INDIGO).fontSize(14).text('Fleet-Wide Attestation');
    doc.fillColor('#000').fontSize(10).moveDown(0.3);
    doc.text(`Total fleet devices: ${s.totalFleetDevices}  (${s.devicesWithData} reporting compliance data, ${s.noDataCount} with no data yet)`);
    doc.moveDown(0.5);
    doc.text(`Disk encryption (BitLocker) enabled: ${s.encryptedCount} of ${s.devicesWithData} reporting devices (${pct(s.encryptedCount, s.devicesWithData)})`);
    doc.text(`Antivirus present: ${s.antivirusCount} of ${s.devicesWithData} (${pct(s.antivirusCount, s.devicesWithData)})`);
    doc.text(`Firewall fully on (all profiles): ${s.firewallCount} of ${s.devicesWithData} (${pct(s.firewallCount, s.devicesWithData)})`);
    doc.text(`Fully patched (no missing updates): ${s.patchedCount} of ${s.patchKnownCount} with a known scan (${pct(s.patchedCount, s.patchKnownCount)})${s.patchUnknownCount ? ` - ${s.patchUnknownCount} device(s) had no reliable scan result` : ''}`);
    doc.moveDown(0.5);
    doc.fontSize(11).fillColor('#000').text(`Overall: ${s.fullyCompliantCount} of ${s.devicesWithData} reporting devices (${pct(s.fullyCompliantCount, s.devicesWithData)}) pass every control above.`, { underline: false });
    if (s.noDataCount > 0) {
      doc.fillColor('#b45309').text(`Note: ${s.noDataCount} device(s) in the fleet have not yet reported compliance data and are excluded from the percentages above - see "No Data" rows in the device table.`);
    }
    if (s.localAdminReviewCount > 0) {
      doc.fillColor('#b45309').text(`${s.localAdminReviewCount} device(s) have more than ${data.localAdminWarningThreshold} local administrator accounts and are flagged for review below.`);
    }
    doc.fillColor('#000').moveDown(1);

    doc.fillColor(BRAND_INDIGO).fontSize(14).text('Per-Device Detail');
    doc.fillColor('#000').fontSize(9).moveDown(0.3);
    for (const d of data.perDevice) {
      if (!d.hasData) {
        doc.fillColor('#6b7280').text(`${d.hostname}: No Data (has not reported extended inventory)`);
        continue;
      }
      const color = d.status === 'Compliant' ? '#16A34A' : d.status === 'Non-Compliant' ? '#DC2626' : '#D97706';
      doc.fillColor(color).text(`${d.hostname}: ${d.status}`, { continued: false });
      doc.fillColor('#374151').text(
        `   Encryption: ${d.encrypted ? 'On' : 'Off'} | Antivirus: ${d.antivirus ? 'Present' : 'Missing'} | Firewall: ${d.firewall ? 'On' : 'Off/Partial'} | ` +
        `Patch: ${d.patched === 'pass' ? 'Up to date' : d.patched === 'fail' ? `${d.missingUpdates} missing` : 'Unknown'}${d.rebootPending ? ' (reboot pending)' : ''}` +
        (d.localAdminReview ? ` | Local admins: ${d.localAdminCount} (review)` : '')
      );
    }

    finalizePdfFooters(doc);
    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
}

async function generateComplianceExcel(data, filePath) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AeroFleet';
  wb.created = new Date(data.generatedAt);

  const s = data.summary;
  const summarySheet = wb.addWorksheet('Attestation Summary');
  addBrandedTitleRow(summarySheet, 'Compliance & Audit Evidence Report', 4);
  summarySheet.addRow([`As of: ${fmtDate(data.generatedAt)}`]);
  summarySheet.addRow([]);
  summarySheet.addRow(['Metric', 'Count', 'Of', 'Percent']);
  styleHeaderRow(summarySheet, 4);
  summarySheet.addRow(['Total fleet devices', s.totalFleetDevices, '', '']);
  summarySheet.addRow(['Devices reporting compliance data', s.devicesWithData, s.totalFleetDevices, pct(s.devicesWithData, s.totalFleetDevices)]);
  summarySheet.addRow(['Disk encryption enabled', s.encryptedCount, s.devicesWithData, pct(s.encryptedCount, s.devicesWithData)]);
  summarySheet.addRow(['Antivirus present', s.antivirusCount, s.devicesWithData, pct(s.antivirusCount, s.devicesWithData)]);
  summarySheet.addRow(['Firewall fully on', s.firewallCount, s.devicesWithData, pct(s.firewallCount, s.devicesWithData)]);
  summarySheet.addRow(['Fully patched (of known scans)', s.patchedCount, s.patchKnownCount, pct(s.patchedCount, s.patchKnownCount)]);
  summarySheet.addRow(['Fully compliant (all controls)', s.fullyCompliantCount, s.devicesWithData, pct(s.fullyCompliantCount, s.devicesWithData)]);
  summarySheet.addRow(['Local admin accounts flagged for review', s.localAdminReviewCount, s.devicesWithData, pct(s.localAdminReviewCount, s.devicesWithData)]);

  const deviceSheet = wb.addWorksheet('Per-Device Evidence');
  addBrandedTitleRow(deviceSheet, 'Per-Device Evidence', 9);
  deviceSheet.addRow(['Hostname', 'Status', 'Encryption', 'Antivirus', 'Firewall', 'Patch Status', 'Missing Updates', 'Reboot Pending', 'Local Admin Count']);
  styleHeaderRow(deviceSheet, 2);
  for (const d of data.perDevice) {
    if (!d.hasData) {
      deviceSheet.addRow([d.hostname, 'No Data', '', '', '', '', '', '', '']);
      continue;
    }
    deviceSheet.addRow([
      d.hostname, d.status,
      d.encrypted ? 'On' : 'Off',
      d.antivirus ? 'Present' : 'Missing',
      d.firewall ? 'On' : 'Off/Partial',
      d.patched === 'pass' ? 'Up to date' : d.patched === 'fail' ? 'Missing updates' : 'Unknown',
      d.missingUpdates,
      d.rebootPending ? 'Yes' : 'No',
      d.localAdminCount ?? 'Unknown'
    ]);
  }

  await wb.xlsx.writeFile(filePath);
}

// devices: live in-memory device map from server.js. format: 'pdf' | 'excel' | 'both'.
async function generateComplianceReport(devices, format = 'pdf') {
  const data = gatherComplianceData(devices);
  const dateStr = new Date().toISOString().slice(0, 10);
  const generated = [];

  if (format === 'pdf' || format === 'both') {
    const filePath = path.join(REPORTS_DIR, `compliance-report-${dateStr}.pdf`);
    await generateCompliancePdf(data, filePath);
    generated.push(filePath);
  }
  if (format === 'excel' || format === 'both') {
    const filePath = path.join(REPORTS_DIR, `compliance-report-${dateStr}.xlsx`);
    await generateComplianceExcel(data, filePath);
    generated.push(filePath);
  }

  for (const filePath of generated) {
    try {
      await emailReport(filePath, `AeroFleet Compliance & Audit Evidence Report - ${dateStr}`, 'Attached is the latest AeroFleet compliance & audit evidence report.');
    } catch (err) {
      console.error(`Failed to email compliance report ${filePath}:`, err.message);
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

module.exports = { generateReport, generateComplianceReport, gatherComplianceData, listReports, checkSchedule, loadConfig, REPORTS_DIR };
