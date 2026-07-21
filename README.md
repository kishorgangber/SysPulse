# SysPulse

**SysPulse** &mdash; K. Girdharlal &middot; System Operations. Enterprise PC
fleet monitoring: a signed PowerShell agent reports live
telemetry and periodic extended inventory over an encrypted connection to a
Node.js/Express dashboard, with role-based access control, predictive
health scoring, compliance/audit reporting, and remote remediation.

## Quickstart

```
cd server
npm install
npm run setup      # generates secrets/certs/config, creates the first admin account
npm start
```

Then open `https://<this-machine>:3443/` and sign in. Deploy
`client/agent.ps1` to the machines you want to monitor (see the admin guide
for the two values it needs set first).

## Documentation

- **[Administrator Guide](docs/admin-guide.md)** - setup, configuration,
  roles, licensing, agent deployment, troubleshooting.
- **[User Guide](docs/user-guide.md)** - day-to-day dashboard usage for
  every role.
- **[Changelog](CHANGELOG.md)** - release history.

## Project layout

- `server/` - the Node.js/Express backend, WebSocket server, SQLite
  telemetry store, and the dashboard's static frontend (`server/public/`).
- `client/agent.ps1` - the PowerShell agent deployed to managed machines.
- `client/remote_action.ps1` - the approved-script runner remote actions
  invoke on a target machine.

## License

Proprietary - see [Administrator Guide § License activation](docs/admin-guide.md#license-activation--trial-mode)
for how licensing works. Every install starts with a 30-day trial.
