// Health probe shared by the DSH plugin and the `make doctor` CLI. The marker alone proves nothing: a fresh nonce is
// answered only by the process that reads the same .guard-token (A2 challenge-response), so a port squatter fails.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { guardAuthProof } from './config.js';

export const PROBE_ATTEMPTS = 3;
export const PROBE_BACKOFF_MS = 40;

const CHALLENGE_HEX_BYTES = 16;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function validHealth(body) {
  return body?.ok === true
    && body.guard === 'llm-guard'
    && (body.mode === 'mask' || body.mode === 'audit')
    && typeof body.version === 'string' && body.version.length > 0;
}

export function newChallenge() { return randomBytes(CHALLENGE_HEX_BYTES).toString('hex'); }

function proofMatches(expected, presented) {
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// Without the key nothing can be verified: the caller gets null and fails closed rather than trusting the marker.
export async function probeGuard(port, token) {
  if (typeof token !== 'string' || !token) return null;
  const challenge = newChallenge();
  try {
    // redirect:'error' keeps the guard-wide invariant: a local 302 must not become an external health fetch.
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { 'x-guard-challenge': challenge },
      signal: AbortSignal.timeout(1000),
      redirect: 'error',
    });
    const body = await res.json();
    if (!res.ok || body?.ok !== true) return null;
    if (!validHealth(body)) return { foreign: 'marker' };
    // Only a process holding the token file can answer the fresh nonce; a stale manual build (<2.2.0 token protocol)
    // and any port squatter without the file fail here (fail-closed, operator restarts the manual instance).
    if (!proofMatches(guardAuthProof(token, challenge), body.authProof)) return { foreign: 'unauthenticated' };
    return { guard: true, mode: body.mode, version: body.version, configHash: typeof body.configHash === 'string' ? body.configHash : null };
  } catch {
    return null;
  }
}

// A manual instance may still be binding, or its health may be over the concurrency cap for a moment: a single probe
// is a race that ends in EADDRINUSE instead of reuse (P2-3).
export async function probeGuardWithRetry(port, token) {
  for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
    const found = await probeGuard(port, token);
    if (found) return found;
    if (attempt < PROBE_ATTEMPTS) await delay(PROBE_BACKOFF_MS * attempt);
  }
  return null;
}
