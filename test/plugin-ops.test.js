import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, initConfig, routeSummary, doctorFindings, guardStatus } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.join(here, '..');
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;

function fakeCtx() {
  const disposers = [];
  return {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
    async dispose() { while (disposers.length) await disposers.pop()(); },
  };
}

test('initConfig creates the config from the example with 0600', () => {
  const target = path.join(tmpDir, `${runId}-init.json`);
  const res = initConfig(target);
  assert.equal(res.created, true);
  assert.equal(res.path, target);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(packageDir, 'config.example.json'), 'utf8'));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  fs.rmSync(target, { force: true });
});

test('initConfig never overwrites an existing config', () => {
  const target = path.join(tmpDir, `${runId}-init-exists.json`);
  fs.writeFileSync(target, '{"sentinel":true}');
  const res = initConfig(target);
  assert.equal(res.created, false);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"sentinel":true}');
  fs.rmSync(target, { force: true });
});

test('missing config fails activation with an actionable recipe, not a raw ENOENT', async () => {
  const missing = path.join(tmpDir, `${runId}-missing.json`);
  await assert.rejects(apply(fakeCtx(), { configPath: missing }), err => {
    assert.match(err.message, /config file not found/);
    assert.ok(err.message.includes(missing));
    assert.match(err.message, /config\.example\.json/);
    assert.ok(!/ENOENT/.test(err.message), 'the raw fs code is replaced by the recipe');
    return true;
  });
});

const PORT = 8787;
const ROOT = `http://127.0.0.1:${PORT}`;
const configs = [
  { id: 'llm-deepseek', config: { baseURL: ROOT, apiKeyEnv: 'DEEPSEEK_API_KEY' } },
  { id: 'llm-pi-ai', config: { providers: { gw: { api: 'openai-completions', baseURL: `${ROOT}/v1` }, direct: { baseURL: 'https://api.example.com/v1' } } } },
  { id: 'unrelated', config: { baseURL: ROOT } },
];

test('routeSummary marks only guard-pointing provider routes as guarded', () => {
  const routes = routeSummary(configs, PORT);
  assert.deepEqual(routes.map(r => [r.route, r.guarded]), [
    ['llm-deepseek', true],
    ['llm-pi-ai:gw', true],
    ['llm-pi-ai:direct', false],
  ]);
  assert.deepEqual(routeSummary(null, PORT), []);
  assert.deepEqual(routeSummary([{ id: 'llm-deepseek', config: {} }], PORT), [{ route: 'llm-deepseek', baseURL: null, guarded: false }]);
});

test('doctor: config error and foreign port are errors with remedies', () => {
  const f = doctorFindings({ health: null, cfg: { port: PORT }, routes: [], configError: 'config file not found: x' });
  assert.equal(f[0].code, 'config');
  const foreign = doctorFindings({ health: { foreign: 'unauthenticated' }, cfg: { port: PORT }, routes: [] });
  assert.equal(foreign[0].code, 'foreign-port');
  assert.ok(foreign[0].remedy);
});

test('doctor: overrides without a running guard is the fail-closed error', () => {
  const f = doctorFindings({ health: null, cfg: { port: PORT }, routes: routeSummary(configs, PORT) });
  assert.equal(f[0].severity, 'error');
  assert.equal(f[0].code, 'fail-closed');
  assert.match(f[0].message, /2 route/);
});

test('doctor: stopped guard without overrides is informational, not an error', () => {
  const f = doctorFindings({ health: null, cfg: { port: PORT }, routes: [] });
  assert.equal(f[0].severity, 'info');
  assert.equal(f[0].code, 'stopped');
});

test('doctor: running guard without overrides warns that traffic is unprotected', () => {
  const f = doctorFindings({ health: { guard: true, mode: 'mask', version: '2.2.0' }, cfg: { port: PORT, mode: 'mask' }, routes: [] });
  assert.equal(f[0].code, 'unprotected');
  assert.match(f[0].remedy, /Base URL/);
});

test('doctor: audit mode and mode mismatch are surfaced', () => {
  const audit = doctorFindings({ health: { guard: true, mode: 'audit', version: '2.2.0' }, cfg: { port: PORT, mode: 'audit' }, routes: routeSummary(configs, PORT) });
  assert.ok(audit.some(x => x.code === 'audit-mode'));
  const mismatch = doctorFindings({ health: { guard: true, mode: 'audit', version: '2.2.0' }, cfg: { port: PORT, mode: 'mask' }, routes: routeSummary(configs, PORT) });
  assert.ok(mismatch.some(x => x.code === 'mode-mismatch' && x.severity === 'error'));
});

test('doctor: healthy guarded mask setup has no findings', () => {
  const f = doctorFindings({ health: { guard: true, mode: 'mask', version: '2.2.0' }, cfg: { port: PORT, mode: 'mask' }, routes: routeSummary(configs, PORT) });
  assert.deepEqual(f, []);
});

// Minimal authenticated health stand for guardStatus (same challenge-response contract as plugin.test.js).
async function fakeHealth(body, token) {
  const server = http.createServer((req, res) => {
    const challenge = req.headers['x-guard-challenge'];
    const payload = { ...body };
    if (token && typeof challenge === 'string') payload.authProof = createHmac('sha256', token).update(challenge).digest('hex');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, close: () => new Promise(r => server.close(r)) };
}

test('guardStatus reports a verified guard and its guarded routes', async (t) => {
  const token = 'c'.repeat(64);
  const stand = await fakeHealth({ ok: true, guard: 'llm-guard', mode: 'mask', version: '2.2.0' }, token);
  t.after(() => stand.close());
  const status = await guardStatus({ port: stand.port, token, configs: [{ id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${stand.port}` } }] });
  assert.equal(status.health.guard, true);
  assert.equal(status.health.mode, 'mask');
  assert.equal(status.routes[0].guarded, true);
});

test('guardStatus on a dead port yields null health and the fail-closed diagnosis', async () => {
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  await new Promise(r => server.close(r));
  const status = await guardStatus({ port, token: 'c'.repeat(64), configs: [{ id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${port}` } }] });
  assert.equal(status.health, null);
  const f = doctorFindings({ health: status.health, cfg: { port }, routes: status.routes });
  assert.equal(f[0].code, 'fail-closed');
});
