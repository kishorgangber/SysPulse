# SysPulse Administrator Guide

This guide covers deploying, configuring, and maintaining a SysPulse
installation. For day-to-day dashboard usage (any role), see
[user-guide.md](user-guide.md). For what shipped when, see
[CHANGELOG.md](../CHANGELOG.md).

## Contents

- [First-time setup](#first-time-setup)
- [Starting and stopping the server](#starting-and-stopping-the-server)
- [Deploying the agent to managed machines](#deploying-the-agent-to-managed-machines)
- [Roles and access control](#roles-and-access-control)
- [Configuration files](#configuration-files)
- [License activation & trial mode](#license-activation--trial-mode)
- [Demo mode](#demo-mode)
- [Remote screen view/control](#remote-screen-viewcontrol)
- [The admin panels ("Reports & Audit" tab)](#the-admin-panels-reports--audit-tab)
- [Backups](#backups)
- [Troubleshooting](#troubleshooting)

## First-time setup

From the `server/` directory:

```
npm install
npm run setup
```

`setup.js` is idempotent - safe to re-run any time (e.g. after pulling an
update that adds a new config file). On a fresh install it will:

1. Generate `session_secret.txt` (signs browser session cookies).
2. Create every `*_config.json` from its `*_config.example.json` template,
   with safe defaults (most new features ship **disabled** or in **dry-run**
   mode until you deliberately turn them on - see
   [Configuration files](#configuration-files)).
3. Generate a self-signed TLS certificate (`certs/aerofleet_tls.pfx`) and the
   shared agent bearer token (`certs/api_token.txt`).
4. Prompt you to create the first admin account.

The self-signed certificate is enough to get `https://` and the dashboard's
WebSocket connection working immediately. Browsers and tools like `curl`
will warn about it (or need `-k`/"proceed anyway") until you replace it with
a certificate from a CA your machines already trust.

## Starting and stopping the server

```
npm start           # or: node server.js
```

The server listens on two ports:
- **3443 (HTTPS/WSS)** - the real, encrypted listener. Both the dashboard
  and the agent should use this.
- **3000 (plain HTTP)** - kept open only for agents that haven't yet been
  updated to the signed/encrypted client. Treat this as a migration path,
  not a permanent listener - there's no transport encryption on it.

To stop the server, send it `SIGINT`/`SIGTERM` (Ctrl+C, or a normal process
kill) - it saves the in-memory device database and flushes pending
telemetry before exiting. If a process refuses a graceful stop, a forced
kill (`taskkill /F` on Windows) is low-risk: the device database
auto-saves every 30 seconds regardless, and the telemetry database uses
WAL journaling.

## Deploying the agent to managed machines

`client/agent.ps1` is the PowerShell agent that reports telemetry every 5
seconds and extended inventory (hardware/security/software/patches) every 4
hours. Before deploying it to a machine:

1. Set `$ServerUrl` inside the script to `https://<your-server>:3443`.
2. Set `$ApiToken` to the value in `server/certs/api_token.txt`.
3. Deploy as a scheduled task or service so it survives reboots and restarts
   itself if it crashes.

Machines you don't manage directly (personal devices, unmanaged network
clients) show up separately under the **Non-Domain Devices** tab via a
periodic network discovery scan - they're visibility-only, no agent
involved.

For a second office/site or a remote worker's machine that shouldn't share
the main fleet's bearer token, issue it its own token from the
**Multi-Site & Remote Agents** admin panel instead of the shared
`api_token.txt`.

## Roles and access control

Three roles, enforced server-side on every request (not just hidden in the
UI):

| Capability | Viewer | Technician | Admin |
|---|:---:|:---:|:---:|
| View fleet, search, device detail/history, reports | Yes | Yes | Yes |
| Remote actions (restart, clear temp, run approved script, bulk actions) | No | Yes | Yes |
| Deploy/uninstall software, broadcast messages, install patches (from admin-curated catalog / policy) | No | Yes | Yes |
| Remote screen view/control | No | No | Yes |
| Edit a device's site/location/asset tag | No | Yes | Yes |
| Add/edit maintenance log entries | No | Yes | Yes |
| Delete maintenance log entries | No | No | Yes |
| Configuration (alerts, auto-remediation, baseline, business hours, energy, patch windows) | No | No | Yes |
| Software deployment catalog management (what CAN be deployed) | No | No | Yes |
| License activation | No | No | Yes |
| Remote-agent token / REST API key issuance and revocation | No | No | Yes |
| Audit log, scheduled reports, compliance evidence pack, security anomalies | No | No | Yes |

Accounts live in `server/users.json` (bcrypt-hashed passwords, gitignored -
never commit it). There is currently no in-app "add user" form; `setup.js`
creates the first admin account, and additional accounts are added by
hand-editing `users.json` with the same shape:

```json
{
  "jsmith": {
    "username": "jsmith",
    "passwordHash": "<bcrypt hash>",
    "role": "technician",
    "displayName": "J. Smith",
    "mustChangePassword": true
  }
}
```

Set `mustChangePassword: true` to force a password change on next login.

## Configuration files

Every feature that can take an automated action ships **disabled by
default**, and most enable a **dry-run** mode first - the plan's own
engineering rule was that nothing fires against a real machine until an
admin has explicitly reviewed and turned it on. All of these are gitignored
(they can contain SMTP credentials, internal hostnames, or policy specifics)
and are created from their `.example.json` template by `setup.js`:

| File | Controls |
|---|---|
| `alerts_config.json` | Email/webhook alert dispatch (SMTP settings, recipients) |
| `remediation_config.json` | Auto-remediation rules - **dry-run by default per rule** |
| `baseline_config.json` | Required/disallowed software, expected services, OS build |
| `business_hours_config.json` | Work days/hours used by idle-asset tracking |
| `reports_config.json` | Scheduled report cadence, format, email recipients |
| `energy_config.json` | Wattage/electricity-cost assumptions for the energy report (an estimate, not a measurement) |
| `patch_config.json` | Patch deployment enable switch and maintenance windows - **disabled by default** |

Admin-only GET/POST endpoints exist for most of these under the relevant
admin panel - you generally don't need to hand-edit the JSON after initial
setup.

## License activation & trial mode

Every install starts in a 30-day trial - no action needed. A countdown
banner appears in the trial's final week. Trial (or a license) expiring
**hard-locks the dashboard** for everyone except an admin, who still sees an
activation screen - agent telemetry keeps flowing regardless, so a lapsed
renewal can never cause a permanent gap in history.

To activate: paste the license key into the **License & Activation** admin
panel (or the lockout screen, if already expired) and click Activate. A
license key is a signed, tamper-evident payload (licensee name, device
limit, expiry) - hand-editing one invalidates it. Exceeding a license's
device limit is a **warning banner**, not a lockout; it won't cut off
visibility into your fleet.

## Demo mode

For sales demos or trying the dashboard without real agents deployed, start
the server with:

```
AEROFLEET_DEMO_MODE=true npm start
```

This generates a synthetic ~55-device fleet with two weeks of backfilled
history into a **completely separate database** (`telemetry_demo.db`,
`devices_demo.json`) - it can never mix with or corrupt real data, and it
always shows as fully licensed regardless of the real deployment's
trial/license state. An amber "DEMO MODE" banner is always visible so it's
never mistaken for a live deployment. Demo data resets fresh on every
restart - nothing persists.

## Remote screen view/control

The one capability in SysPulse that can be used covertly if built without
care, so unlike every other remote action, it ships with two safeguards
that are never optional:

1. **On-screen consent** - the signed-in user on the target machine sees a
   Yes/No prompt naming the requesting admin before anything is visible.
   Declining, or not responding within 30 seconds, blocks the session.
2. **Admin-only** - unlike every other remote action (which technicians can
   also use), this is restricted to the admin role, both in the UI and
   server-side.

Session recording was deliberately removed at the product owner's request -
screen frames are relayed live to the requesting admin's browser and never
persisted to disk. The **Remote Sessions** admin panel still keeps a
metadata-only audit trail (hostname, requested by, status, consent decision,
timestamps) for every session ever requested, regardless of outcome.

**Deployment**: two additional scripts, `client/remote_session_handler.ps1`
and `client/remote_session_runner.ps1`, must be present next to `agent.ps1`
on a managed machine for this to work at all - `launch_agent.bat` fetches
and Authenticode-verifies them the same way it already does for `agent.ps1`
itself, but **only if they exist on the agent share**; a machine you haven't
placed them on simply won't support remote sessions (declines are logged as
"handler not deployed", not a crash). Sign both scripts with the same
code-signing certificate as `agent.ps1`.

**What it actually is, technically**: not a raw remote-desktop protocol -
screen frames are captured and posted over plain HTTPS roughly 2-3 times a
second, and mouse/keyboard input is relayed back the same way. Expect a few
hundred milliseconds of lag per round trip, not real-time. Known scope
limits, stated plainly rather than silently: primary monitor only (no
multi-monitor), and no modifier-key combinations (Ctrl+C, Alt+Tab, etc.) -
individual keystrokes and mouse actions work, chorded shortcuts don't. Every
session is capped at 20 minutes regardless of activity.

**How a session starts**: from a device's detail drawer (admin only),
**Start Remote Session** requests a session; the dashboard shows "waiting
for consent" until the target machine's user responds (or the request
times out); once approved, the live view and control canvas appear
automatically over the same WebSocket connection the rest of the dashboard
already uses. **End Session** (or a 15-minute inactivity sweep) closes it.

## The admin panels ("Reports & Audit" tab)

Visible to admins only. Each panel exports its current (filtered) view to
Excel via a link in its header.

- **Scheduled Management Reports** - generate/download the fleet health +
  compliance PDF/Excel report on demand or on a schedule.
- **Compliance & Audit Evidence Pack** - fleet-wide BitLocker/antivirus/
  firewall/patch attestation, with per-device detail.
- **Predictive Early-Warnings** - devices trending toward disk-full, chronic
  high RAM, or accelerating WHEA memory errors.
- **Predictive Failure Score** - a composite hardware-risk score per device.
- **Maintenance Log Summary** - repair/service history across the fleet.
- **Auto-Remediation Policy Engine** - configure conditions that trigger an
  automatic fix; every rule defaults to dry-run.
- **Software Licenses & Renewals** - track paid software seats/renewal
  dates, with renewal-due alerts.
- **Multi-Site & Remote Agents** - issue/revoke per-agent tokens for
  machines that shouldn't share the main fleet's shared token.
- **Location Map** - visual site/building/floor/block/desk layout.
- **Idle Assets** - business-hours-aware offline/idle duration, so a
  machine off overnight isn't miscounted as "down" during work hours.
- **Warranty Claims** - warranty status and claim tracking per device.
- **Spare Parts & Reorder Suggestions** - stock levels tied to
  predictive-failure trends.
- **Configuration Baseline & Drift Detection** - flags devices that drift
  from required software/services/OS build.
- **SLA & Reliability Scoring** - rolling 30-day uptime/incident scoring.
- **Audit Log** - every consequential action taken through the dashboard,
  by whom, and whether it succeeded.
- **License & Activation** - current trial/license status and the
  activation form.
- **Software Deployment Catalog** - define installable packages (install/
  uninstall commands); technicians deploy from the fleet grid but can only
  pick a package by name, never author the command.
- **Patch Deployment** - enable/disable Windows Update installation and
  define maintenance windows. Disabled by default; installation never
  triggers an automatic reboot.
- **Capacity Planning Advisor** - refresh/upgrade budgeting (aging or
  capacity-constrained machines), separate from the failure-risk score above.
- **Energy & Cost Report** - an estimate (real on/off hours from telemetry,
  configurable wattage/cost assumptions), not a power measurement.
- **Security Anomalies** - security posture regressions (BitLocker/AV/
  firewall disabled, new local admin) since the last extended-inventory report.
- **REST API & Webhooks** - generate/revoke API keys for the external,
  read-only `/api/v1/` surface.
- **Network Health Map** - subnet and WiFi-channel health, built from
  existing telemetry (no SNMP/topology discovery).
- **Printer & Shared-Device Monitoring** - print-queue health from managed
  PCs' installed printers.
- **Remote Sessions** - metadata audit trail of every remote screen
  view/control session ever requested (approved, declined, timed out, or
  ended). Sessions are not recorded.

## Backups

Everything that matters to recover from a lost server lives in `server/`:
- `telemetry_history.db` (+ `-wal`/`-shm`) - all time-series telemetry.
- `devices_db.json` - latest known state per device.
- `users.json` - accounts.
- `license_state.json` - trial start date / activated license key.
- The `*_config.json` files - your actual configuration (not the
  `.example.json` templates).

Back these up together, consistently (stop the server or use a
filesystem-level snapshot, since the SQLite file uses WAL journaling).

## Troubleshooting

**Server won't start / crashes immediately citing a missing file.** Run
`npm run setup` - it creates everything server.js expects to already exist
(session secret, TLS cert, agent token, config files).

**A device shows offline but the machine is clearly up.** Check the
machine's agent service/scheduled task is actually running, and that
`$ServerUrl`/`$ApiToken` in `agent.ps1` point at this server. The dashboard
marks a device offline after 60 seconds without a telemetry report.

**Dashboard is locked with a license message.** Your trial or license has
expired. An admin needs to activate a (renewed) license key - see
[License activation & trial mode](#license-activation--trial-mode). Agent
data collection is unaffected during the lockout.

**A scheduled report or alert email never arrives.** Check
`alerts_config.json`'s SMTP settings - reports reuse the same SMTP
configuration as alerts, so if alert emails work, report emails should too.
