import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, normalizeConfig, isLoopbackHostname, guardTokenPath, readGuardToken, guardAuthProof, configHashOf, ROUTE_NAME_RE } from './config.js';
import { Vault } from './vault.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse, restoreAnthropicResponse } from './mask.js';
import { restoreText } from './detect.js';
import { SseRewriter } from './sse.js';
import { Audit } from './audit.js';
import { chmodSync, readFileSync, writeFileSync, watchFile, unwatchFile } from 'node:fs';
import { randomBytes } from 'node:crypto';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'accept-encoding', 'expect']);
// Only credentials the LLM API itself needs may cross the proxy; cookie/referer/origin/x-forwarded-for belong to the caller, not the upstream
const ALLOW_HEADERS = new Set(['content-type', 'authorization', 'x-api-key']);
const ALLOW_PREFIX = ['anthropic-'];

// WHATWG URL keeps %2f/%5c/%2e encoded; an upstream that decodes them would route a files-passthrough request into the masking pipeline.
const ENCODED_SEPARATOR_RE = /%(?:2f|5c|2e)/i;
// The files passthrough fronts the Files API only: one id segment plus the optional /content download.
const FILES_PATH_RE = /^\/v1\/files\/[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/content)?$/;
// A2 challenge: a fresh nonce (hex, <=64 chars) scopes the HMAC proof to this single probe.
const GUARD_CHALLENGE_RE = /^[0-9a-f]{1,64}$/i;

// DNS-rebinding: a foreign page can resolve its own name to 127.0.0.1, so Host/Origin must name loopback as well.
function loopbackValue(value) {
  try { return isLoopbackHostname(new URL('http://' + value).hostname); } catch { return false; }
}
function hostAllowed(req) {
  // Browsers (the rebinding vector) always send Host; HTTP/1.0 clients may not.
  return req.headers.host ? loopbackValue(req.headers.host) : true;
}
function originAllowed(origin) {
  // The DSH desktop WebView serves the UI from the dsh-app://app scheme, so its Origin is not loopback even though Host is.
  if (origin === 'dsh-app://app') return true;
  try { return isLoopbackHostname(new URL(origin).hostname); } catch { return false; }
}
function originOf(url) {
  try { return new URL(url).origin; } catch { return undefined; }
}

