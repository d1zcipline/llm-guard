import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { loadConfig, normalizeConfig } from '../src/config.js';
import { Audit } from '../src/audit.js';
import { assertMode } from './support/platform.js';

const HOST = '127.0.0.1';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });

let seq = 0;
const auditFile = () => path.join(tmpDir, 'audit-hard-' + process.pid + '-' + (++seq) + '.jsonl');

function startMock(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, HOST, () => resolve({ server, port: server.address().port }));
  });
}

const baseCfg = (mockPort, extra = {}) => ({
  port: 0,
  mode: 'mask',
  upstreams: { anthropic: { baseURL: 'http://' + HOST + ':' + mockPort }, openai: { baseURL: 'http://' + HOST + ':' + mockPort + '/v1' } },
  secretFiles: [],
  auditFile: auditFile(),
  ...extra,
});

async function stop(proxy, mock) {
  proxy.server.closeAllConnections?.();
  await proxy.close();
  mock.server.closeAllConnections?.();
  await new Promise(r => mock.server.close(r));
}

test('normalizeConfig: fail-closed mode default, port 0 allowed, idempotent', () => {
  const cfg = normalizeConfig({ port: 0, upstreams: { anthropic: { baseURL: 'http://a' }, openai: { baseURL: 'http://b' } } });
  assert.equal(cfg.mode, 'mask');
  assert.equal(cfg.maxBodyBytes, 33554432);
  assert.equal(cfg.upstreamTimeoutMs, 300000);
  assert.deepEqual(normalizeConfig(cfg), cfg);
});

test('normalizeConfig: rejects invalid config', () => {
  const valid = () => ({ upstreams: { anthropic: { baseURL: 'http://a' }, openai: { baseURL: 'http://b' } } });
  assert.throws(() => normalizeConfig({ ...valid(), mode: 'off' }), /mode/);
  assert.throws(() => normalizeConfig({ ...valid(), allowlist: [''] }), /allowlist/);
  assert.throws(() => normalizeConfig({ ...valid(), allowlist: [{}] }), /allowlist/);
  assert.throws(() => normalizeConfig({ ...valid(), allowlist: [{ regex: undefined }] }), /allowlist/);
  assert.throws(() => normalizeConfig({ ...valid(), allowlist: [{ regex: '(' }] }), /allowlist/);
  assert.throws(() => normalizeConfig({ ...valid(), port: -1 }), /port/);
  assert.throws(() => normalizeConfig({ ...valid(), port: 1.5 }), /port/);
  assert.throws(() => normalizeConfig({ ...valid(), maxBodyBytes: 0 }), /maxBodyBytes/);
  assert.throws(() => normalizeConfig({ ...valid(), upstreamTimeoutMs: -1 }), /upstreamTimeoutMs/);
  assert.throws(() => normalizeConfig({ ...valid(), blockTypes: 'AWS' }), /blockTypes/);
  assert.throws(() => normalizeConfig({ ...valid(), secretFiles: [1] }), /secretFiles/);
  assert.throws(() => normalizeConfig({ upstreams: { openai: { baseURL: 'http://b' } } }), /anthropic/);
  assert.throws(() => normalizeConfig({ ...valid(), upstreams: { ...valid().upstreams, tools: { baseURL: '' } } }), /tools/);
  const withTools = normalizeConfig({ ...valid(), upstreams: { ...valid().upstreams, tools: { baseURL: 'http://t' } } });
  assert.equal(withTools.upstreams.tools.baseURL, 'http://t');
});

