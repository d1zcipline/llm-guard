import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, rowConfig, startHealthWatchdog } from '../index.js';
import { startServer } from '../src/server.js';
import { hasPosixModes } from './support/platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.join(here, '..');
const ownVersion = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
// Per-process names: two parallel runs share .tmp, and racing on one config file corrupts both (P2-9).
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;

// R4-REV-03: tests must never read/write/delete the live package `.guard-token` — a killed run would otherwise leave the
// running manual guard unauthenticated. The plugin and the guard it starts honour LLM_GUARD_TOKEN_FILE, so this whole
// file works on a per-run temp credential and the live path is untouched.
const tokenFile = path.join(tmpDir, `${runId}-guard-token`);
process.env.LLM_GUARD_TOKEN_FILE = tokenFile;
const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
function writeToken(token = TOKEN_A) { fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 }); }
function removeToken() { fs.rmSync(tokenFile, { force: true }); }
after(() => fs.rmSync(tokenFile, { force: true }));

// Ports are OS-assigned: fixed stand ports made two parallel test runs fight for them (P2-9).
async function freePort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Minimal cordis-like ctx: effect bodies may be async and return a disposer. `logs` records what the plugin tells the operator.
function fakeCtx(logs = [], { throwOn = null } = {}) {
  const disposers = [];
  const record = level => (...args) => {
    logs.push({ level, args });
    if (level === throwOn) throw new Error('exporter boom');
  };
  return {
    logs,
    logger: () => ({ info: record('info'), warn: record('warn'), error: record('error'), debug() {} }),
    get: () => undefined,
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
    async dispose() { while (disposers.length) await disposers.pop()(); },
  };
}

function writeConfig(name, port, extra = {}) {
  const file = path.join(tmpDir, `${runId}-${name}`);
  fs.writeFileSync(file, JSON.stringify({
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, `${runId}-plugin-audit.jsonl`),
    ...extra,
  }));
  return file;
}

const health = async port => (await fetch(`http://127.0.0.1:${port}/`)).json();

// Stands in for a proxy that answers the health probe. closeAfterHealth frees the port so the plugin's own server can
// bind it; redirectTo stands in for a 302 answer; a function body is re-evaluated per request (lets a test flip the
// reported mode). `token` (HMAC key) mimics contract A2: authProof only for the fresh `x-guard-challenge`; `replay`
// answers the next probe with the proof captured from the previous one (a stale-proof attack).
function proofFor(token, challenge) { return createHmac('sha256', token).update(challenge).digest('hex'); }
async function fakeGuardServer(body, { closeAfterHealth = false, redirectTo = null, token = null } = {}) {
  const hits = [];
  const challenges = [];
  const sentHeaders = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    challenges.push(req.headers['x-guard-challenge']);
    sentHeaders.push({ ...req.headers });
    if (closeAfterHealth) server.close();
    if (redirectTo) {
      res.writeHead(302, { location: redirectTo });
      return res.end();
    }
    const challenge = req.headers['x-guard-challenge'];
    const key = typeof token === 'function' ? token() : token;
    const payload = { ...(typeof body === 'function' ? body() : body) };
    if (key !== null && typeof challenge === 'string' && /^[0-9a-f]{1,64}$/.test(challenge)) payload.authProof = proofFor(key, challenge);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    hits,
    challenges,
    sentHeaders,
    close: () => new Promise(resolve => server.listening ? server.close(resolve) : resolve()),
  };
}

test('plugin starts its own proxy and closes it on dispose', async () => {
  writeToken();
  const ctx = fakeCtx();
  const port = await freePort();
  await apply(ctx, { configPath: writeConfig('plugin-own.json', port) });
  assert.equal((await health(port)).ok, true);
  await ctx.dispose();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});
// R4-REV-03: the isolation seam is part of the supported plugin surface, not test-only magic — the guard the plugin
// starts must create/use LLM_GUARD_TOKEN_FILE instead of the live package credential.
test('honours LLM_GUARD_TOKEN_FILE for its own proxy instead of the live .guard-token (R4-REV-03)', async (t) => {
  removeToken();
  const ctx = fakeCtx();
  const port = await freePort();
  t.after(async () => { await ctx.dispose(); removeToken(); });
  await apply(ctx, { configPath: writeConfig('plugin-env-token.json', port) });
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.match(token, /^[0-9a-f]{64}$/, 'the guard created its token at the isolated path');
  const challenge = 'd'.repeat(32);
  const body = await (await fetch(`http://127.0.0.1:${port}/`, { headers: { 'x-guard-challenge': challenge } })).json();
  assert.equal(body.authProof, createHmac('sha256', token).update(challenge).digest('hex'));
});

