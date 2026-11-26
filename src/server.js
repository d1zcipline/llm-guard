import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, normalizeConfig } from './config.js';
import { Vault } from './vault.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse, restoreAnthropicResponse } from './mask.js';
import { restoreText } from './detect.js';
import { SseRewriter } from './sse.js';
import { Audit } from './audit.js';
import { readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync(new URL('../' + String.fromCharCode(112,97,99,107,97,103,101) + '.json', import.meta.url), 'utf8'));

const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'accept-encoding', 'exect']);
// Only credentials the LLM API itself needs may cross the proxy; cookie/referer/origin/x-forwarded-for belong to the caller, not the upstream
const ALLOW_HEADERS = new Set(['content-type', 'authorization', 'x-api-key']);
const ALLOW_PREFIX = ['anthropic-'];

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

function readBody(req, cap, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length']);
    // Reject promptly: without this a 100 MB Content-Length with one sent byte hangs until Node's request timeout
    if (Number.isFinite(cl) && cl > cap) return reject(Object.assign(new Error('body too large'), { status: 413 }));
    const chunks = [];
    let n = 0;
    let over = false;
    let done = false;
    const finish = (fn, arg) => { if (done) return; done = true; clearTimeout(timer); fn(arg); };
    const timer = setTimeout(() => { if (done) return; done = true; req.destroy(); reject(Object.assign(new Error('request body timeout'), { status: 408 })); }, timeoutMs);
    req.on('data', c => {
      if (over) return; // keep draining so the 413 response can still be delivered
      n += c.length;
      if (n > cap) { over = true; finish(reject, Object.assign(new Error('body too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks)));
    req.on('error', e => finish(reject, e));
  });
}

async function readResponse(up, limit) {
  const chunks = [];
  let n = 0;
  for await (const c of up.body) {
    n += c.length;
    if (n > limit) {
      try { up.body.cancel(); } catch { /* already locked */ }
      throw Object.assign(new Error('upstream response too large'), { status: 502 });
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function json(res, status, obj, extraHeaders = {}) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), ...extraHeaders });
  res.end(b);
}

export async function startServer(cfg, opts = {}) {
  cfg = normalizeConfig(cfg);
  const vault = opts.vault ?? new Vault();
  const audit = opts.audit ?? new Audit(cfg.auditFile);
  // A disk-full audit write must not take down a hot reponse or a 413
  const safeLog = entry => { try { audit.log(entry); } catch { /* diagnostics only */ } };
  if (cfg.secretFiles?.length) {
    const secretFilesLoaded = vault.loadSecretFiles(cfg.secretFiles);
    // warnings carry file paths and reasons only, never secret values
    safeLog({ dir: 'config', secretFilesLoaded, secretFileWarnings: vault.loadWarnings });
  }

  async function pipeline(protocol, req, res, bodyBuf) {
    let body;
    try { body = JSON.parse(bodyBuf.toString('utf8')); } catch { return json(res, 400, { error: { message: 'invalid JSON body' } }); }
    // A clear 400 beats a silent 500 from the masker/fetch when messages is not an array
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) {
      safeLog({ dir: 'req', route: protocol, rejected: 400 });
      return json(res, 400, { error: { message: 'invalid request body' } });
    }
    const det = [];
    const maskFn = protocol === 'openai' ? maskOpenAIRequest : maskAnthropicRequest;
    const restoreFn = protocol === 'openai' ? restoreOpenAIResponse : restoreAnthropicResponse;
    let masked;
    try { masked = maskFn(body, vault, cfg, det); } catch { return json(res, 500, { error: { message: 'guard detector error' } }); }
    if (det.some(d => cfg.blockTypes.includes(d.type))) {
      safeLog({ dir: 'req', route: protocol, mode: cfg.mode, blocked: true, types: [...new Set(det.map(d => d.type))] });
      return json(res, 400, { error: { message: 'blocked secret type detected' } });
    }
    const forward = cfg.mode === 'mask' ? masked : body;
    safeLog({ dir: 'req', route: protocol, mode: cfg.mode, detections: det.length, types: [...new Set(det.map(d => d.type))] });
    const upstreamBase = protocol === 'openai' ? cfg.upstreams.openai.baseURL : cfg.upstreams.anthropic.baseURL;
    const upstreamPath = protocol === 'openai' ? '/chat/completions' : '/v1/messages';
    const headers = fwdHeaders(req);
    headers['content-type'] = 'application/json';
    let abortReason = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => { abortReason = abortReason ?? 'timeout'; ctrl.abort(); }, cfg.upstreamTimeoutMs);
    res.on('close', () => { abortReason = abortReason ?? 'client'; ctrl.abort(); }); // client gone: stop reading (and paying for) upstream
    try {
      safeLog({ dir: 'egress', route: protocol, attempt: true, mode: cfg.mode });
      let up;
      try {
        up = await fetch(upstreamBase + upstreamPath, { method: 'POST', headers, body: JSON.stringify(forward), signal: ctrl.signal, redirect: 'error' });
      } catch {
        safeLog({ dir: 'egress', route: protocol, upstreamStatus: null, error: 'timeout' });
        return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
      }
      const isStream = (up.headers.get('content-type') || '').includes('text/event-stream');
      if (!up.ok) {
        let text;
        try { text = (await readResponse(up, cfg.maxResponseBytes)).toString('utf8'); } catch (e) {
          safeLog({ dir: 'egress', route: protocol, upstreamStatus: up.status, error: 'response' });
          return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
        }
        safeLog({ dir: 'egress', route: protocol, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0 });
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
        let streamAborted = null;
        try {
          for await (const chunk of up.body) {
            const frames = rewriter.feed(decoder.decode(chunk, { stream: true }));
            if (frames.length) res.write(frames.join(''));
          }
          const tail = rewriter.feed(decoder.decode());
          if (tail.length) res.write(tail.join(''));
          const end = rewriter.end();
          if (end.length) res.write(end.join(''));
        } catch (e) {
          streamAborted = abortReason ?? (e && e.name === 'AbortError' ? 'aborted' : 'stream_error');
          // A truncated SSE stream must not look like a successful [DONE]: tell the client and audit it
          if (!res.writableEnded && !res.destroyed) {
            try { res.write('event: error\ndata: ' + JSON.stringify({ error: { message: 'upstream stream aborted', reason: streamAborted } }) + '\n\n'); } catch { /* client gone */ }
          }
          try { const end = rewriter.end(); if (end.length && !res.writableEnded && !res.destroyed) res.write(end.join('')); } catch { /* client or upstream gone */ }
        }
        const egress = { dir: 'egress', route: protocol, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0, streamed: true };
        if (streamAborted) { egress.aborted = true; egress.reason = streamAborted; }
        safeLog(egress);
        return res.end();
      }
      let text;
      try { text = (await readResponse(up, cfg.maxResponseBytes)).toString('utf8'); } catch (e) {
        safeLog({ dir: 'egress', route: protocol, upstreamStatus: up.status, error: 'response' });
        return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
      }
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* non-JSON body: restored as raw passthrough below */ }
      let restored;
      if (parsed !== null) {
        try { restored = restoreFn(parsed, vault); } catch { restored = undefined; }
      }
      safeLog({ dir: 'egress', route: protocol, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0 });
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

  async function passthroughTo(req, res, url, base, kind, route) {
    const bodyBuf = await readBody(req, cfg.maxBodyBytes, cfg.bodyTimeoutMs);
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
        up = await fetch(base + url.pathname + url.search, { method: req.method, headers, body: sendsBody ? bodyBuf : undefined, signal: ctrl.signal, redirect: 'error', duplex: 'half' });
      } catch {
        safeLog({ dir: kind, route, error: 'timeout' });
        return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
      }
      let buf;
      try { buf = await readResponse(up, cfg.maxResponseBytes); } catch (e) {
        safeLog({ dir: kind, route, upstreamStatus: up.status, error: 'response' });
        return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
      }
      safeLog({ dir: kind, route, method: req.method, passthrough: true, warning: kind === 'files' ? 'file content unscanned' : 'tools content unscanned', upstream: base, upstreamStatus: up.status });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/octet-stream', 'content-length': buf.length, ...relayHeaders(up) });
      res.end(buf);
    } finally {
      clearTimeout(timer);
    }
  }

  let active = 0;
  const server = http.createServer(async (req, res) => {
    if (active >= cfg.maxConcurrentRequests) {
      safeLog({ dir: 'req', rejected: 503 });
      res.writeHead(503, { 'content-type': 'application/json', connection: 'close' });
      return res.end(JSON.stringify({ error: { message: 'too many concurrent requests' } }), () => req.destroy());
    }
    active++;
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      if (req.method === 'GET' && p === '/') return json(res, 200, { ok: true, guard: 'llm-guard', version: pkg.version, mode: cfg.mode, vaultSize: vault.size });
      if (req.method === 'GET' && p === '/v1/models') {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), cfg.upstreamTimeoutMs);
        res.on('close', () => ctrl.abort());
        try {
          const up = await fetch(cfg.upstreams.openai.baseURL + '/models', { headers: fwdHeaders(req), signal: ctrl.signal, redirect: 'error' });
          let buf;
          try { buf = await readResponse(up, cfg.maxResponseBytes); } catch (e) {
            safeLog({ dir: 'egress', route: 'models', upstreamStatus: up.status, error: 'response' });
            return json(res, e.status || 504, { error: { message: e.status === 502 ? 'upstream response too large' : 'upstream timeout or unreachable' } });
          }
          res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', ...relayHeaders(up) });
          return res.end(buf);
        } catch {
          safeLog({ dir: 'egress', route: 'models', upstreamStatus: null, error: 'timeout' });
          return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
        } finally {
          clearTimeout(timer);
        }
      }
      if (p === '/v1/files' || p.startsWith('/v1/files/')) return await passthroughTo(req, res, url, cfg.upstreams.anthropic.baseURL, 'files', '/v1/files/*');
      if (p.startsWith('/v1/tools/')) {
        const toolsBase = cfg.upstreams.tools?.baseURL;
        // fail-closed: without an configured tools host the client's auth must not go to a third party
        if (!toolsBase) { safeLog({ dir: 'tools', route: '/v1/tools/*', rejected: 403 }); return json(res, 403, { error: { message: 'tools upstream is not configured' } }); }
        return await passthroughTo(req, res, url, toolsBase, 'tools', '/v1/tools/*');
      }
      if (req.method === 'POST' && p === '/v1/chat/completions') return await pipeline('openai', req, res, await readBody(req, cfg.maxBodyBytes, cfg.bodyTimeoutMs));
      if (req.method === 'POST' && p === '/v1/messages') return await pipeline('anthropic', req, res, await readBody(req, cfg.maxBodyBytes, cfg.bodyTimeoutMs));
      if (req.method === 'POST') { safeLog({ dir: 'req', rejected: 403 }); return json(res, 403, { error: { message: 'path not allowed by guard' } }); }
      safeLog({ dir: 'req', rejected: 404 });
      return json(res, 404, { error: { message: 'not found' } });
    } catch (e) {
      const status = e.status || 500;
      if (status === 413) {
        // respond first: destroying the socket before the flush turns 413 into ECONNRESET
        safeLog({ dir: 'req', rejected: 413 });
        const b = JSON.stringify({ error: { message: 'body too large' } });
        res.writeHead(413, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
        return res.end(b, () => { if (!req.readableEnded) req.destroy(); });
      }
      safeLog({ dir: 'req', rejected: status });
      if (!res.headersSent) json(res, status, { error: { message: status === 408 ? 'request body timeout' : 'guard internal error' } });
      else res.end();
    } finally {
      active--;
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port ?? 8787, '127.0.0.1', resolve); });
  return { server, port: server.address().port, vault, close: () => new Promise(r => { server.close(r); server.closeAllConnections?.(); }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = loadConfig(process.argv[2]);
  const { port } = await startServer(cfg);
  process.stdout.write(`llm-guard listening on 127.0.0.1:${port} mode=${cfg.mode}\n`);
}