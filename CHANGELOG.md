# Changelog

All notable changes to SysPulse are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/); versioning follows
[Semantic Versioning](https://semver.org/).

## [2.0.0] - 2026-07-19 - SysPulse rebrand + UI redesign

### Changed
- **Rebrand: AeroFleet is now SysPulse** (K. Girdharlal &middot; System Operations). This is a user-facing rename only &mdash; the dashboard UI, page titles, sign-in screen, and docs. Internal infrastructure identifiers are deliberately left unchanged so the deployed fleet keeps running with no re-deployment: the code-signing and TLS certificate subjects, the `C:\AeroFleet` agent install path, the scheduled-task names (`AeroFleet_Agent_Task`, `AeroFleetConsent_*`, `AeroFleetRemoteRunner_*`), the `AeroFleetInput` P/Invoke class, and the `AEROFLEET_DEMO_MODE` environment variable all keep their original names.
- **New "System Operations" visual identity** &mdash; a full UI redesign to a fixed left-sidebar layout with a translucent topbar over a scrolling content column, replacing the earlier top-header layout. Dark is now the default theme (a deep navy "operations at night" palette) with a contrast-checked light variant still available via the toggle. A single diamond-facet teal/cyan accent (`#02A5C4`) replaces the former indigo, used only for the wordmark, active nav and primary actions &mdash; never as a status color. Typography moves to Inter + JetBrains Mono. The fleet status counters are now KPI cards at the top of the overview, and a subtle animated facet-mesh backdrop echoes the KG diamond identity. All existing panels, features, and element wiring are preserved &mdash; this is a re-skin and re-layout, not a functional change.
- The saved theme preference key moved from `aerofleet-theme` to `syspulse-theme`; the old key is read once for a seamless migration so existing users keep their choice.

## [1.11.1] - 2026-07-19 - Remote screen view/control fixes

### Fixed
- Remote sessions were silently failing end-to-end: `remote_session_handler.ps1` and `remote_session_runner.ps1` run as separate processes from `agent.ps1` and never inherited its TLS certificate-pinning override, so every network call they made failed certificate validation against the server's self-signed certificate. Both scripts now set up the same pinned-certificate check independently.
- `agent.ps1`'s Authenticode signature had gone invalid after this session's edits, which meant `launch_agent.bat`'s own deployment gate would have rejected it and kept serving an older agent with no knowledge of remote sessions at all. Re-signed `agent.ps1`, `remote_session_handler.ps1`, and `remote_session_runner.ps1`.
- `Get-CurrentInteractiveUser` now enumerates the owner of the `explorer.exe` process as its primary method, falling back to `Win32_ComputerSystem.UserName` - the latter alone is unreliable under RDP/Fast User Switching.

### Removed
- **Session recording** - per product owner request, frames are no longer persisted to disk. They are still relayed live to the requesting admin's browser during a session. The "Remote Sessions" admin panel keeps a metadata-only audit trail (hostname, requested by, status, consent decision, timestamps); the frame-by-frame recording review UI and its API endpoints are gone. Consent prompt and admin-only access are unchanged.

## [1.11.0] - 2026-07-18 - $10,000 Development Plan, Sprint 7 (remote screen view/control)

### Added
- **Remote screen view/control** - live screen streaming and full mouse/keyboard input injection to a managed machine, built with all three safeguards the plan requires: an on-screen consent prompt shown to the signed-in user before anything is visible, full session recording (every frame persisted and reviewable), and admin-only access (unlike every other remote action, not extended to technicians). New "Remote Sessions" admin panel for audit review. Two new client-side scripts (`remote_session_handler.ps1`, `remote_session_runner.ps1`) get the same Authenticode-verified deployment discipline as `agent.ps1` itself.

## [1.10.0] - 2026-07-18 - $10,000 Development Plan, Sprint 7 (patch deployment, network/printer monitoring)

### Added
- **Patch deployment & maintenance windows** - downloads and installs applicable Windows updates on demand, gated behind an explicit enable switch and (if configured) an admin-defined maintenance window; refuses outside both. Never triggers an automatic reboot - that stays a separate, deliberate action so a signed-in user always gets the existing restart warning first.
- **Network health map** - subnet and WiFi-channel health rollup (offline concentration, weak-signal concentration) built entirely from telemetry every agent already reports.
- **Printer & shared-device monitoring** - print-queue health (status, stuck jobs) from every managed PC's installed printers.

## [1.9.0] - 2026-07-18 - $10,000 Development Plan, Sprint 6

### Added
- **Energy & cost reporting** - an explicit ESTIMATE (real on/off hours from telemetry reporting history, times admin-configurable wattage/electricity-cost assumptions) - not a measurement, since no agent here meters actual power draw.
- **Security anomaly alerts** - fires the moment a device's security posture regresses between two extended-inventory reports (BitLocker disabled, antivirus removed, firewall disabled, new local admin account) - distinct from the point-in-time Compliance & Audit Evidence Pack.
- **REST API + webhooks** - a versioned, read-only `/api/v1/` surface for external tools, authenticated by its own revocable API key (separate from browser sessions and the agent telemetry token). Outbound webhooks reuse the existing alert-dispatch channel.

## [1.8.0] - 2026-07-18 - $10,000 Development Plan, Sprint 5

### Added
- **Software deployment** - install/uninstall from an admin-curated package catalog; a technician can only pick a package by name, never author the install/uninstall command.
- **End-user broadcast messages** - show an on-screen message to whoever's signed into a device, single or bulk.
- **Capacity planning / upgrade advisor** - flags healthy-but-aging or capacity-constrained machines for planned refresh/upgrade budgeting, distinct from the failure-risk score (which flags hardware actually breaking down).

## [1.7.0] - 2026-07-18 - $10,000 Development Plan, Sprint 4 (product packaging)

### Added
- **Demo mode** - a synthetic 55-device fleet with 14 days of backfilled history for sales demos, isolated from real data (separate database) and gated by an environment variable rather than a runtime toggle. Shows an unmissable banner.
- **Trial mode & license activation** - every install starts a 30-day trial. A signed, tamper-evident license key (HMAC-SHA256) can be activated to remove the trial limit and set a device-count ceiling. Expiry hard-locks the dashboard for everyone except an admin activating a new key; agent telemetry keeps flowing regardless, so a lapsed renewal can never cause permanent data loss.
- **Setup wizard** (`server/setup.js`, `npm run setup`) - generates the session secret, a self-signed TLS certificate, the agent API token, every config file (from its `.example.json` template), and the first admin account. Every step is idempotent - safe to re-run, never overwrites existing setup.

## [1.6.0] - 2026-07-18 - $10,000 Development Plan, Sprint 3

### Added
- **Saved views** - name and save a filter/sort/search combination, personal to each user, one click to restore it.
- **Loading skeletons** - shimmer placeholder cards while the fleet grid waits on its first data; tactile press feedback on buttons/pills.
- **First-run guided tour** - a 7-step spotlight walkthrough of search, the command palette, saved views, and drill-down, shown once automatically and replayable from the header.
- **Designed empty states** - every "no data yet" panel across the app now gets a consistent icon treatment instead of plain muted text.
- **Branded report theming** - the scheduled PDF/Excel management and compliance reports now carry the dashboard's own navy/indigo identity (banner, page footer, styled headers) instead of plain unstyled text.

## [1.5.0] - 2026-07-18 - $10,000 Development Plan, Sprint 2

### Added
- **Command palette (Ctrl+K)** - jump to any machine, admin panel, or quick action from one search box, fully keyboard-navigable.
- **Charts & sparklines** - a fleet-wide health trend chart, mini sparklines on every header counter, and a per-device CPU trend on every fleet-grid card.
- **Click-to-drill-down** - clicking a header counter (Total/Healthy/Warning/Critical/Offline) jumps straight to that filtered device list.

## [1.4.0] - 2026-07-18 - $10,000 Development Plan, Sprint 1

### Added
- **Idle-asset tracking** - business-hours-aware offline/idle duration report, so a machine off overnight or over a weekend isn't miscounted as "down" during a workday.
- **Excel export** - every admin panel and report table can export its current (filtered) view to a real, styled `.xlsx` file.
- **Universal fleet search** - the query engine behind the Sprint 2 command palette; structured field filters (site/building/block/desk) plus shorthand for RAM size and disk type.

## [1.3.0] - 2026-07-17 - $5,000 Upgrade Plan, Part C

### Changed
- **Full UI redesign** ("Executive Bright") - a bright, high-contrast, WCAG-contrast-checked palette with a full-color dark mode, replacing an earlier dark theme that was rejected internally for poor readability.
- Hover "heartbeat" animation on fleet cards, paced to device status (critical beats fast, healthy beats at a calm resting rate, offline doesn't beat).

## [1.2.0] - 2026-07-17 - $5,000 Upgrade Plan, Part B (hardware-team features)

### Added
- Predictive hardware failure scoring per device.
- Repair & maintenance log (what was fixed, when, by whom, cost).
- Location mapping (site/building/floor/block/desk) with a visual map view.
- Warranty-claim tracking.
- Bulk remote actions from the fleet table (multi-select).
- Spare-parts stock tracking with reorder suggestions tied to failure-risk trends.
- QR / asset-tag lookup (scan a tag, land on that device's page).

## [1.1.0] - 2026-07-17 - $5,000 Upgrade Plan, Part A (product features)

### Added
- Auto-remediation policy engine - reacts to detected conditions with the same remote-action pipeline manual actions use; disabled and dry-run by default.
- Compliance & Audit Evidence reporting - fleet-wide BitLocker/antivirus/firewall/patch posture with per-device detail.
- License & renewal cost management, with renewal-due alerts.
- Multi-site / remote-worker agent support with per-device site tracking.
- Configuration baseline & drift detection.
- SLA / uptime & reliability scoring.
- Scheduled management reports (PDF/Excel, emailed on a schedule).
- Predictive early-warning (disk-fill projection, RAM headroom trend, WHEA error trend).
- Remote actions (clear temp, kill process, run an approved maintenance script) with a full audit log.

### Deferred
- Ticketing-system integration - explicitly deferred at the product owner's request; not built.

## [1.0.0] - baseline

The secured telemetry foundation this project was built on top of: a signed
PowerShell agent verified before self-updates, an encrypted TLS/WSS transport
(with a legacy plain-HTTP path kept open during migration), dashboard
login with role-based access control (admin/technician/viewer), and
time-series telemetry storage with retention and hourly rollup.
