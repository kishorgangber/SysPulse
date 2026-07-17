// ============================================================
// AeroFleet - Predictive early-warning (Feature A9)
//
// Runs periodically (not on every report - trends need days of history,
// not seconds), reading from the hourly rollup tables db.js already
// maintains for Feature A3. Three signals:
//   - Disk-fill projection: linear regression on the primary disk's
//     percent-used over the last N days -> "full in ~X days".
//   - RAM headroom trend: same regression against RAM percent, so a
//     slow creeping-up baseline shows before it becomes a live alert.
//   - WHEA error trend: the existing instant "critical" alert on any
//     nonzero WHEA count is left untouched (any hardware error is
//     already worth flagging right away) - this adds the missing
//     CONTEXT of whether it's a single old event or an accelerating
//     pattern, using the WHEA history column added in db.js.
// A device with any actionable finding gets a predictive alert dispatched
// through the existing alerts.js channel (email/webhook), reusing its
// per-condition cooldown so this can't spam the same warning daily.
// ============================================================

const telemetryDb = require('./db');
const alerts = require('./alerts');

const LOOKBACK_DAYS = 14;
const MIN_POINTS_FOR_TREND = 6; // need a handful of hourly points before trusting a slope
const DISK_WARNING_DAYS = 10; // matches the build plan's "fills in ~10 days" example

// Least-squares linear regression with x expressed in days-since-origin, so the
// resulting slope is directly "percent change per day".
function regressionSlope(points, originMs, valueField) {
  const n = points.length;
  if (n < MIN_POINTS_FOR_TREND) return null;
  const xs = points.map(p => (p.ts - originMs) / (24 * 60 * 60 * 1000));
  const ys = points.map(p => p[valueField]);
  const sumX = xs.reduce((a, b) => a + b, 0);
  const sumY = ys.reduce((a, b) => a + b, 0);
  const sumXY = xs.reduce((s, x, i) => s + x * ys[i], 0);
  const sumXX = xs.reduce((s, x) => s + x * x, 0);
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return null;
  const slope = (n * sumXY - sumX * sumY) / denom;
  return { slope, latest: ys[ys.length - 1] };
}

// Disk usage is legitimately monotonic (files accumulate; nothing routinely frees
// them), so a "days until full" linear projection is the standard, sound technique
// here - the same one tools like Nagios/Zabbix trend plugins use.
function predictFillDate(hostname, seriesFn, valueField, warningDays) {
  const sinceMs = Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const points = seriesFn(hostname, sinceMs);
  const reg = regressionSlope(points, sinceMs, valueField);
  if (!reg || reg.slope <= 0.01) return null; // flat or trending down - no risk
  const daysUntilFull = (100 - reg.latest) / reg.slope;
  if (daysUntilFull < 0 || daysUntilFull > 365) return null; // already full, or too far out to be useful
  return {
    currentPercent: Math.round(reg.latest * 10) / 10,
    percentPerDay: Math.round(reg.slope * 100) / 100,
    daysUntilFull: Math.round(daysUntilFull * 10) / 10,
    actionable: daysUntilFull <= warningDays
  };
}

// RAM is NOT monotonic like disk - usage rises and falls all day with whatever's
// running and gets reclaimed by the OS/reboots, so a "days until 100%" projection
// off a slope is meaningless noise (a first version of this did exactly that and
// flagged ~40% of the whole fleet as "out of RAM within days", which it plainly
// was not). Only flag a device that is BOTH already chronically high AND still
// climbing - a real headroom problem, not RAM doing what RAM normally does.
const RAM_HIGH_THRESHOLD = 80; // percent
const RAM_TREND_THRESHOLD = 0.5; // percentage points/day, sustained over LOOKBACK_DAYS
function predictRamRisk(hostname) {
  const sinceMs = Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const points = telemetryDb.getHourlyRamSeries(hostname, sinceMs);
  const reg = regressionSlope(points, sinceMs, 'ram_percent');
  if (!reg) return null;
  const trendingUp = reg.slope >= RAM_TREND_THRESHOLD;
  const chronicallyHigh = reg.latest >= RAM_HIGH_THRESHOLD;
  return {
    currentPercent: Math.round(reg.latest * 10) / 10,
    percentPerDay: Math.round(reg.slope * 100) / 100,
    actionable: trendingUp && chronicallyHigh
  };
}

function predictWheaTrend(hostname) {
  const sinceMs = Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const points = telemetryDb.getHourlyWheaSeries(hostname, sinceMs);
  if (points.length === 0) return null;
  const latest = points[points.length - 1].whea_errors;
  return {
    currentCount: latest,
    firstSeenCount: points[0].whea_errors,
    accelerating: points.length >= 2 && latest > points[0].whea_errors
  };
}

function computePredictionsForDevice(hostname) {
  const disk = predictFillDate(hostname, telemetryDb.getHourlyDiskSeries, 'disk_percent', DISK_WARNING_DAYS);
  const ram = predictRamRisk(hostname);
  const whea = predictWheaTrend(hostname);
  return { disk, ram, whea, computedAt: Date.now() };
}

// devices: the live in-memory device map from server.js (hostname -> device object),
// used only to know which hostnames exist and to build a message/IP for alert dispatch.
async function runPredictions(devices) {
  let actionableCount = 0;
  for (const hostname of Object.keys(devices)) {
    let prediction;
    try {
      prediction = computePredictionsForDevice(hostname);
    } catch (err) {
      console.error(`Prediction computation failed for ${hostname}:`, err.message);
      continue;
    }
    telemetryDb.savePredictions(hostname, prediction);

    const reasons = [];
    if (prediction.disk?.actionable) reasons.push(`Primary disk projected full in ~${prediction.disk.daysUntilFull} days (${prediction.disk.currentPercent}% used, +${prediction.disk.percentPerDay}%/day).`);
    if (prediction.ram?.actionable) reasons.push(`RAM usage chronically high and still climbing: ${prediction.ram.currentPercent}% avg, +${prediction.ram.percentPerDay}%/day over the last ${LOOKBACK_DAYS} days.`);
    if (prediction.whea?.accelerating) reasons.push(`WHEA memory errors increasing: ${prediction.whea.firstSeenCount} -> ${prediction.whea.currentCount} over the last ${LOOKBACK_DAYS} days.`);

    if (reasons.length > 0) {
      actionableCount++;
      const device = devices[hostname];
      const syntheticDevice = {
        hostname,
        ip_address: device?.ip_address || 'N/A',
        status: 'predictive-warning',
        alert_msg: reasons.join(' | ')
      };
      telemetryDb.logAlertHistory(hostname, 'predictive', syntheticDevice.alert_msg);
      alerts.notifyStatusChange(syntheticDevice, 'predictive').catch(() => {});
    }
  }
  return { devicesChecked: Object.keys(devices).length, actionableCount };
}

module.exports = { runPredictions, computePredictionsForDevice };