test('plugin reuses an externally started proxy and leaves it running', async (t) => {
  writeToken();
  const external = await startServer({
    port: 0,
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, 'plugin-audit.jsonl'),
  }, { tokenFile });
  t.after(() => external.close());
  const ctx = fakeCtx();
  await apply(ctx, { configPath: writeConfig('plugin-reuse.json', external.port) });
  assert.ok(ctx.logs.some(l => String(l.args[0]).includes('challenge-response verified')));
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('plugin fails activation on a missing config', async () => {
  await assert.rejects(apply(fakeCtx(), { configPath: path.join(tmpDir, 'plugin-missing.json') }));
});

test('does not reuse a foreign {ok:true} server and starts its own guard', async (t) => {
  writeToken();
  const foreign = await fakeGuardServer({ ok: true, mode: 'mask' }, { closeAfterHealth: true });
  const ctx = fakeCtx();
  t.after(async () => { await ctx.dispose(); await foreign.close(); });
  await apply(ctx, { configPath: writeConfig('plugin-foreign.json', foreign.port) });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('without')));
  assert.ok(!ctx.logs.some(l => String(l.args[0]).includes('reusing')));
  assert.equal((await health(foreign.port)).ok, true);
});

test('refuses to reuse a guard that is not in mask mode', async (t) => {
  writeToken();
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'audit' }, { token: TOKEN_A });
  t.after(() => external.close());
  await assert.rejects(
    apply(fakeCtx(), { configPath: writeConfig('plugin-audit-mode.json', external.port) }),
    /mode=audit/,
  );
  assert.equal((await health(external.port)).ok, true);
});

test('reuses an authenticated guard with a different version and warns about the old build', async (t) => {
  writeToken();
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: '0.9.0', mode: 'mask' }, { token: TOKEN_A });
  const ctx = fakeCtx();
  t.after(() => external.close());
  await apply(ctx, { configPath: writeConfig('plugin-old-version.json', external.port) });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('runs version')));
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('reuses a guard that proves the token with a fresh challenge-response', async (t) => {
  writeToken();
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask' }, { token: TOKEN_A });
  const ctx = fakeCtx();
  t.after(() => external.close());
  await apply(ctx, { configPath: writeConfig('plugin-match.json', external.port) });
  assert.ok(ctx.logs.some(l => l.level === 'info' && String(l.args[0]).includes('reusing')));
  assert.match(String(external.challenges[0]), /^[0-9a-f]{32}$/, 'the probe sends a fresh 16-byte hex nonce');
  assert.ok(external.sentHeaders.every(h => h['x-guard-token'] === undefined), 'the token itself never crosses the socket');
  assert.ok(external.sentHeaders.every(h => h['x-guard-challenge'] !== undefined));
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('logs secret-file load warnings instead of failing open silently', async (t) => {
  writeToken();
  const missing = path.join(tmpDir, 'does-not-exist.env');
  const ctx = fakeCtx();
  t.after(() => ctx.dispose());
  const port = await freePort();
  await apply(ctx, { configPath: writeConfig('plugin-warnings.json', port, { secretFiles: [missing] }) });
  const warn = ctx.logs.find(l => l.level === 'warn' && String(l.args[0]).includes('secret file'));
  assert.ok(warn, 'expected a secret-file load warning');
  assert.equal(warn.args[1], missing);
  assert.match(String(warn.args[2]), /ENOENT/);
});

test('resolves a relative configPath against the package, not the cwd', async (t) => {
  writeToken();
  const port = await freePort();
  const file = writeConfig('plugin-relative.json', port);
  const cwd = process.cwd();
  const ctx = fakeCtx();
  t.after(async () => { process.chdir(cwd); await ctx.dispose(); });
  process.chdir(tmpDir);
  await apply(ctx, { configPath: path.relative(packageDir, file) });
  assert.equal((await health(port)).ok, true);
});

// Regression: two parallel runs used to collide on fixed stand ports; ports are now OS-assigned (P2-9).
test('fails closed with EADDRINUSE when a foreign {ok:true} server owns the port', async (t) => {
  writeToken();
  const foreign = await fakeGuardServer({ ok: true, mode: 'mask' });
  t.after(() => foreign.close());
  await assert.rejects(
    apply(fakeCtx(), { configPath: writeConfig('plugin-eaddrinuse.json', foreign.port) }),
    /EADDRINUSE/,
  );
  assert.equal((await health(foreign.port)).ok, true);
});

// Regression P-4: redirect:'error' must keep the probe local and the plugin must still start its own guard.
test('does not follow a health redirect and binds its own guard', async (t) => {
  writeToken();
  const target = await fakeGuardServer({ ok: true });
  const redirect = await fakeGuardServer(null, { redirectTo: `http://127.0.0.1:${target.port}/`, closeAfterHealth: true });
  const ctx = fakeCtx();
  t.after(async () => { await ctx.dispose(); await target.close(); await redirect.close(); });
  await apply(ctx, { configPath: writeConfig('plugin-redirect.json', redirect.port) });
  assert.equal(target.hits.length, 0, 'redirect target must not receive the health fetch');
  assert.equal((await health(redirect.port)).ok, true);
});

// Regression P2-1: cfg.mode and health.mode must agree in both directions, otherwise audit becomes mask or vice versa.
test('reuses an audit-mode guard when the plugin config asks for audit', async (t) => {
  writeToken();
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'audit' }, { token: TOKEN_A });
  const ctx = fakeCtx();
  t.after(async () => { await ctx.dispose(); await external.close(); });
  await apply(ctx, { configPath: writeConfig('plugin-audit-reuse.json', external.port, { mode: 'audit' }) });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('NOT masked')));
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('refuses to reuse a mask-mode guard when the plugin config asks for audit', async (t) => {
  writeToken();
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask' }, { token: TOKEN_A });
  t.after(() => external.close());
  await assert.rejects(
    apply(fakeCtx(), { configPath: writeConfig('plugin-mask-vs-audit.json', external.port, { mode: 'audit' }) }),
    /mode=mask/,
  );
});

