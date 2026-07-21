// ============================================================
// AeroFleet - Setup wizard (Feature C1, $10,000 development plan)
//
// Walks a fresh clone through everything server.js currently assumes
// already exists and otherwise crashes on at require-time: session_secret.txt,
// the HTTPS cert bundle under certs/, api_token.txt, users.json (there is no
// "create the first admin" API - today that file is hand-edited), and every
// *_config.json that only ships as a .example.json template.
//
// Every step is idempotent - it checks whether its artifact already exists
// and skips it untouched. Safe to re-run any time (e.g. after `git pull`
// adds a new *_config.example.json), never overwrites existing setup.
//
// Run with: node setup.js
// ============================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const bcrypt = require('bcryptjs');

const ROOT = __dirname;
const CERTS_DIR = path.join(ROOT, 'certs');

function log(msg) { console.log(msg); }
function heading(msg) { console.log(`\n=== ${msg} ===`); }

function ensureSessionSecret() {
  const p = path.join(ROOT, 'session_secret.txt');
  if (fs.existsSync(p)) { log('  session_secret.txt already exists - skipped.'); return; }
  fs.writeFileSync(p, crypto.randomBytes(32).toString('base64url'), 'utf8');
  log('  Generated session_secret.txt.');
}

function ensureConfigFiles() {
  const exampleFiles = fs.readdirSync(ROOT).filter(f => f.endsWith('.example.json'));
  for (const example of exampleFiles) {
    const real = example.replace('.example.json', '.json');
    const realPath = path.join(ROOT, real);
    if (fs.existsSync(realPath)) { log(`  ${real} already exists - skipped.`); continue; }
    fs.copyFileSync(path.join(ROOT, example), realPath);
    log(`  Created ${real} from its template (safe defaults - disabled/dry-run where applicable).`);
  }
}

// Self-signed cert good enough to get the HTTPS/WSS listener running - real
// deployments should replace aerofleet_tls.pfx with a CA-issued cert, but a
// fresh clone shouldn't be blocked on acquiring one just to start the server.
function ensureCertsAndToken() {
  fs.mkdirSync(CERTS_DIR, { recursive: true });

  const pfxPath = path.join(CERTS_DIR, 'aerofleet_tls.pfx');
  const pfxPwdPath = path.join(CERTS_DIR, 'tls_pfx_password.txt');
  if (fs.existsSync(pfxPath) && fs.existsSync(pfxPwdPath)) {
    log('  TLS certificate already exists - skipped.');
  } else {
    log('  Generating a self-signed TLS certificate (replace with a CA-issued cert for production)...');
    const pfxPassword = crypto.randomBytes(24).toString('base64url');
    const psScript = `
      $cert = New-SelfSignedCertificate -DnsName "aerofleet.local","localhost" -CertStoreLocation "Cert:\\CurrentUser\\My" -NotAfter (Get-Date).AddYears(5) -KeyExportPolicy Exportable -KeySpec KeyExchange
      $securePwd = ConvertTo-SecureString -String "${pfxPassword}" -Force -AsPlainText
      Export-PfxCertificate -Cert $cert -FilePath "${pfxPath.replace(/\\/g, '\\\\')}" -Password $securePwd | Out-Null
      Remove-Item -Path "Cert:\\CurrentUser\\My\\$($cert.Thumbprint)" -Force
    `;
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { stdio: 'pipe' });
      fs.writeFileSync(pfxPwdPath, pfxPassword, 'utf8');
      log('  Self-signed TLS certificate created.');
    } catch (err) {
      log('  FAILED to generate a TLS certificate automatically: ' + err.message);
      log('  You will need to manually place aerofleet_tls.pfx + tls_pfx_password.txt in server/certs/ before starting the server.');
    }
  }

  const tokenPath = path.join(CERTS_DIR, 'api_token.txt');
  if (fs.existsSync(tokenPath)) {
    log('  api_token.txt already exists - skipped.');
  } else {
    fs.writeFileSync(tokenPath, crypto.randomBytes(32).toString('base64url'), 'utf8');
    log('  Generated api_token.txt - this is the shared bearer token agent.ps1 authenticates with.');
    log('  Copy this value into client/agent.ps1\'s $ApiToken before deploying agents.');
  }
}

// Single hand-rolled prompt for BOTH the username and the password (no
// readline) - readline.createInterface and a raw-mode stdin listener don't
// mix cleanly on the same stream (readline takes ownership of stdin's flow,
// so a later raw 'data' listener can miss input); one consistent raw-mode
// reader for the whole wizard sidesteps that entirely.
const KEYCODE_CTRL_C = String.fromCharCode(3);
const KEYCODE_BACKSPACE = String.fromCharCode(8);
const KEYCODE_DELETE = String.fromCharCode(127);

