import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { startServer } from '../src/server.js';
import { loadConfig, configHashOf } from '../src/config.js';
import { probeGuard, readJsonCapped } from '../src/probe.js';
import { displayBaseURL, doctorFindings, protectedState } from '../src/doctor.js';
import { routeSummary } from '../src/overrides.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const tmp = path.join(here, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
let seq = 0;
const tmpPath = name => path.join(tmp, `${runId}-${++seq}-${name}`);

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function startMock(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, base: 'http://127.0.0.1:' + server.address().port }));
  });
}
async function stop(proxy, mock) {
  proxy.server.closeAllConnections?.();
  await proxy.close();
  mock.server.closeAllConnections?.();
  await new Promise(r => mock.server.close(r));
}
const cfgFor = (mock, extra = {}) => ({
  port: 0, mode: 'mask',
  upstreams: { anthropic: { baseURL: mock.base }, openai: { baseURL: mock.base + '/v1' } },
  secretFiles: [], auditFile: tmpPath('audit.jsonl'), ...extra,
});

test('CLI --port/--audit-file keep health.configHash equal to the file config', async (t) => {
  const port = await freePort();
  const file = tmpPath('hash-config.json');
  fs.writeFileSync(file, JSON.stringify({
    port: 65530, mode: 'mask',
    upstreams: { openai: { baseURL: 'http://127.0.0.1:1' }, anthropic: { baseURL: 'http://127.0.0.1:1' } },
    auditFile: tmpPath('file-audit.jsonl'),
  }));
  const child = spawn(process.execPath, ['src/server.js', file, '--port', String(port), '--audit-file', tmpPath('cli-audit.jsonl')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  t.after(() => { child.kill('SIGTERM'); });
  await Promise.race([
    new Promise((resolve, reject) => {
      const onData = () => { if (out.includes('listening on 127.0.0.1:')) { child.stdout.off('data', onData); resolve(); } };
      child.stdout.on('data', onData);
      child.once('exit', code => reject(new Error('server exited ' + code + ': ' + err)));
      setTimeout(() => reject(new Error('server did not start: ' + out + err)), 5000).unref();
    }),
  ]);
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.configHash, configHashOf(loadConfig(file)), 'health hash is the file hash, not the runtime override hash');
  } finally {
    child.kill('SIGTERM');
    if (child.exitCode === null) await once(child, 'exit');
  }
});

test('SSE exceeding maxResponseBytes is cut with an error frame and no DONE', async () => {
  const mock = await startMock((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let i = 0;
      const timer = setInterval(() => {
        if (i++ >= 30) { clearInterval(timer); res.end('data: [DONE]\n\n'); return; }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello '.repeat(20) } }] }) + '\n\n');
      }, 2);
      res.on('close', () => clearInterval(timer));
    });
  });
  const audit = tmpPath('sse-limit-audit.jsonl');
  const proxy = await startServer(cfgFor(mock, { maxResponseBytes: 200, auditFile: audit }), { tokenFile: tmpPath('token') });
  try {
    const res = await fetch('http://127.0.0.1:' + proxy.port + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    const text = await res.text();
    assert.match(text, /event: error/);
    assert.match(text, /response_limit/);
    assert.ok(!text.includes('[DONE]'), 'must not emit a successful terminal frame after exceeding the limit');
    const lines = fs.readFileSync(audit, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const last = lines.findLast(l => l.dir === 'egress' && l.streamed);
    assert.equal(last?.aborted, true);
    assert.equal(last?.reason, 'response_limit');
  } finally { await stop(proxy, mock); }
});

test('probe health reader is capped and treats oversized bodies as unverified', async () => {
  const big = JSON.stringify({ ok: true, guard: 'llm-guard', mode: 'mask', version: 'x', pad: 'z'.repeat(40000) });
  const res = new Response(big, { status: 200, headers: { 'content-type': 'application/json' } });
  assert.equal(await readJsonCapped(res, 1024), null);
  const small = new Response('{"ok":true}', { status: 200 });
  assert.deepEqual(await readJsonCapped(small, 1024), { ok: true });
  const mock = await startMock((req, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(big); });
  try {
    assert.equal(await probeGuard(mock.port, 'a'.repeat(64)), null);
  } finally { await new Promise(r => mock.server.close(r)); }
});

