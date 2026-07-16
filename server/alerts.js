// ============================================================
// AeroFleet - Alert dispatch (Feature A4: "alerts that leave the screen")
//
// Fires on STATUS TRANSITIONS (into critical / into offline), not on every
// report, so a device stuck in critical doesn't spam a message every 5
// seconds. A per-device+condition cooldown adds a second layer of spam
// protection for flapping devices (e.g. oscillating warning/critical).
// Both channels are entirely config-driven (alerts_config.json, gitignored)
// and default to disabled - nothing is sent until real SMTP/webhook details
// are filled in.
// ============================================================

const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const CONFIG_PATH = path.join(__dirname, 'alerts_config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error('Failed to load alerts_config.json, alerting disabled:', err.message);
    return { email: { enabled: false }, webhook: { enabled: false }, cooldownMinutes: 10 };
  }
}

const lastAlerted = new Map(); // `${hostname}:${condition}` -> timestamp, for cooldown

function withinCooldown(hostname, condition, cooldownMinutes) {
  const key = `${hostname}:${condition}`;
  const last = lastAlerted.get(key);
  const now = Date.now();
  if (last && now - last < cooldownMinutes * 60 * 1000) return true;
  lastAlerted.set(key, now);
  return false;
}

function buildMessage(device, condition) {
  const subject = `AeroFleet Alert: ${device.hostname} is ${condition.toUpperCase()}`;
  const lines = [
    `Device: ${device.hostname}`,
    `IP: ${device.ip_address || 'N/A'}`,
    `Status: ${device.status}`,
    `Detail: ${device.alert_msg || '(no detail)'}`,
    `Time: ${new Date().toISOString()}`
  ];
  return { subject, text: lines.join('\n') };
}

async function sendEmail(config, device, condition) {
  if (!config.email || !config.email.enabled) return;
  const { subject, text } = buildMessage(device, condition);
  const transporter = nodemailer.createTransport({
    host: config.email.smtpHost,
    port: config.email.smtpPort,
    secure: !!config.email.smtpSecure,
    auth: config.email.smtpUser ? { user: config.email.smtpUser, pass: config.email.smtpPass } : undefined
  });
  await transporter.sendMail({
    from: config.email.from,
    to: (config.email.to || []).join(', '),
    subject,
    text
  });
}

function postJson(urlString, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlString);
    const lib = u.protocol === 'https:' ? https : http;
    const data = JSON.stringify(payload);
    const req = lib.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 8000
    }, (res) => {
      // Drain response so the socket can be reused/closed cleanly
      res.on('data', () => {});
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Webhook request timed out')));
    req.write(data);
    req.end();
  });
}

async function sendWebhook(config, device, condition) {
  if (!config.webhook || !config.webhook.enabled || !config.webhook.url) return;
  const { subject, text } = buildMessage(device, condition);

  let payload;
  if (config.webhook.type === 'slack') {
    payload = { text: `*${subject}*\n${text}` };
  } else if (config.webhook.type === 'teams') {
    payload = {
      '@type': 'MessageCard',
      '@context': 'http://schema.org/extensions',
      summary: subject,
      themeColor: condition === 'offline' ? '6B7280' : 'EF4444',
      title: subject,
      text: text.replace(/\n/g, '\n\n')
    };
  } else {
    payload = { subject, text, device: device.hostname, condition, status: device.status };
  }

  const statusCode = await postJson(config.webhook.url, payload);
  if (statusCode >= 300) throw new Error(`Webhook returned HTTP ${statusCode}`);
}

// Call whenever a device's status TRANSITIONS into 'critical' or 'offline'.
// Safe to call liberally - internally no-ops if disabled or within cooldown.
async function notifyStatusChange(device, condition) {
  const config = loadConfig();
  if (withinCooldown(device.hostname, condition, config.cooldownMinutes ?? 10)) return;

  const results = await Promise.allSettled([
    sendEmail(config, device, condition),
    sendWebhook(config, device, condition)
  ]);
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      const reason = r.reason;
      const detail = (reason && (reason.message || reason.code)) || String(reason);
      console.error(`Alert dispatch failed (${i === 0 ? 'email' : 'webhook'}) for ${device.hostname}:`, detail);
    }
  });
}

// For the "send test alert" admin action - always dispatches, ignoring cooldown,
// so testing a config repeatedly doesn't silently no-op. Reports per-channel
// success/failure rather than throwing on the first failure, so a misconfigured
// email doesn't hide whether the webhook worked (or vice versa).
async function sendTestAlert(device, condition) {
  const config = loadConfig();
  const [emailResult, webhookResult] = await Promise.allSettled([
    sendEmail(config, device, condition),
    sendWebhook(config, device, condition)
  ]);
  return {
    email: config.email?.enabled
      ? (emailResult.status === 'fulfilled' ? { sent: true } : { sent: false, error: emailResult.reason.message })
      : { sent: false, error: 'disabled' },
    webhook: config.webhook?.enabled
      ? (webhookResult.status === 'fulfilled' ? { sent: true } : { sent: false, error: webhookResult.reason.message })
      : { sent: false, error: 'disabled' }
  };
}

module.exports = { notifyStatusChange, sendTestAlert, loadConfig };
