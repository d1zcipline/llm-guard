import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, normalizeConfig } from './config.js';
import { Vault } from './vault.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse, restoreAnthropicResponse } from './mask.js';
import { restoreText } from './detect.js';
import { SseRewriter } from './sse.js';
import { Audit } from './audit.js';

const HOP = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'accept-encoding']);

function fwdHeaders(req) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP.has(k.toLowerCase())) continue;
    h[k] = v;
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

function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    let over = false;
    req.on('data', c => {
      if (over) return; // keep draining so the 413 response can still be delivered
      n += c.length;
      if (n > cap) { over = true; reject(Object.assign(new Error('body too large'), { status: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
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
  if (cfg.secretFiles?.length) {
    const secretFilesLoaded = vault.loadSecretFiles(cfg.secretFiles);
    // warnings carry file paths and reasons only, never secret values
    audit.log({ dir: 'config', secretFilesLoaded, secretFileWarnings: vault.loadWarnings });
  }

  async function pipeline(protocol, req, res, bodyBuf) {
    let body;
    try { body = JSON.parse(bodyBuf.toString('utf8')); } catch { return json(res, 400, { error: { message: 'invalid JSON body' } }); }
    const det = [];
    const maskFn = protocol === 'openai' ? maskOpenAIRequest : maskAnthropicRequest;
    const restoreFn = protocol === 'openai' ? restoreOpenAIResponse : restoreAnthropicResponse;
    let masked;
    try { masked = maskFn(body, vault, cfg, det); } catch { return json(res, 500, { error: { message: 'guard detector error' } }); }
    if (det.some(d => cfg.blockTypes.includes(d.type))) {
      audit.log({ dir: 'req', route: protocol, mode: cfg.mode, blocked: true, types: [...new Set(det.map(d => d.type))] });
      return json(res, 400, { error: { message: 'blocked secret type detected' } });
    }
    const forward = cfg.mode === 'mask' ? masked : body;
    audit.log({ dir: 'req', route: protocol, mode: cfg.mode, detections: det.length, types: [...new Set(det.map(d => d.type))] });
    const upstreamBase = protocol === 'openai' ? cfg.upstreams.openai.baseURL : cfg.upstreams.anthropic.baseURL;
    const upstreamPath = protocol === 'openai' ? '/chat/completions' : '/v1/messages';
    const headers = fwdHeaders(req);
    headers['content-type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.upstreamTimeoutMs);
    res.on('close', () => ctrl.abort()); // client gone: stop reading (and paying for) upstream
    try {
      let up;
      try {
        up = await fetch(upstreamBase + upstreamPath, { method: 'POST', headers, body: JSON.stringify(forward), signal: ctrl.signal, redirect: 'error' });
      } catch {
        return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
      }
      const isStream = (up.headers.get('content-type') || '').includes('text/event-stream');
      if (!up.ok) {
        let text;
        try { text = await up.text(); } catch { return json(res, 504, { error: { message: 'upstream timeout or unreachable' } }); }
        audit.log({ dir: 'egress', route: protocol, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0 });
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', ...relayHeaders(up) });
        return res.end(restoreText(text, vault));
      }
      if (isStream) {
        res.writeHead(up.status, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...relayHeaders(up) });
        res.flushHeaders(); // client sees 200 before the first upstream delta arrives
        const rewriter = new SseRewriter(vault, protocol);
        const decoder = new TextDecoder();
        try {
          for await (const chunk of up.body) {
            const frames = rewriter.feed(decoder.decode(chunk, { stream: true }));
            if (frames.length) res.write(frames.join(''));
          }
          const tail = rewriter.feed(decoder.decode());
          if (tail.length) res.write(tail.join(''));
          const end = rewriter.end();
          if (end.length) res.write(end.join(''));
        } catch { try { const end = rewriter.end(); if (end.length) res.write(end.join('')); } catch { /* client or upstream gone */ } }
        audit.log({ dir: 'egress', route: protocol, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0, streamed: true });
        return res.end();
      }
      let text;
      try { text = await up.text(); } catch { return json(res, 504, { error: { message: 'upstream timeout or unreachable' } }); }
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* non-JSON body: restored as raw passthrough below */ }
      let restored;
      if (parsed !== null) {
        try { restored = restoreFn(parsed, vault); } catch { restored = undefined; }
      }
      audit.log({ dir: 'egress', route: protocol, upstreamStatus: up.status, masked: cfg.mode === 'mask' ? det.length : 0 });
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

  async function passthroughTo(req, res, url, base) {
    const bodyBuf = await readBody(req, cfg.maxBodyBytes);
    const headers = fwdHeaders(req);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.upstreamTimeoutMs);
    res.on('close', () => ctrl.abort());
    try {
      let up;
      try {
        up = await fetch(base + url.pathname + url.search, { method: req.method, headers, body: bodyBuf.length ? bodyBuf : undefined, signal: ctrl.signal, redirect: 'error', duplex: 'half' });
      } catch {
        return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
      }
      let buf;
      try { buf = Buffer.from(await up.arrayBuffer()); } catch { return json(res, 504, { error: { message: 'upstream timeout or unreachable' } }); }
      const kind = url.pathname.startsWith('/v1/tools/') ? 'tools' : 'files';
      audit.log({ dir: kind, route: url.pathname, method: req.method, passthrough: true, warning: kind === 'files' ? 'file content unscanned' : 'tools content unscanned', upstream: base, upstreamStatus: up.status });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/octet-stream', 'content-length': buf.length, ...relayHeaders(up) });
      res.end(buf);
    } finally {
      clearTimeout(timer);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      if (req.method === 'GET' && p === '/') return json(res, 200, { ok: true, mode: cfg.mode, vaultSize: vault.size });
      if (req.method === 'GET' && p === '/v1/models') {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), cfg.upstreamTimeoutMs);
        res.on('close', () => ctrl.abort());
        try {
          const up = await fetch(cfg.upstreams.openai.baseURL + '/models', { headers: fwdHeaders(req), signal: ctrl.signal, redirect: 'error' });
          const buf = Buffer.from(await up.arrayBuffer());
          res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', ...relayHeaders(up) });
          return res.end(buf);
        } catch {
          return json(res, 504, { error: { message: 'upstream timeout or unreachable' } });
        } finally {
          clearTimeout(timer);
        }
      }
      if (p === '/v1/files' || p.startsWith('/v1/files/')) return await passthroughTo(req, res, url, cfg.upstreams.anthropic.baseURL);
      if (p.startsWith('/v1/tools/')) return await passthroughTo(req, res, url, cfg.upstreams.tools?.baseURL ?? 'https://api.deepseek.com');
      if (req.method === 'POST' && p === '/v1/chat/completions') return await pipeline('openai', req, res, await readBody(req, cfg.maxBodyBytes));
      if (req.method === 'POST' && p === '/v1/messages') return await pipeline('anthropic', req, res, await readBody(req, cfg.maxBodyBytes));
      if (req.method === 'POST') return json(res, 403, { error: { message: 'path not allowed by guard' } });
      return json(res, 404, { error: { message: 'not found' } });
    } catch (e) {
      const status = e.status || 500;
      if (status === 413) {
        // respond first: destroying the socket before the flush turns 413 into ECONNRESET
        audit.log({ dir: 'req', rejected: 413 });
        const b = JSON.stringify({ error: { message: 'body too large' } });
        res.writeHead(413, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
        return res.end(b, () => { if (!req.readableEnded) req.destroy(); });
      }
      if (!res.headersSent) json(res, status, { error: { message: 'guard internal error' } });
      else res.end();
    }
  });

  await new Promise(resolve => server.listen(cfg.port ?? 8787, '127.0.0.1', resolve));
  return { server, port: server.address().port, vault, close: () => new Promise(r => server.close(r)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = loadConfig(process.argv[2]);
  const { port } = await startServer(cfg);
  process.stdout.write(`llm-guard listening on 127.0.0.1:${port} mode=${cfg.mode}\n`);
}