// A piped/non-TTY stdin can deliver several lines in a single 'data' chunk
// (e.g. a whole "username\npassword\n" at once). Consuming only up to the
// first newline and discarding the rest of that chunk would silently lose
// the second line - this buffer holds any unconsumed remainder across
// separate promptLine() calls instead.
let pendingInput = '';

function promptLine(question, { mask = false } = {}) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const isTTY = !!stdin.isTTY;
    const wasRaw = stdin.isRaw;
    let value = '';

    const tryResolve = () => {
      const newlineIdx = pendingInput.search(/[\r\n]/);
      if (newlineIdx === -1) return false;
      value += pendingInput.slice(0, newlineIdx);
      // Skip a \r\n pair as one line ending, not two.
      const skipLen = (pendingInput[newlineIdx] === '\r' && pendingInput[newlineIdx + 1] === '\n') ? 2 : 1;
      pendingInput = pendingInput.slice(newlineIdx + skipLen);
      return true;
    };

    const finish = () => {
      if (isTTY) stdin.setRawMode(wasRaw || false);
      stdin.removeListener('data', onData);
      stdin.pause();
      process.stdout.write('\n');
      resolve(value);
    };

    const consumeChar = (char) => {
      if (char === KEYCODE_CTRL_C) {
        process.stdout.write('\n');
        process.exit(1);
      } else if (char === KEYCODE_BACKSPACE || char === KEYCODE_DELETE) {
        if (value.length > 0) {
          value = value.slice(0, -1);
          if (isTTY) process.stdout.write('\b \b');
        }
      } else {
        value += char;
        if (isTTY) process.stdout.write(mask ? '*' : char);
      }
    };

    const onData = (chunk) => {
      pendingInput += chunk;
      if (tryResolve()) { finish(); return; }
      // No newline yet in a TTY session (interactive typing, one char at a
      // time) - fall back to consuming whatever arrived char-by-char so
      // backspace/Ctrl+C still work before Enter is pressed.
      let raw = pendingInput;
      pendingInput = '';
      for (const char of raw) consumeChar(char);
    };

    // Drain anything already buffered from a PREVIOUS prompt's over-read
    // before waiting on new input.
    if (pendingInput && tryResolve()) { finish(); return; }

    if (isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
  });
}

async function ensureFirstAdminUser() {
  const usersPath = path.join(ROOT, 'users.json');
  let users = {};
  if (fs.existsSync(usersPath)) {
    try { users = JSON.parse(fs.readFileSync(usersPath, 'utf8')); } catch { users = {}; }
  }
  if (Object.keys(users).length > 0) {
    log(`  users.json already has ${Object.keys(users).length} account(s) - skipped.`);
    return;
  }

  log('  No accounts exist yet - let\'s create the first admin account.');
  let username = '';
  while (!username.trim()) {
    username = await promptLine('  Admin username: ');
  }
  let password = '';
  while (password.length < 8) {
    password = await promptLine('  Admin password (min 8 characters): ', { mask: true });
    if (password.length < 8) log('  Too short - try again.');
  }

  const key = username.trim().toLowerCase();
  users[key] = {
    username: username.trim(),
    passwordHash: bcrypt.hashSync(password, 10),
    role: 'admin',
    displayName: username.trim(),
    mustChangePassword: false,
  };
  fs.writeFileSync(usersPath, JSON.stringify(users, null, 2), 'utf8');
  log(`  Created admin account "${username.trim()}".`);
}

async function main() {
  log('AeroFleet Setup Wizard');
  log('Every step below is safe to re-run - existing files are never overwritten.\n');

  heading('Session secret');
  ensureSessionSecret();

  heading('Configuration files');
  ensureConfigFiles();

  heading('TLS certificate & agent token');
  ensureCertsAndToken();

  heading('Admin account');
  await ensureFirstAdminUser();

  heading('Setup complete');
  log('  Start the server with:  npm start   (or: node server.js)');
  log('  Dashboard will be reachable at:  https://<this-machine>:3443/');
  log('  (Self-signed cert - browsers and curl will warn/require -k until you install a real cert.)');
  log('  Deploy client/agent.ps1 to managed machines, pointing $ServerUrl at this server and $ApiToken at server/certs/api_token.txt\'s value.');
}

main().catch(err => {
  console.error('Setup failed:', err);
  process.exit(1);
});