// Regression P2-2: a loaded file with skipped lines is not a "not loaded" file; the operator needs the counters.
test('reports secret-file skip counters instead of failing the message', async (t) => {
  writeToken();
  const file = path.join(tmpDir, `${runId}-skips.env`);
  fs.writeFileSync(file, 'SHORT1=x\nLONG1=dummy-value-12345 # note\n');
  const ctx = fakeCtx();
  t.after(() => ctx.dispose());
  const port = await freePort();
  await apply(ctx, { configPath: writeConfig('plugin-skips.json', port, { secretFiles: [file] }) });
  const warn = ctx.logs.find(l => l.level === 'warn' && String(l.args[0]).includes('loaded with skipped values'));
  assert.ok(warn, 'expected the skip counters warning');
  assert.equal(warn.args[1], file);
  assert.equal(warn.args[2], 1);
  assert.equal(warn.args[3], 1);
  assert.equal(warn.args[4], 0);
  assert.match(String(warn.args[0]), /too-long/);
  assert.ok(!ctx.logs.some(l => String(l.args[0]).includes('not loaded')));
});

// Regression P2-3: a single probe without retry made two simultaneous activations end in EADDRINUSE.
test('two concurrent activations share one guard instead of one failing with EADDRINUSE', async () => {
  writeToken();
  const port = await freePort();
  const configPath = writeConfig('plugin-concurrent.json', port);
  const first = fakeCtx();
  const second = fakeCtx();
  await Promise.all([apply(first, { configPath }), apply(second, { configPath })]);
  assert.equal((await health(port)).ok, true);
  await first.dispose();
  await second.dispose();
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});

// Regression P2-4: the marker is a shape check; a valid-looking health without the token proof is a foreign service.
test('does not reuse a server whose health marker is incomplete', async (t) => {
  writeToken();
  const imitator = await fakeGuardServer({ ok: true, guard: 'llm-guard', mode: 'mask' }, { closeAfterHealth: true });
  const ctx = fakeCtx();
  t.after(async () => { await ctx.dispose(); await imitator.close(); });
  await apply(ctx, { configPath: writeConfig('plugin-marker.json', imitator.port) });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('without a valid llm-guard health marker')));
  assert.ok(!ctx.logs.some(l => String(l.args[0]).includes('reusing')));
});

// Regression P2-6: JSON.parse errors quote the first input bytes, which can be a secret fragment of a mistyped configPath.
test('does not leak config file contents into a JSON parse error', async () => {
  const file = path.join(tmpDir, `${runId}-bad.json`);
  fs.writeFileSync(file, 'TOPSECRET_TOKEN_9f3a = not json');
  await assert.rejects(apply(fakeCtx(), { configPath: file }), err => {
    assert.match(err.message, /invalid JSON/);
    assert.ok(!err.message.includes('TOPSECRET'), 'error must not quote the file');
    return true;
  });
});

