// ============================================================
// AeroFleet - Remote screen view/control session management (Feature D3)
//
// The one feature in this project capable of covert use. Ships with two of
// the plan's three safeguards: an on-screen consent prompt on the target
// machine (agent-side, see client/agent.ps1 and client/remote_session_runner.ps1)
// and admin-only access (enforced in server.js's route wiring, not here).
// Session recording was deliberately removed at the product owner's request
// (2026-07-19) - frames are relayed live to the admin's browser and never
// persisted to disk. The DB audit row (hostname, requested_by, status,
// consent_given, timestamps) is still kept, since that's a metadata trail,
// not a recording.
//
// Real screen streaming/input injection happens over plain HTTP POST from
// the agent, not a raw WebSocket client - PowerShell doesn't have clean
// native WebSocket client support the way a browser does, so the agent
// posts a frame and polls for pending input in the SAME request/response
// cycle. The admin's browser receives frames pushed over its EXISTING
// dashboard WebSocket connection (no second connection needed) and posts
// input events over plain HTTP.
// ============================================================

const crypto = require('crypto');
const telemetryDb = require('./db');

const SESSION_TIMEOUT_MS = 15 * 60 * 1000; // no frames/activity this long = treat as dead
const CONSENT_TIMEOUT_MS = 35 * 1000; // slightly longer than the agent's own 30s consent dialog timeout

// In-memory only - ephemeral runtime state for an active session (pending
// input queue, the browser WebSocket to relay frames to, last-activity
// timestamp for the stale-session sweep). The DB row is the durable audit
// record and survives a server restart; this does not - a session simply
// can't survive a server restart, which is the right behavior for something
// this sensitive (no ambiguous "is this session still really live?" state).
const activeSessions = new Map(); // sessionId -> { hostname, ws, pendingInputEvents, lastActivityAt }

function createSession(hostname, requestedBy, ws) {
  const id = crypto.randomUUID();
  const record = telemetryDb.createRemoteSession({ id, hostname, requested_by: requestedBy });
  activeSessions.set(id, { hostname, ws, pendingInputEvents: [], lastActivityAt: Date.now() });
  return record;
}

// Used by the agent's regular 5s telemetry report to discover a session
// waiting for it - only one pending/active session per hostname at a time.
function getPendingSessionForHostname(hostname) {
  for (const [id, state] of activeSessions) {
    if (state.hostname === hostname) {
      const record = telemetryDb.getRemoteSession(id);
      if (record && (record.status === 'pending_consent' || record.status === 'active')) {
        return record;
      }
    }
  }
  return null;
}

function hasActiveOrPendingSession(hostname) {
  return getPendingSessionForHostname(hostname) !== null;
}

function notifyBrowser(ws, message) {
  if (ws && ws.readyState === 1 /* WebSocket.OPEN */) {
    try { ws.send(JSON.stringify(message)); } catch { /* browser gone - the stale-session sweep will clean this up */ }
  }
}

function recordConsent(sessionId, consentGiven) {
  const state = activeSessions.get(sessionId);
  if (!state) return null;
  state.lastActivityAt = Date.now();

  if (!consentGiven) {
    const record = telemetryDb.updateRemoteSessionStatus(sessionId, { status: 'declined', consent_given: false, ended_at: Date.now(), end_reason: 'User declined the consent prompt.' });
    notifyBrowser(state.ws, { type: 'remote-session-status', sessionId, status: 'declined' });
    activeSessions.delete(sessionId);
    return record;
  }

  const record = telemetryDb.updateRemoteSessionStatus(sessionId, { status: 'active', consent_given: true, started_at: Date.now() });
  notifyBrowser(state.ws, { type: 'remote-session-status', sessionId, status: 'active' });
  return record;
}

// frameBuffer: raw JPEG bytes. Relayed live to the admin's browser only -
// never persisted to disk. Returns any input events queued since the last
// frame, for the agent to inject and to poll on the SAME round trip.
function recordFrame(sessionId, frameBuffer) {
  const state = activeSessions.get(sessionId);
  if (!state) return { success: false, error: 'Unknown or already-ended session.' };
  state.lastActivityAt = Date.now();
  telemetryDb.incrementRemoteSessionFrameCount(sessionId);

  notifyBrowser(state.ws, { type: 'remote-frame', sessionId, frame: frameBuffer.toString('base64') });

  const pendingInput = state.pendingInputEvents;
  state.pendingInputEvents = [];
  return { success: true, pendingInput };
}

// event: { type: 'mousemove'|'mousedown'|'mouseup'|'keydown'|'keyup', ... } -
// queued for the agent to pick up on its NEXT frame-post round trip (typically
// a few hundred ms out, not truly real-time - see the honest latency note in
// docs/admin-guide.md).
function queueInput(sessionId, event) {
  const state = activeSessions.get(sessionId);
  if (!state) return false;
  state.lastActivityAt = Date.now();
  state.pendingInputEvents.push(event);
  return true;
}

function endSession(sessionId, reason) {
  const state = activeSessions.get(sessionId);
  const record = telemetryDb.updateRemoteSessionStatus(sessionId, { status: 'ended', ended_at: Date.now(), end_reason: reason });
  if (state) {
    notifyBrowser(state.ws, { type: 'remote-session-status', sessionId, status: 'ended', reason });
    activeSessions.delete(sessionId);
  }
  return record;
}

// An abandoned session (agent stopped posting frames, browser disconnected
// without explicitly ending, consent never arrived) must still resolve to a
// final audited state - never linger forever as "active"/"pending_consent".
function sweepStaleSessions() {
  const now = Date.now();
  for (const [id, state] of activeSessions) {
    const record = telemetryDb.getRemoteSession(id);
    if (!record) { activeSessions.delete(id); continue; }
    const timeoutMs = record.status === 'pending_consent' ? CONSENT_TIMEOUT_MS : SESSION_TIMEOUT_MS;
    if (now - state.lastActivityAt > timeoutMs) {
      endSession(id, record.status === 'pending_consent' ? 'Consent request timed out.' : 'Session timed out (no activity).');
    }
  }
}

module.exports = {
  createSession, getPendingSessionForHostname, hasActiveOrPendingSession,
  recordConsent, recordFrame, queueInput, endSession, sweepStaleSessions,
};