test('doctor output strips credentials and query tokens from provider baseURLs', async () => {
  const profileDir = tmpPath('profiles');
  fs.mkdirSync(path.join(profileDir, 'work'), { recursive: true });
  const passPart = 's3cr3tP' + 'assw0rd';
  const tokenPart = 'query' + 'token123';
  const badUrl = 'https://user:' + passPart + '@example.invalid/v1?token=' + tokenPart;
  fs.writeFileSync(path.join(profileDir, 'work', 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: "' + badUrl + '"',
  ].join('\n') + '\n');
  const cfgFile = tmpPath('doctor-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    port: 65530, mode: 'mask',
    upstreams: { openai: { baseURL: 'http://127.0.0.1:1' }, anthropic: { baseURL: 'http://127.0.0.1:1' } },
    auditFile: tmpPath('doctor-audit.jsonl'),
  }));
  const res = spawnSync(process.execPath, ['scripts/doctor.mjs', '--json', '--config', cfgFile, '--profiles', profileDir, '--token', tmpPath('missing-token')], { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(!res.stdout.includes(passPart), 'password from URL must not be printed');
  assert.ok(!res.stdout.includes(tokenPart), 'query token from URL must not be printed');
  assert.ok(res.stdout.includes('https://example.invalid/v1'));
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.routes[0].baseURL, 'https://example.invalid/v1');
  assert.equal(displayBaseURL('https://user:' + passPart + '@example.test/a?x=' + tokenPart + '#frag'), 'https://example.test/a');
});

test('protected status only trusts a guard route on the probed port', () => {
  const routes = routeSummary([{
    id: 'llm-pi-ai',
    config: { providers: { gw: { api: 'openai-completions', baseURL: 'http://127.0.0.1:8999/r/team/v1' } } },
  }], 8787);
  assert.equal(routes[0].guarded, true);
  assert.equal(routes[0].guardPort, 8999);
  const health = { guard: true, mode: 'mask', version: '2.7.0' };
  assert.equal(protectedState(health, routes, 8787), false);
  assert.equal(protectedState(health, routes, 8999), true);
  const findings = doctorFindings({ health, cfg: { port: 8787, mode: 'mask' }, routes, port: 8787 });
  assert.ok(findings.some(f => f.code === 'guard-port-mismatch' && f.severity === 'warn'));
  assert.equal(findings.some(f => f.code === 'unprotected'), false);
});

test('public health exposes a loopback CORS header for the DSH settings page', async () => {
  const proxy = await startServer(cfgFor({ base: 'http://127.0.0.1:1' }), { tokenFile: tmpPath('token') });
  try {
    const origin = 'http://127.0.0.1:49213';
    const header = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: proxy.port, path: '/', headers: { origin } }, res => {
        res.resume();
        res.on('end', () => resolve(res.headers['access-control-allow-origin']));
      });
      req.on('error', reject);
    });
    assert.equal(header, origin);
  } finally {
    proxy.server.closeAllConnections?.();
    await proxy.close();
  }
});

test('public health accepts the DSH desktop WebView origin and still rejects a foreign one', async () => {
  const proxy = await startServer(cfgFor({ base: 'http://127.0.0.1:1' }), { tokenFile: tmpPath('token') });
  const get = (origin) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: proxy.port, path: '/', headers: { origin } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
  try {
    const app = await get('dsh-app://app');
    assert.equal(app.status, 200);
    assert.equal(app.headers['access-control-allow-origin'], 'dsh-app://app');
    assert.equal(JSON.parse(app.body).guard, 'llm-guard');
    assert.equal((await get('http://evil.example')).status, 403);
    assert.equal((await get('dsh-app://app.evil')).status, 403);
  } finally {
    proxy.server.closeAllConnections?.();
    await proxy.close();
  }
});

test('hot reload applies safe fields, updates health hash, and refuses mode/port changes', async () => {
  const base = cfgFor({ base: 'http://127.0.0.1:1' });
  const proxy = await startServer(base, { tokenFile: tmpPath('token') });
  try {
    const before = (await (await fetch('http://127.0.0.1:' + proxy.port + '/')).json()).configHash;
    const safe = { ...base, maxBodyBytes: 1024 * 1024, allowlist: ['EXAMPLE'], upstreamTimeoutMs: 1234 };
    const applied = proxy.reload(safe);
    assert.equal(applied.ok, true);
    assert.ok(applied.applied.includes('maxBodyBytes'));
    const health = await (await fetch('http://127.0.0.1:' + proxy.port + '/')).json();
    assert.notEqual(health.configHash, before);
    assert.equal(health.mode, 'mask');
    const refusedMode = proxy.reload({ ...safe, mode: 'audit' });
    assert.equal(refusedMode.ok, false);
    assert.deepEqual(refusedMode.blockers, ['mode']);
    const refusedPort = proxy.reload({ ...safe, port: proxy.port + 1 });
    assert.equal(refusedPort.ok, false);
    assert.ok(refusedPort.blockers.includes('port'));
    const unchanged = await (await fetch('http://127.0.0.1:' + proxy.port + '/')).json();
    assert.equal(unchanged.mode, 'mask');
  } finally {
    proxy.server.closeAllConnections?.();
    await proxy.close();
  }
});
