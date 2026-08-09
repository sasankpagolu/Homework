// Reconciles the phone's IndexedDB with the Mac. Nothing in the UI ever awaits
// this -- it runs in the background and the app is fully usable if it never
// succeeds. Push and pull ride in one request so a toggle costs one round trip.

import { db } from './db.js';

const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60000;
const DEBOUNCE_MS = 800;

let inFlight = null;
let debounceTimer = null;
let retryTimer = null;
let failures = 0;

const listeners = new Set();
let status = 'idle'; // idle | syncing | synced | offline

function setStatus(next) {
  if (status === next) return;
  status = next;
  emit({ type: 'status', status });
}

function emit(event) {
  for (const fn of listeners) {
    try { fn(event); } catch (err) { console.error('[sync] listener failed', err); }
  }
}

async function runOnce() {
  const since = await db.meta('cursor', 0);
  const { claims, notes } = await db.pending();

  setStatus('syncing');
  const res = await fetch('/api/changes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // The server strips fields it doesn't know; sending the record as-is is
    // fine and keeps this honest about what's actually pending.
    body: JSON.stringify({ since, claims, notes }),
  });
  if (!res.ok) throw new Error(`sync failed: HTTP ${res.status}`);
  const data = await res.json();

  await db.applyRemote(data);
  await db.markClean(claims, notes);
  await db.setMeta('cursor', data.now);

  const changed = (data.claims || []).length + (data.notes || []).length
    + (data.categories || []).length + (data.people || []).length;
  return { changed, pushed: claims.length + notes.length };
}

/** Sync now. Safe to call from anywhere; concurrent calls share one request. */
export function sync() {
  if (inFlight) return inFlight;

  inFlight = runOnce()
    .then((result) => {
      failures = 0;
      setStatus('synced');
      if (result.changed > 0) emit({ type: 'changed', ...result });
      return result;
    })
    .catch((err) => {
      failures += 1;
      setStatus('offline');
      // Expected whenever the Mac is asleep or out of the house, so this is a
      // debug note rather than an error -- the app is working as designed.
      console.debug('[sync] deferred:', err.message);
      scheduleRetry();
      return null;
    })
    .finally(() => { inFlight = null; });

  return inFlight;
}

/** Coalesces a burst of toggles into one request. */
export function syncSoon() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(sync, DEBOUNCE_MS);
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS);
  retryTimer = setTimeout(sync, delay);
}

export function onSync(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function syncStatus() {
  return status;
}

/** Pull a fresh copy from scratch, e.g. after the phone evicted our storage. */
export async function resync() {
  await db.setMeta('cursor', 0);
  return sync();
}

export function startSync() {
  sync();

  // Coming back to the app is the moment the other phone's changes matter most.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { failures = 0; sync(); }
  });
  window.addEventListener('online', () => { failures = 0; sync(); });

  // Backstop for a phone left open on the counter all evening.
  setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 120000);
}
