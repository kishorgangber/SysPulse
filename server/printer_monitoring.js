// ============================================================
// AeroFleet - Printer & shared-device monitoring (Feature D10, $10,000 plan)
//
// Honest about scope: this reads print queue health from the agent's
// extended inventory (Get-Printer/Get-PrintJob, both built into Windows) -
// printers installed/queued on a MANAGED PC. It is NOT SNMP polling of
// standalone network print appliances with no PC in front of them, which
// would need a new discovery/protocol subsystem this project doesn't have.
// A shared office printer reachable from several PCs will show up once per
// PC that has it installed, not as one deduplicated network device.
// ============================================================

const telemetryDb = require('./db');

function computeDevicePrinterHealth(hostname, inv) {
  const printers = Array.isArray(inv?.printers) ? inv.printers : [];
  return printers.map(p => ({
    hostname,
    name: p.name,
    printerStatus: p.printerStatus,
    shared: !!p.shared,
    jobCount: p.jobCount || 0,
    stuckJobCount: p.stuckJobCount || 0,
    hasProblem: p.printerStatus !== 'Normal' || (p.stuckJobCount || 0) > 0,
  }));
}

// devices: live in-memory device map from server.js.
function computePrinterFleetReport(devices) {
  const allPrinters = [];
  for (const hostname of Object.keys(devices)) {
    const inv = telemetryDb.getInventory(hostname);
    allPrinters.push(...computeDevicePrinterHealth(hostname, inv));
  }

  const problems = allPrinters.filter(p => p.hasProblem).sort((a, b) => b.stuckJobCount - a.stuckJobCount);

  return {
    totalPrintersSeen: allPrinters.length,
    devicesWithPrinters: new Set(allPrinters.map(p => p.hostname)).size,
    problemCount: problems.length,
    printers: allPrinters.sort((a, b) => b.stuckJobCount - a.stuckJobCount || (b.hasProblem - a.hasProblem)),
    problems,
  };
}

module.exports = { computeDevicePrinterHealth, computePrinterFleetReport };