test('startServer normalizes cfg: missing mode fails closed to mask', async () => {
  const mock = await startMock((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  const cfg = baseCfg(mock.port);
  delete cfg.mode;
  const proxy = await startServer(cfg);
  try {
    const h = await fetch('http://' + HOST + ':' + proxy.port + '/');
    assert.equal(h.status, 200);
    const hj = await h.json();
    assert.equal(hj.ok, true);
    assert.equal(hj.guard, 'llm-guard');
    assert.equal(typeof hj.version, 'string');
    assert.equal(hj.mode, 'mask');
    assert.ok(!('vaultSize' in hj), 'health no longer exposes vaultSize');
  } finally { await stop(proxy, mock); }
});

test('GET /v1/models: upstream hang after headers returns 504, not an eternal hang (M-8)', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return; // headers only, the body never arrives
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const proxy = await startServer(baseCfg(mock.port, { upstreamTimeoutMs: 200 }));
  try {
    const res = await Promise.race([
      fetch('http://' + HOST + ':' + proxy.port + '/v1/models'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('models fetch hung')), 2000)),
    ]);
    assert.equal(res.status, 504);
    const out = await res.json();
    assert.equal(out.error?.message, 'upstream timeout or unreachable');
  } finally { await stop(proxy, mock); }
});

test('passthrough (/v1/files): upstream hang after headers returns 504 (M-8)', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    res.writeHead(200, { 'content-type': 'application/json' });
    // the body never arrives
  });
  const proxy = await startServer(baseCfg(mock.port, { upstreamTimeoutMs: 200 }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/files', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'x' });
    assert.equal(res.status, 504);
    const out = await res.json();
    assert.equal(out.error?.message, 'upstream timeout or unreachable');
  } finally { await stop(proxy, mock); }
});

test('startup: secretFiles count and read warnings are audited without secret values', async () => {
  const file = auditFile();
  const canary = path.join(tmpDir, 'hard-secrets-' + process.pid + '.txt');
  fs.writeFileSync(canary, 'ONE=aaaaaa\n');
  const missing = path.join(tmpDir, 'no-such-secret-file-' + process.pid + '.env');
  const vault = {
    loadWarnings: [],
    loadSecretFiles(paths) { this.loadWarnings = [{ file: paths[1], reason: 'ENOENT' }]; return paths.length - 1; },
  };
  const proxy = await startServer(baseCfg(0, { secretFiles: [canary, missing], auditFile: file }), { vault });
  proxy.server.closeAllConnections?.();
  await proxy.close();
  const line = JSON.parse(fs.readFileSync(file, 'utf8').trim());
  assert.equal(line.dir, 'config');
  assert.equal(line.secretFilesLoaded, 1);
  assert.deepEqual(line.secretFileWarnings, [{ file: missing, reason: 'ENOENT' }]);
  assert.ok(!JSON.stringify(line).includes('aaaaaa'), 'no secret values in audit');
});
test('blockTypes: detected type rejects request with 400 before upstream and audits blocked:true', async () => {
  let hits = 0;
  const mock = await startMock((req, res) => { hits++; req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const file = auditFile();
  const proxy = await startServer(baseCfg(mock.port, { blockTypes: ['AWS'], auditFile: file }));
  try {
    const canary = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'key ' + canary }] }) });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error?.message, 'blocked secret type detected');
    assert.equal(hits, 0, 'upstream must not be reached');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    const blocked = lines.find(l => l.blocked === true);
    assert.ok(blocked, 'blocked audit entry exists');
    assert.ok(blocked.types.includes('AWS'));
    assert.ok(!fs.readFileSync(file, 'utf8').includes(canary), 'no secret value in audit');
  } finally { await stop(proxy, mock); }
});

test('detector error fails closed with 500, upstream not reached', async () => {
  let hits = 0;
  const mock = await startMock((req, res) => { hits++; req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const vault = { loadWarnings: [], get size() { return 0; }, exactSpans() { throw new Error('detector boom'); }, register() { return null; }, restore() { return undefined; } };
  const proxy = await startServer(baseCfg(mock.port), { vault });
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }) });
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error?.message, 'guard detector error');
    assert.equal(hits, 0);
  } finally { await stop(proxy, mock); }
});