test('permission errors reading config are not reported as invalid JSON', {
  skip: !hasPosixModes || process.getuid?.() === 0 ? 'requires POSIX permissions as a non-root user' : false,
}, async () => {
  const file = path.join(tmpDir, `${runId}-json-permission.json`);
  fs.writeFileSync(file, '{ "port": 8787 }');
  fs.chmodSync(file, 0o000);
  try {
    await assert.rejects(apply(fakeCtx(), { configPath: file }), err => {
      assert.equal(err.code, 'EACCES');
      assert.ok(!/invalid JSON/i.test(err.message), 'a permission error must not be relabelled as invalid JSON');
      assert.match(err.message, /EACCES|permission denied/i);
      return true;
    });
  } finally {
    fs.chmodSync(file, 0o600);
    fs.rmSync(file, { force: true });
  }
});

// Regression P2-8: a throwing log exporter used to leave a listening server that no lifecycle owned.
test('closes the listener when logging throws right after start (no phantom guard)', async () => {
  writeToken();
  const port = await freePort();
  const ctx = fakeCtx([], { throwOn: 'info' });
  await assert.rejects(apply(ctx, { configPath: writeConfig('plugin-phantom.json', port) }), /exporter boom/);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});

// Regression P2-10: row config may be null and unknown row keys are ignored silently without the helper.
test('treats a null row config as empty and warns about ignored keys', () => {
  assert.deepEqual(rowConfig(null, { warn() {} }), {});
  const warns = [];
  const row = rowConfig({ configPath: '/tmp/x.json', mode: 'audit' }, { warn: (...args) => warns.push(args) });
  assert.deepEqual(row, { configPath: '/tmp/x.json', mode: 'audit' });
  assert.equal(warns.length, 1);
  assert.match(String(warns[0][0]), /is ignored/);
});

test('warns about ignored row-config keys and still uses configPath', async (t) => {
  writeToken();
  const port = await freePort();
  const ctx = fakeCtx();
  t.after(() => ctx.dispose());
  await apply(ctx, { configPath: writeConfig('plugin-row.json', port), port: 1 });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('is ignored')));
  assert.equal((await health(port)).ok, true);
});

// Regression P2-14: port 0 is unreachable for the baseURL override, so the plugin refuses it.
test('rejects port 0 because the baseURL override cannot reach an ephemeral port', async () => {
  await assert.rejects(apply(fakeCtx(), { configPath: writeConfig('plugin-port0.json', 0) }), /port 0/);
});

// Regression P2-15: a reused guard is checked only at activation; the watchdog must notice death/mode change and warn once.
test('watchdog warns once when a reused guard changes mode and stops on dispose', async (t) => {
  writeToken();
  let mode = 'mask';
  const external = await fakeGuardServer(() => ({ ok: true, guard: 'llm-guard', version: ownVersion, mode }), { token: TOKEN_A });
  const warns = [];
  const stop = startHealthWatchdog(external.port, { mode: 'mask', logger: { warn: (...args) => warns.push(args) }, intervalMs: 15, token: TOKEN_A });
  t.after(async () => { stop(); await external.close(); });
  mode = 'audit';
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(warns.length, 1);
  stop();
  mode = 'mask';
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(warns.length, 1);
});

// Round 4 / P2-4: a real guard must prove possession of .guard-token; a valid marker without it is not reused.
// Contract A2: a squatter that owns the port may copy the marker and even a static authProof, but it cannot answer the
// fresh challenge without the 0600 token file.
test('does not reuse a marker squatter that cannot answer the challenge (static authProof)', async (t) => {
  writeToken(TOKEN_A);
  const staleProof = createHmac('sha256', TOKEN_A).update('0'.repeat(32)).digest('hex');
  const imitator = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask', authProof: staleProof });
  t.after(() => imitator.close());
  const ctx = fakeCtx();
  await assert.rejects(apply(ctx, { configPath: writeConfig('plugin-squatter.json', imitator.port) }), /EADDRINUSE/);
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('failed the challenge-response proof')));
  assert.ok(!ctx.logs.some(l => String(l.args[0]).includes('reusing')));
});

