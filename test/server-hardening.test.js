import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { normalizeConfig } from '../src/config.js';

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
    assert.deepEqual(await h.json(), { ok: true, mode: 'mask', vaultSize: 0 });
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