function fwdHeaders(req) {
  const h = {};
  const connTokens = new Set((req.headers.connection || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  for (const [k, v] of Object.entries(req.headers)) {
    const n = k.toLowerCase();
    if (HOP.has(n) || connTokens.has(n)) continue;
    if (!ALLOW_HEADERS.has(n) && !ALLOW_PREFIX.some(p => n.startsWith(p))) continue;
    h[n] = v;
  }
  h['accept-encoding'] = 'identity';
  return h;
}

// 429 backoff and request correlation must survive the proxy, including error paths
function relayHeaders(up) {
  const h = {};
  for (const name of ['retry-after', 'x-request-id']) {
    const v = up.headers.get(name);
    if (v !== null) h[name] = v;
  }
  return h;
}

function readBody(req, cap, timeoutMs, budget) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length']);
    // Reject promptly: without this a 100 MB Content-Length with one sent byte hangs until Node's request timeout
    if (Number.isFinite(cl) && cl > cap) return reject(Object.assign(new Error('body too large'), { status: 413 }));
    const chunks = [];
    let n = 0;
    let over = false;
    let done = false;
    let held = 0;
    let reservedLength = false;
    const budgetError = () => Object.assign(new Error('in-flight body budget exceeded'), { status: 503, code: 'BODY_BUDGET' });
    const hold = bytes => {
      if (!budget || bytes <= 0) return true;
      if (!budget.reserve(bytes)) return false;
      held += bytes;
      req._guardBodyHeld = held;
      return true;
    };
    if (Number.isFinite(cl)) {
      if (!hold(cl)) return reject(budgetError());
      reservedLength = true;
    }
    const finish = (fn, arg) => { if (done) return; done = true; clearTimeout(timer); fn(arg); };
    // The handler writes the 408 before the socket is destroyed; destroying here would turn it into ECONNRESET.
    const timer = setTimeout(() => { if (done) return; done = true; over = true; reject(Object.assign(new Error('request body timeout'), { status: 408 })); }, timeoutMs);
    req.on('data', c => {
      if (over) return; // keep draining so the 413 response can still be delivered
      if (!reservedLength && !hold(c.length)) { over = true; finish(reject, budgetError()); return; }
      n += c.length;
      if (n > cap) { over = true; finish(reject, Object.assign(new Error('body too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      // A short body with a declared Content-Length must release the over-reservation before masking/upstream work.
      if (reservedLength && held > n) { budget.release(held - n); held = n; req._guardBodyHeld = held; }
      finish(resolve, Buffer.concat(chunks));
    });
    req.on('error', e => finish(reject, e));
  });
}

async function readResponse(up, limit) {
  // HEAD and 204/304 replies have no body (up.body === null); iterating null used to surface as a bogus 504.
  if (up.body === null) return Buffer.alloc(0);
  const chunks = [];
  let n = 0;
  let tooLarge = false;
  for await (const c of up.body) {
    n += c.length;
    if (n > limit) { tooLarge = true; break; }
    chunks.push(c);
  }
  // cancel() on a stream still owned by for-await rejects with ERR_INVALID_STATE and takes the process down;
  // break releases the lock first, so the cancel here only closes the upstream connection.
  if (tooLarge) {
    await up.body.cancel().catch(() => {});
    throw Object.assign(new Error('upstream response too large'), { status: 502 });
  }
  return Buffer.concat(chunks);
}

function json(res, status, obj, extraHeaders = {}) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), ...extraHeaders });
  res.end(b);
}

const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SharedArrayBuffer: retry without a pause */ } };

// The token lets the plugin verify that this instance is the guard it just started; it is never logged or returned.
function ensureGuardToken(file) {
  try {
    const token = randomBytes(32).toString('hex');
    // 'wx' is atomic: a parallel start loses with EEXIST and re-reads the winner's token (round-4 contract A).
    writeFileSync(file, token + '\n', { mode: 0o600, flag: 'wx' });
    chmodSync(file, 0o600); // umask could have left the credential file wider
    return token;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  // The winner may have created the file but not finished writing it yet; a bounded retry closes that window.
  for (let attempt = 0; attempt < 20; attempt++) {
    const token = readGuardToken(file);
    if (token) {
      // A pre-created or restored-from-backup file must not stay world-readable even though it is accepted as-is (R4-REV-02).
      chmodSync(file, 0o600);
      return token;
    }
    sleepSync(2);
  }
  throw new Error('guard token file is unreadable or malformed: ' + file);
}

const MARKER_TYPES = new Set(['DETECT_LIMIT', 'VAULT_EVICT', 'VAULT_COLD_DROP', 'PRIVATE_KEY_UNTERMINATED']);
const MARKER_COUNTER_FIELDS = new Set(['count', 'evicted', 'dropped', 'degraded']);

// Detector markers carry counters (evicted/dropped/count/degraded), never values: audit must show the scale of a
// degraded or evicted request without ever writing a secret (R4-REV-04). Span entries ({type, id}) are not markers.
function isMarker(d) {
  if (!d || typeof d !== 'object') return false;
  if (MARKER_TYPES.has(d.type)) return true;
  for (const k of MARKER_COUNTER_FIELDS) if (k in d) return true;
  return false;
}
function markerSummaries(det) {
  const byType = new Map();
  for (const d of det) {
    if (!isMarker(d)) continue;
    const m = byType.get(d.type) ?? { type: d.type };
    for (const [k, v] of Object.entries(d)) {
      if (k === 'type') continue;
      if (typeof v === 'number') m[k] = (m[k] ?? 0) + v;
      else if (typeof v === 'boolean') m[k] = m[k] === true || v;
    }
    byType.set(d.type, m);
  }
  return [...byType.values()];
}

// A slow client must pause the upstream read: otherwise a fast provider buffers the whole SSE stream in memory.
// The wait is bounded: a client that stopped reading must not pin a concurrency slot forever (R3-REV-04).
function writeFrame(res, data, { signal, stallMs } = {}) {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  if (res.write(data)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); resolve(); };
    const stall = () => {
      cleanup();
      res.destroy();
      reject(Object.assign(new Error('client stalled'), { clientStalled: true }));
    };
    const onAbort = () => stall();
    res.once('drain', onDrain);
    res.once('close', onClose);
    // An abort that fired while this client was not draining means the same: the reader is gone/stalled.
    if (signal?.aborted) return stall();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (stallMs > 0) timer = setTimeout(stall, stallMs);
  });
}