// A captured proof is bound to one nonce: replaying it for the next probe must not authenticate.
test('rejects a replayed proof from an earlier challenge', async (t) => {
  writeToken(TOKEN_A);
  const replay = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask', authProof: createHmac('sha256', TOKEN_A).update('f'.repeat(32)).digest('hex') });
  t.after(() => replay.close());
  await assert.rejects(
    apply(fakeCtx(), { configPath: writeConfig('plugin-replay.json', replay.port) }),
    /EADDRINUSE/,
  );
});

test('fails closed when .guard-token is missing instead of reusing an unauthenticated guard', async (t) => {
  removeToken();
  const imitator = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask' }, { token: TOKEN_A });
  t.after(() => imitator.close());
  const ctx = fakeCtx();
  await assert.rejects(apply(ctx, { configPath: writeConfig('plugin-no-token.json', imitator.port) }), /EADDRINUSE/);
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('no readable guard token file')));
  assert.ok(!ctx.logs.some(l => String(l.args[0]).includes('reusing')));
});

test('does not reuse a pre-2.2.0 manual instance that has no token support', async (t) => {
  writeToken();
  const old = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: '2.1.0', mode: 'mask' });
  const ctx = fakeCtx();
  t.after(() => old.close());
  await assert.rejects(apply(ctx, { configPath: writeConfig('plugin-old-manual.json', old.port) }), /EADDRINUSE/);
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('older than 2.2.0')));
});

// The watchdog must notice that the reused port is now answered by a process without the token (restart/substitution).
test('watchdog warns when the reused instance stops authenticating', async (t) => {
  writeToken(TOKEN_A);
  let expected = TOKEN_A;
  const external = await fakeGuardServer(() => ({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask' }), { token: () => expected });
  const warns = [];
  const stop = startHealthWatchdog(external.port, { mode: 'mask', logger: { warn: (...args) => warns.push(args) }, intervalMs: 15, token: TOKEN_A });
  t.after(async () => { stop(); await external.close(); });
  expected = TOKEN_B;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(warns.length, 1);
});

// Watchdog must also use a fresh nonce: two ticks cannot reuse one challenge/proof pair.
test('watchdog sends a fresh challenge on every tick', async (t) => {
  writeToken(TOKEN_A);
  const external = await fakeGuardServer(() => ({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask' }), { token: TOKEN_A });
  const warns = [];
  const stop = startHealthWatchdog(external.port, { mode: 'mask', logger: { warn: (...args) => warns.push(args) }, intervalMs: 15, token: TOKEN_A });
  t.after(async () => { stop(); await external.close(); });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.ok(external.challenges.length >= 2, 'watchdog re-probes');
  assert.equal(new Set(external.challenges).size, external.challenges.length, 'every watchdog probe has a unique nonce');
  assert.equal(warns.length, 0, 'valid proofs keep the watchdog quiet');
});

// DSH applies no version gate of its own: an engines.dsh range made the next DSH release refuse the plugin, and a
// @deepseek-ai peer dependency would pin DSH internals to this build.
test('package.json carries no DSH version gate', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.dsh, undefined, 'engines.dsh must be removed');
  assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/')), []);
});

// Hermetic DSH_HOME: the report must stay valid when no profiles exist, so a machine without ~/.dsh cannot fail it.
test('dsh-check --json reports a valid clean report without profiles', () => {
  const env = { ...process.env, DSH_HOME: path.join(tmpDir, `${runId}-no-dsh-home`) };
  delete env.DSH_INSTALL_DIR;
  const out = execFileSync(process.execPath, ['scripts/dsh-check.mjs', '--json'], { cwd: packageDir, encoding: 'utf8', env });
  const report = JSON.parse(out);
  assert.equal(report.ok, true);
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0, 'checks is a non-empty array');
  assert.ok(report.checks.every(check => typeof check.name === 'string' && typeof check.status === 'string'));
  assert.deepEqual(report.profiles, []);
});

test('dsh-check finds an account baseURL nested under an insert list', () => {
  const home = path.join(tmpDir, `${runId}-nested-account`);
  const profile = path.join(home, 'profiles', 'p1');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '- insert:\n    - id: llm-deepseek-account\n      config:\n        baseURL: https://api.deepseek.com\n');
  const res = spawnSync(process.execPath, ['scripts/dsh-check.mjs', '--json'], { cwd: packageDir, encoding: 'utf8', env: { ...process.env, DSH_HOME: home } });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.profiles[0].accountBaseURL, true);
});