test('audit invariant: secret values and auth headers never appear in audit.jsonl', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })); }); });
  const file = auditFile();
  const proxy = await startServer(baseCfg(mock.port, { auditFile: file }));
  try {
    const canary = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const auth = 'Bearer ' + 'auth-canary-' + '1'.repeat(20);
    const apiKey = 'key-canary-' + '2'.repeat(20);
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth, 'x-api-key': apiKey }, body: JSON.stringify({ messages: [{ role: 'user', content: 'key ' + canary }] }) });
    assert.equal(res.status, 200);
    await res.json();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.length > 0, 'audit written');
    assert.ok(!raw.includes(canary), 'no secret value');
    assert.ok(!raw.includes(auth) && !raw.includes('auth-canary-'), 'no authorization header');
    assert.ok(!raw.includes(apiKey), 'no x-api-key');
  } finally { await stop(proxy, mock); }
});

// ---- B-5/B-6/B-7/B-8/B-10/B-11/S-6/S-7/S-8/S-9/S-10/S-11/R-8/R-9 regressions ----

test('B-5: timed-out SSE stream emits an error frame and audits aborted', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n');
    });
  });
  const file = auditFile();
  const proxy = await startServer(baseCfg(mock.port, { upstreamTimeoutMs: 200, auditFile: file }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    const raw = await res.text();
    assert.ok(raw.includes('event: error'), 'client sees an error frame');
    assert.ok(!raw.includes('[DONE]'));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    const ab = lines.find(l => l.dir === 'egress' && l.streamed === true);
    assert.ok(ab && ab.aborted === true, 'audit records aborted stream');
    assert.equal(ab.reason, 'timeout');
  } finally { await stop(proxy, mock); }
});

test('B-6: audit write failure still delivers 413', async () => {
  const mock = await startMock((req) => { req.on('data', () => {}); });
  const audit = { log() { throw new Error('audit boom'); } };
  const proxy = await startServer(baseCfg(mock.port, { maxBodyBytes: 100 }), { audit });
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(500) }] }) });
    assert.equal(res.status, 413);
  } finally { await stop(proxy, mock); }
});

test('B-7: secret in request pth is not written to audit', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const file = auditFile();
  const proxy = await startServer(baseCfg(mock.port, { auditFile: file }));
  try {
    const secret = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/files/' + secret, { method: 'POST', body: 'x' });
    assert.equal(res.status, 200);
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.length > 0);
    assert.ok(!raw.includes(secret), 'secret path is not logged');
    assert.ok(raw.includes('/v1/files/*'), 'route is masked to a prefix');
  } finally { await stop(proxy, mock); }
});

test('B-8: /v1/tools/* without tools.baseURL is 403 and audited', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.end('{}'); }); });
  const file = auditFile();
  const proxy = await startServer(baseCfg(mock.port, { auditFile: file }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/tools/call', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x' }, body: '{}' });
    assert.equal(res.status, 403);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(lines.some(l => l.rejected === 403));
  } finally { await stop(proxy, mock); }
});

test('B-8: passthrough drops cookie/referer/x-forwarded-for and keeps auth', async () => {
  let seen;
  const mock = await startMock((req, res) => { seen = req.headers; req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const b = 'http://' + HOST + ':' + mock.port;
  const proxy = await startServer(baseCfg(mock.port, { upstreams: { anthropic: { baseURL: b }, openai: { baseURL: b + '/v1' }, tools: { baseURL: b } } }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/tools/call', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok', cookie: 'a=b', referer: 'http://evil/', 'x-forwarded-for': '1.2.3.4' }, body: '{}' });
    assert.equal(res.status, 200);
    assert.equal(seen.authorization, 'Bearer tok');
    assert.equal(seen.cookie, undefined);
    assert.equal(seen.referer, undefined);
    assert.equal(seen['x-forwarded-for'], undefined);
  } finally { await stop(proxy, mock); }
});