export async function startServer(cfg, opts = {}) {
  cfg = normalizeConfig(cfg);
  // The hash identifies the config file the doctor compares against; CLI --port/--audit-file are runtime overrides.
  let healthConfigHash = opts.configHash ?? configHashOf(cfg);
  // A forged local health cannot mimic this instance without the 0600 token file (P2-4).
  const guardToken = ensureGuardToken(opts.tokenFile ?? guardTokenPath);
  const vault = opts.vault ?? new Vault();
  const audit = opts.audit ?? new Audit(cfg.auditFile);
  // A disk-full audit write must not take down a hot reponse or a 413
  const safeLog = entry => { try { audit.log(entry); } catch { /* diagnostics only */ } };
  if (cfg.secretFiles?.length) {
    const secretFilesLoaded = vault.loadSecretFiles(cfg.secretFiles);
    // warnings carry file paths and reasons only, never secret values
    safeLog({ dir: 'config', secretFilesLoaded, secretFileWarnings: vault.loadWarnings });
  }

  async function pipeline(protocol, req, res, bodyBuf, upstream) {
    // A named route carries its own upstream; without one the protocol default applies (DSH keeps working unchanged).
    const upstreamTag = upstream?.name ? { upstream: upstream.name } : {};
    let body;
    try { body = JSON.parse(bodyBuf.toString('utf8')); } catch { safeLog({ dir: 'req', route: protocol, rejected: 400 }); return json(res, 400, { error: { message: 'invalid JSON body' } }); }
    // A clear 400 beats a silent 500 from the masker/fetch when messages is not an array of message objects
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages) || body.messages.some(m => m === null || typeof m !== 'object' || Array.isArray(m))) {
      safeLog({ dir: 'req', route: protocol, rejected: 400 });
      return json(res, 400, { error: { message: 'invalid request body' } });
    }
    const det = [];
    const maskFn = protocol === 'openai' ? maskOpenAIRequest : maskAnthropicRequest;
    const restoreFn = protocol === 'openai' ? restoreOpenAIResponse : restoreAnthropicResponse;
    let masked;
    try { masked = maskFn(body, vault, cfg, det); } catch { safeLog({ dir: 'req', route: protocol, error: 'detector' }); return json(res, 500, { error: { message: 'guard detector error' } }); }
    if (det.some(d => cfg.blockTypes.includes(d.type))) {
      safeLog({ dir: 'req', route: protocol, mode: cfg.mode, blocked: true, types: [...new Set(det.map(d => d.type))] });
      return json(res, 400, { error: { message: 'blocked secret type detected' } });
    }
    // audit mode must not touch the traffic: forward the client bytes instead of a JSON re-serialization.
    // mask mode always forwards the parsed-and-masked body: raw client bytes may carry duplicate JSON keys that
    // JSON.parse collapses, so the detector would never see (and never mask) the shadowed value (security review).
    const forwardBody = cfg.mode === 'mask' ? JSON.stringify(masked) : bodyBuf;
    const reqLog = { dir: 'req', route: protocol, ...upstreamTag, mode: cfg.mode, detections: det.length, types: [...new Set(det.map(d => d.type))] };
    const markers = markerSummaries(det);
    if (markers.length) reqLog.markers = markers;
    safeLog(reqLog);
    const upstreamBase = upstream?.baseURL ?? (protocol === 'openai' ? cfg.upstreams.openai.baseURL : cfg.upstreams.anthropic.baseURL);
    const upstreamPath = protocol === 'openai' ? '/chat/completions' : '/v1/messages';
    const headers = fwdHeaders(req);
    headers['content-type'] = 'application/json';
    let abortReason = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => { abortReason = abortReason ?? 'timeout'; ctrl.abort(); }, cfg.upstreamTimeoutMs);
    res.on('close', () => { abortReason = abortReason ?? 'client'; ctrl.abort(); }); // client gone: stop reading (and paying for) upstream
    try {
      safeLog({ dir: 'egress', route: protocol, ...upstreamTag, attempt: true, mode: cfg.mode });
      let up;
      try {
        up = await fetch(upstreamBase + upstreamPath, { method: 'POST', headers, body: forwardBody, signal: ctrl.signal, redirect: 'error' });
      } catch {
        safeLog({ dir: 'egress', route: protocol, ...upstreamTag, upstreamStatus: null, error: 'timeout' });
        return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
      }
      const isStream = (up.headers.get('content-type') || '').includes('text/event-stream');
      if (!up.ok) {
        let text;
        try { text = (await readResponse(up, cfg.maxResponseBytes)).toString('utf8'); } catch (e) {
          safeLog({ dir: 'egress', route: protocol, ...upstreamTag, upstreamStatus: up.status, error: 'response' });
          return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
        }
        safeLog({ dir: 'egress', route: protocol, ...upstreamTag, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0 });
        // 4xx/5xx bodies carried a masked secret too; a secret with a quote would break the JSON without escaping
        let asJson = false;
        try { JSON.parse(text); asJson = true; } catch { /* non-JSON error body */ }
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', ...relayHeaders(up) });
        return res.end(restoreText(text, vault, { jsonEscape: asJson }));
      }
      if (isStream) {
        res.writeHead(up.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...relayHeaders(up) });
        res.flushHeaders(); // client sees 200 before the first upstream delta arrives
        const rewriter = new SseRewriter(vault, protocol);
        const decoder = new TextDecoder();
        // A local client cannot legitimately stall longer than a body read; upstreamTimeoutMs also bounds a dead upstream.
        const stallMs = Math.min(cfg.bodyTimeoutMs, cfg.upstreamTimeoutMs);
        let streamAborted = null;
        let done = false;
        let responseLimitHit = false;
        let streamBytes = 0;
        try {
          for await (const chunk of up.body) {
            // upstreamTimeoutMs is an idle timeout: a healthy long stream must not be cut at a fixed wall-clock deadline (SSE2-11)
            timer.refresh();
            streamBytes += chunk.length;
            if (streamBytes > cfg.maxResponseBytes) {
              responseLimitHit = true;
              const limit = new Error('upstream stream exceeds maxResponseBytes');
              limit.streamLimit = true;
              throw limit;
            }
            const frames = rewriter.feed(decoder.decode(chunk, { stream: true }));
            if (frames.length) await writeFrame(res, frames.join(''), { signal: ctrl.signal, stallMs });
            // [DONE]/message_stop is the end of the logical response; a keep-alive gateway may hold the socket open (SSE2-9)
            if (rewriter.done) { done = true; break; }
          }
          const tail = rewriter.feed(decoder.decode());
          if (tail.length) await writeFrame(res, tail.join(''), { signal: ctrl.signal, stallMs });
          const end = rewriter.end();
          if (end.length) await writeFrame(res, end.join(''), { signal: ctrl.signal, stallMs });
        } catch (e) {
          // A stalled reader is worth naming explicitly: it frees the slot without an upstream failure (R3-REV-04).
          streamAborted = e && e.clientStalled ? 'client_stalled' : e && e.streamLimit ? 'response_limit' : abortReason ?? (e && e.name === 'AbortError' ? 'aborted' : 'stream_error');
          // Flush the holdback first: a restored tail must not land after the error frame (SSE2-10)
          try { const end = rewriter.end(); if (end.length && !res.writableEnded && !res.destroyed) await writeFrame(res, end.join(''), { stallMs }); } catch { /* client or upstream gone */ }
          // A truncated SSE stream must not look like a successful [DONE]: tell the client and audit it
          if (!res.writableEnded && !res.destroyed) {
            try { await writeFrame(res, 'event: error\ndata: ' + JSON.stringify({ error: { message: 'upstream stream aborted', reason: streamAborted } }) + '\n\n', { stallMs }); } catch { /* client gone */ }
          }
        }
        // break/throw releases the reader lock (same rule as readResponse); only now may the upstream connection be closed
        if (done || responseLimitHit) await up.body.cancel().catch(() => {});
        const egress = { dir: 'egress', route: protocol, ...upstreamTag, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0, streamed: true };
        if (streamAborted) { egress.aborted = true; egress.reason = streamAborted; }
        safeLog(egress);
        return res.end();
      }
      let text;
      try { text = (await readResponse(up, cfg.maxResponseBytes)).toString('utf8'); } catch (e) {
        safeLog({ dir: 'egress', route: protocol, ...upstreamTag, upstreamStatus: up.status, error: 'response' });
        return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
      }
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* non-JSON body: restored as raw passthrough below */ }
      let restored;
      if (parsed !== null) {
        try { restored = restoreFn(parsed, vault); } catch { restored = undefined; }
      }
      safeLog({ dir: 'egress', route: protocol, ...upstreamTag, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0 });
      if (restored !== undefined) return json(res, up.status, restored, relayHeaders(up));
      // JSON restore failed or the body is not JSON: restore on the raw text. jsonEscape keeps
      // quotes and newlines inside secrets valid when the text itself is a JSON document.
      const asJson = parsed !== null;
      res.writeHead(up.status, { 'content-type': asJson ? 'application/json' : up.headers.get('content-type') || 'text/plain', ...relayHeaders(up) });
      return res.end(restoreText(text, vault, { jsonEscape: asJson }));
    } finally {
      clearTimeout(timer);
    }
  }

  async function passthroughTo(req, res, url, base, kind, route, pathname = url.pathname) {
    const bodyBuf = await readBody(req, cfg.maxBodyBytes, cfg.bodyTimeoutMs, bodyBudget);
    const headers = fwdHeaders(req);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.upstreamTimeoutMs);
    res.on('close', () => ctrl.abort());
    try {
      safeLog({ dir: 'egress', route, kind, attempt: true, method: req.method });
      let up;
      try {
        // GET/HEAD with a body is a aller to drop the body, not a reason to fail
        const sendsBody = req.method !== 'GET' && req.method !== 'HEAD' && bodyBuf.length > 0;
        up = await fetch(base + pathname + url.search, { method: req.method, headers, body: sendsBody ? bodyBuf : undefined, signal: ctrl.signal, redirect: 'error', duplex: 'half' });
      } catch {
        safeLog({ dir: kind, route, error: 'timeout' });
        return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
      }
      let buf;
      try { buf = await readResponse(up, cfg.maxResponseBytes); } catch (e) {
        safeLog({ dir: kind, route, upstreamStatus: up.status, error: 'response' });
        return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
      }
      // Only the origin: a baseURL may carry a path, and no configured credential may ever reach the audit log
      safeLog({ dir: kind, route, method: req.method, passthrough: true, warning: kind === 'files' ? 'file content unscanned' : 'tools content unscanned', upstream: originOf(base), upstreamStatus: up.status });
      const outHeaders = { 'content-type': up.headers.get('content-type') || 'application/octet-stream', ...relayHeaders(up) };
      if (buf.length > 0) outHeaders['content-length'] = buf.length;
      res.writeHead(up.status, outHeaders);
      res.end(buf);
    } finally {
      clearTimeout(timer);
    }
  }

  let active = 0;
  let inFlightBytes = 0;
  // Aggregate request-body budget: concurrency alone does not bound memory when each body is up to maxBodyBytes.
  const bodyBudget = {
    reserve(bytes) {
      if (inFlightBytes + bytes > cfg.maxInFlightBytes) return false;
      inFlightBytes += bytes;
      return true;
    },
    release(bytes) { inFlightBytes = Math.max(0, inFlightBytes - bytes); },
  };
  const server = http.createServer(async (req, res) => {
    if (active >= cfg.maxConcurrentRequests) {
      safeLog({ dir: 'req', rejected: 503 });
      res.writeHead(503, { 'content-type': 'application/json', connection: 'close' });
      return res.end(JSON.stringify({ error: { message: 'too many concurrent requests' } }), () => req.destroy());
    }
    active++;
    try {
      // DNS-rebinding lands here with a foreign Host: refuse it before any route sees the request
      if (!hostAllowed(req) || (req.headers.origin !== undefined && !originAllowed(req.headers.origin))) {
        safeLog({ dir: 'req', rejected: 403 });
        return json(res, 403, { error: { message: 'host not allowed by guard' } });
      }
      const url = new URL(req.url, 'http://localhost');
      let p = url.pathname;
      // Encoded separators would let a files passthrough request route into the masking pipeline upstream
      if (ENCODED_SEPARATOR_RE.test(req.url.split('?')[0]) || ENCODED_SEPARATOR_RE.test(p)) {
        safeLog({ dir: 'req', rejected: 400 });
        return json(res, 400, { error: { message: 'encoded path not allowed by guard' } });
      }
      if (req.method === 'GET' && p === '/') {
        const body = { ok: true, guard: 'llm-guard', version: pkg.version, mode: cfg.mode, configHash: healthConfigHash };
        // A2 challenge-response: the caller proves it read the same token file; only the HMAC proof is returned.
        const challenge = req.headers['x-guard-challenge'];
        if (typeof challenge === 'string' && GUARD_CHALLENGE_RE.test(challenge)) body.authProof = guardAuthProof(guardToken, challenge);
        // Public health is safe to read from a loopback DSH UI; Host/Origin checks already rejected non-loopback callers.
        const cors = req.headers.origin ? { 'access-control-allow-origin': req.headers.origin, vary: 'Origin' } : {};
        return json(res, 200, body, cors);
      }
      // '/r/<name>/...' selects a named upstream; the remainder is the ordinary API surface.
      let route = null;
      let routeName = null;
      if (p.startsWith('/r/')) {
        const rest = p.slice(3);
        const slash = rest.indexOf('/');
        routeName = slash === -1 ? rest : rest.slice(0, slash);
        // Reject path-shaped names before they can reach the audit log; only configured names may route.
        if (!ROUTE_NAME_RE.test(routeName)) {
          safeLog({ dir: 'req', rejected: 404 });
          return json(res, 404, { error: { message: 'unknown guard route' } });
        }
        route = cfg.routes && Object.hasOwn(cfg.routes, routeName) ? cfg.routes[routeName] : null;
        if (!route) {
          safeLog({ dir: 'req', rejected: 404, upstream: routeName });
          return json(res, 404, { error: { message: 'unknown guard route' } });
        }
        p = slash === -1 ? '/' : rest.slice(slash);
        if (p === '/') {
          safeLog({ dir: 'req', rejected: 404, upstream: routeName });
          return json(res, 404, { error: { message: 'not found' } });
        }
      }
      const upstream = route ? { baseURL: route.baseURL, name: routeName } : null;
      const upstreamTag = route ? { upstream: routeName } : {};
      // A named route is bound to one protocol; anything else would silently cross providers.
      const mismatch = (protocol) => {
        safeLog({ dir: 'req', rejected: 403, ...upstreamTag, protocol });
        return json(res, 403, { error: { message: 'route "' + routeName + '" does not accept ' + protocol + ' requests' } });
      };
      if (req.method === 'GET' && p === '/v1/models') {
        if (route && route.protocol !== 'openai') return mismatch('openai');
        const modelsBase = route ? route.baseURL : cfg.upstreams.openai.baseURL;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), cfg.upstreamTimeoutMs);
        res.on('close', () => ctrl.abort());
        try {
          const up = await fetch(modelsBase + '/models', { headers: fwdHeaders(req), signal: ctrl.signal, redirect: 'error' });
          let buf;
          try { buf = await readResponse(up, cfg.maxResponseBytes); } catch (e) {
            safeLog({ dir: 'egress', route: 'models', ...upstreamTag, upstreamStatus: up.status, error: 'response' });
            return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
          }
          safeLog({ dir: 'egress', route: 'models', ...upstreamTag, upstreamStatus: up.status });
          res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', ...relayHeaders(up) });
          return res.end(buf);
        } catch {
          safeLog({ dir: 'egress', route: 'models', ...upstreamTag, upstreamStatus: null, error: 'timeout' });
          return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
        } finally {
          clearTimeout(timer);
        }
      }
      if (p === '/v1/files' || FILES_PATH_RE.test(p)) {
        if (route && route.protocol !== 'anthropic') return mismatch('anthropic');
        const filesBase = route ? route.baseURL : cfg.upstreams.anthropic.baseURL;
        return await passthroughTo(req, res, url, filesBase, 'files', '/v1/files/*', p);
      }
      if (p.startsWith('/v1/tools/')) {
        // The tools passthrough has its own host and the client's auth; a named route must not silently
        // forward that auth to it instead of the route's upstream.
        if (route) {
          safeLog({ dir: 'tools', route: '/v1/tools/*', ...upstreamTag, rejected: 403 });
          return json(res, 403, { error: { message: 'tools passthrough is not available on named routes' } });
        }
        const toolsBase = cfg.upstreams.tools?.baseURL;
        // fail-closed: without an configured tools host the client's auth must not go to a third party
        if (!toolsBase) { safeLog({ dir: 'tools', route: '/v1/tools/*', rejected: 403 }); return json(res, 403, { error: { message: 'tools upstream is not configured' } }); }
        return await passthroughTo(req, res, url, toolsBase, 'tools', '/v1/tools/*', p);
      }
      if (req.method === 'POST' && p === '/v1/chat/completions') {
        if (route && route.protocol !== 'openai') return mismatch('openai');
        return await pipeline('openai', req, res, await readBody(req, cfg.maxBodyBytes, cfg.bodyTimeoutMs, bodyBudget), upstream);
      }
      if (req.method === 'POST' && p === '/v1/messages') {
        if (route && route.protocol !== 'anthropic') return mismatch('anthropic');
        return await pipeline('anthropic', req, res, await readBody(req, cfg.maxBodyBytes, cfg.bodyTimeoutMs, bodyBudget), upstream);
      }
      if (req.method === 'POST') { safeLog({ dir: 'req', rejected: 403 }); return json(res, 403, { error: { message: 'path not allowed by guard' } }); }
      safeLog({ dir: 'req', rejected: 404 });
      return json(res, 404, { error: { message: 'not found' } });
    } catch (e) {
      const status = e.status || 500;
      if (status === 503 && e.code === 'BODY_BUDGET') {
        safeLog({ dir: 'req', rejected: 503 });
        return json(res, 503, { error: { message: 'too many in-flight request bytes' } });
      }
      if (status === 413 || status === 408) {
        // respond first: destroying the socket before the flush turns the status into ECONNRESET
        safeLog({ dir: 'req', rejected: status });
        const b = JSON.stringify({ error: { message: status === 413 ? 'body too large' : 'request body timeout' } });
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
        return res.end(b, () => { if (!req.readableEnded) req.destroy(); });
      }
      safeLog({ dir: 'req', rejected: status });
      if (!res.headersSent) json(res, status, { error: { message: 'guard internal error' } });
      else res.end();
    } finally {
      const held = req._guardBodyHeld || 0;
      if (held) { bodyBudget.release(held); req._guardBodyHeld = 0; }
      active--;
    }
  });

  // Explicit slowloris bounds: Node defaults (60s/300s) are longer than this proxy needs.
  server.headersTimeout = 30000;
  server.requestTimeout = 60000;
  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port ?? 8787, '127.0.0.1', resolve); });
  // Hot-reload only settings that do not invalidate the listener or the in-memory vault. Anything else keeps the
  // previous config and is reported as restartRequired; doctor sees config-drift until the operator restarts.
  const HOT_KEYS = ['allowlist', 'enableEntropy', 'blockTypes', 'maxBodyBytes', 'maxResponseBytes', 'upstreamTimeoutMs', 'bodyTimeoutMs', 'maxConcurrentRequests', 'maxInFlightBytes', 'upstreams', 'routes'];
  function reload(nextCfg) {
    let validated;
    try { validated = normalizeConfig(nextCfg); } catch (e) { return { ok: false, error: e?.message ?? String(e) }; }
    const blockers = [];
    if (validated.port !== cfg.port) blockers.push('port');
    if (validated.mode !== cfg.mode) blockers.push('mode');
    if (validated.auditFile !== cfg.auditFile) blockers.push('auditFile');
    if (JSON.stringify(validated.secretFiles ?? []) !== JSON.stringify(cfg.secretFiles ?? [])) blockers.push('secretFiles');
    if (blockers.length) return { ok: false, restartRequired: true, blockers };
    for (const key of HOT_KEYS) cfg[key] = validated[key];
    healthConfigHash = configHashOf(validated);
    return { ok: true, applied: HOT_KEYS.slice() };
  }
  let configWatcher = null;
  if (opts.watchConfig) {
    configWatcher = () => { try { reload(loadConfig(opts.watchConfig)); } catch { /* invalid/mid-write: keep the running config */ } };
    watchFile(opts.watchConfig, { persistent: false, interval: 500 }, configWatcher);
  }
  const close = () => new Promise(r => {
    if (configWatcher) { unwatchFile(opts.watchConfig, configWatcher); configWatcher = null; }
    server.close(r);
    server.closeAllConnections?.();
  });
  return { server, port: server.address().port, vault, reload, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A second instance for named routes must not require a second config file: --port overrides config.port.
  const args = process.argv.slice(2);
  let file;
  let port;
  let auditFile;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') {
      port = Number(args[++i]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be an integer 1..65535');
    } else if (args[i] === '--audit-file') {
      auditFile = args[++i];
      if (!auditFile) throw new Error('--audit-file needs a path');
    } else if (!file) {
      file = args[i];
    } else {
      throw new Error('unexpected argument: ' + args[i]);
    }
  }
  const cfg = loadConfig(file);
  const configHash = configHashOf(cfg);
  if (port !== undefined) cfg.port = port;
  if (auditFile !== undefined) cfg.auditFile = path.resolve(auditFile);
  const watchConfig = port === undefined && auditFile === undefined ? file : undefined;
  const { port: bound } = await startServer(cfg, { configHash, ...(watchConfig ? { watchConfig } : {}) });
  process.stdout.write(`llm-guard listening on 127.0.0.1:${bound} mode=${cfg.mode}\n`);
}
