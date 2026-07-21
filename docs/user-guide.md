# SysPulse User Guide

Day-to-day use of the SysPulse dashboard. If you manage the deployment
itself (installing, configuring, licensing), see the
[Administrator Guide](admin-guide.md) instead.

## Contents

- [Signing in](#signing-in)
- [The Managed Fleet view](#the-managed-fleet-view)
- [Finding a device](#finding-a-device)
- [The command palette (Ctrl+K)](#the-command-palette-ctrlk)
- [Saved views](#saved-views)
- [The device detail drawer](#the-device-detail-drawer)
- [Taking action on a device](#taking-action-on-a-device)
- [Non-Domain Devices](#non-domain-devices)
- [Exporting data](#exporting-data)
- [Light/dark theme](#lightdark-theme)
- [What your role can do](#what-your-role-can-do)

## Signing in

Go to your organization's SysPulse URL and sign in with the account your
administrator gave you. If you're asked to change your password on first
login, do that before continuing - it only happens once.

## The Managed Fleet view

This is what you land on. At the top:

- **Fleet Health Trend** - a rolling chart of how many devices were
  healthy/warning/critical/offline over time. Use the 24h/7d/30d buttons to
  zoom out.
- **Header counters** (Total / Healthy / Warning / Critical / Offline) -
  each has its own mini trend line, and **each one is clickable**: click
  "Critical" and the device grid below jumps straight to just the critical
  machines, filtered and scrolled into view.

Below that, the controls bar lets you filter by status (the pills),
diagnostic category (high CPU, low disk, WHEA errors, offline), site, and
sort order (Critical First is the default - the riskiest machines always
rise to the top, so you never have to scroll to find the fire).

Toggle between **Grid** (a tile per device, with a small CPU trend line) and
**Table** (a dense sortable list with more columns) using the two buttons
near the top right.

## Finding a device

Type into the search box - it matches hostname, IP, MAC address, or the
current alert message. You can also use the **Diagnostics Filter** dropdown
for a specific problem category without typing anything.

## The command palette (Ctrl+K)

Press **Ctrl+K** (or click the "Search" button in the header) any time to
open a universal search: type a hostname to jump straight to that device's
detail drawer, type an admin panel's name to jump to it, or type an action
name (like "theme" or "sign out") to run it. Use the arrow keys and Enter
to navigate without touching the mouse; Esc closes it.

## Saved views

If you find yourself re-applying the same filter/sort/search combination
often, set it up once and click **Views → Save Current** to name it. It's
personal to your account - click it from the Views dropdown any time to
jump straight back to that exact combination. The trash icon next to a
saved view deletes it.

## The device detail drawer

Click any device (in the grid or the table) to open its detail panel:
current CPU/RAM/disk gauges, a historical trend chart (1h to 30d), extended
hardware/security/software inventory (if the agent has reported it),
predictive early-warnings, SLA/reliability score, maintenance history, and
a QR code you can scan to jump straight to that device's page from a phone.

## Taking action on a device

If your role allows it (see [What your role can do](#what-your-role-can-do)),
the drawer has a Remote Actions section: restart the machine, clear its
temp files, kill a process, restart a service, run one of a small fixed set
of admin-approved maintenance scripts, install/uninstall a package from the
admin-curated software catalog, broadcast an on-screen message to whoever's
signed in, or install patches (only if an administrator has enabled patch
deployment and, if configured, only during a scheduled maintenance window).
In table view, you can select multiple rows and apply the same actions in
bulk. Every action is recorded in the Audit Log with who ran it and whether
it succeeded.

## Non-Domain Devices

A separate tab for devices the network discovery scan found that aren't
part of the managed fleet (no agent installed) - personal devices, guest
laptops, and similar. This is visibility-only: you can see and search them,
but there's nothing to configure or act on, since there's no agent there to
act through.

## Exporting data

Nearly every table and admin panel has an "Export to Excel" link in its
header - it exports exactly what you're currently looking at (same filters
applied), not the whole unfiltered dataset.

## Light/dark theme

Click the moon/sun icon in the header to switch. Your choice is remembered
for next time.

## What your role can do

| | Viewer | Technician | Admin |
|---|:---:|:---:|:---:|
| View everything (fleet, devices, reports) | Yes | Yes | Yes |
| Remote actions (restart, clear temp, run script, deploy software, install patches) | No | Yes | Yes |
| Remote screen view/control | No | No | Yes |
| Edit a device's location/asset tag | No | Yes | Yes |
| Log maintenance/repair work | No | Yes | Yes |
| Configuration, licensing, user/audit administration | No | No | Yes |

If a button or panel you expect to see isn't there, it's most likely
role-gated - ask your administrator if you believe you need broader access.