test('B-10: relative secretFiles resolve from the config directory', async () => {
  const sub = fs.mkdtempSync(path.join(tmpDir, 'cfg-'));
  const sec = 'S3cr3tValu3';
  fs.writeFileSync(path.join(sub, 's.txt'), 'ONE=' + sec + '\n');
  const cfgFile = path.join(sub, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ port: 0, mode: 'mask', upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9/v1' } }, secretFiles: ['s.txt'], auditFile: 'audit.jsonl' }));
  const cfg = loadConfig(cfgFile);
  assert.ok(path.isAbsolute(cfg.secretFiles[0]));
  assert.ok(path.isAbsolute(cfg.auditFile));
  const proxy = await startServer(cfg);
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/');
    const j = await res.json();
    assert.ok(!('vaultSize' in j), 'health no longer exposes vaultSize');
    assert.ok(proxy.vault.size >= 1, 'vault loaded the relative secret file');
  } finally { await proxy.close(); }
});

test('B-11: close() does not wait for an oapen SSE stream', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders?.(); res.write('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'); }); });
  const proxy = await startServer(baseCfg(mock.port, { upstreamTimeoutMs: 60000 }));
  let abort;
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: HOST, port: proxy.port, pth: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' } }, resolve);
      req.on('error', reject);
      abort = () => req.destroy();
      req.write(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }));
    });
    const t0 = Date.now();
    await Promise.race([proxy.close(), new Promise((_, rej) => setTimeout(() => rej(new Error('close hung')), 2000))]);
    assert.ok(Date.now() - t0 < 2000);
    res.destroy();
  } finally {
    try { abort?.(); } catch {}
    proxy.server.closeAllConnections?.();
    mock.server.closeAllConnections?.();
    await proxy.close();
    await new Promise(r => mock.server.close(r));
  }
});

test('S-10: oversized Content-Length is rejected 413 without reading the body', async () => {
  const mock = await startMock((req) => { req.on('data', () => {}); });
  const proxy = await startServer(baseCfg(mock.port, { maxBodyBytes: 100 }));
  const status = await new Promise((resolve, reject) => {
    const req = http.request('http://' + HOST + ':' + proxy.port + '/v1/ch' + String.fromCharCode(97) + 't/com' + String.fromCharCode(112) + 'letions', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': 100000 } }, res => resolve(res.statusCode));
    req.on('error', reject);
    req.write('{');
    setTimeout(() => { try { req.destroy(); } catch {} }, 1500);
  });
  try { assert.equal(status, 413); } finally { await stop(proxy, mock); }
});

test('S-11: audit rotates and creates 0600 files', (t) => {
  const file = auditFile();
  const a = new Audit(file, { maxByBytes: 120 });
  a.log({ dir: 'req', pad: 'x'.repeat(80) });
  a.log({ dir: 'req', pad: 'y'.repeat(80) });
  assert.ok(fs.existsSync(file + '.1'));
  assertMode(t, file, 0o600);
});

test('R-8: non-2xx JSON error restores quote secret with JSON escaping', async () => {
  const QUO = 'se"cr' + 'etQ42';
  const quoteFile = path.join(tmpDir, 'r8-' + process.pid + '.txt');
  fs.writeFileSync(quoteFile, 'QUOTED=' + QUO + '\n');
  const mock = await startMock((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { const txt = JSON.parse(b).messages[0].content; res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: txt } })); }); });
  const proxy = await startServer(baseCfg(mock.port, { secretFiles: [quoteFile] }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'use ' + QUO }] }) });
    assert.equal(res.status, 400);
    const j = await res.json();
    assert.equal(j.error.message, 'use ' + QUO);
  } finally { await stop(proxy, mock); }
});

test('R-9: invalid messages shape is 400, not 500', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); });
  const proxy = await startServer(baseCfg(mock.port));
  try {
    for (const body of ['{"messages":"x"}', '42', '{"messages":5}']) {
      const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.equal(res.status, 400);
    }
  } finally { await stop(proxy, mock); }
});

test('S-12: startServer rejects EADDRINUSE without unattributed uncaught', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.end('{}'); }); });
  const a = await startServer(baseCfg(mock.port));
  try {
    await assert.rejects(
      startServer(baseCfg(mock.port, { port: a.port })),
      (e) => e.code === 'EADDRINUSE'
    );
  } finally {
    await a.close();
    await new Promise(r => mock.server.close(r));
  }
});
