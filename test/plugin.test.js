import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';
import { startServer } from '../src/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.join(here, '..');
const ownVersion = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });

// Minimal cordis-like ctx: effect bodies may be async and return a disposer. `logs` records what the plugin tells the operator.
function fakeCtx(logs = []) {
  const disposers = [];
  const record = level => (...args) => logs.push({ level, args });
  return {
    logs,
    logger: () => ({ info: record('info'), warn: record('warn'), error: record('error'), debug() {} }),
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
    async dispose() { while (disposers.length) await disposers.pop()(); },
  };
}

function writeConfig(name, port, extra = {}) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, JSON.stringify({
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, 'plugin-audit.jsonl'),
    ...extra,
  }));
  return file;
}

const health = async port => (await fetch(`http://127.0.0.1:${port}/`)).json();

// Stands in for a proxy that answers the health probe. closeAfterHealth frees the port so the plugin's own server can bind it; redirectTo stands in for a 302 answer.
async function fakeGuardServer(body, { closeAfterHealth = false, redirectTo = null } = {}) {
  const server = http.createServer((req, res) => {
    if (closeAfterHealth) server.close();
    if (redirectTo) {
      res.writeHead(302, { location: redirectTo });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise(resolve => server.listening ? server.close(resolve) : resolve()),
  };
}

test('plugin starts its own proxy and closes it on dispose', async () => {
  const ctx = fakeCtx();
  await apply(ctx, { configPath: writeConfig('plugin-own.json', 18787) });
  assert.equal((await health(18787)).ok, true);
  await ctx.dispose();
  await assert.rejects(fetch('http://127.0.0.1:18787/'));
});

test('plugin reuses an externally started proxy and leaves it running', async (t) => {
  const external = await startServer({
    port: 0,
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, 'plugin-audit.jsonl'),
  });
  t.after(() => external.close());
  const ctx = fakeCtx();
  await apply(ctx, { configPath: writeConfig('plugin-reuse.json', external.port) });
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('plugin fails activation on a missing config', async () => {
  await assert.rejects(apply(fakeCtx(), { configPath: path.join(tmpDir, 'plugin-missing.json') }));
});

test('does not reuse a foreign {ok:true} server and starts its own guard', async (t) => {
  const foreign = await fakeGuardServer({ ok: true, mode: 'mask', vaultSize: 0 }, { closeAfterHealth: true });
  const ctx = fakeCtx();
  t.after(async () => { await ctx.dispose(); await foreign.close(); });
  await apply(ctx, { configPath: writeConfig('plugin-foreign.json', foreign.port) });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('without the llm-guard marker')));
  assert.ok(!ctx.logs.some(l => String(l.args[0]).includes('reusing')));
  assert.equal((await health(foreign.port)).ok, true);
});

test('refuses to reuse a guard that is not in mask mode', async (t) => {
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'audit', vaultSize: 0 });
  t.after(() => external.close());
  await assert.rejects(
    apply(fakeCtx(), { configPath: writeConfig('plugin-audit-mode.json', external.port) }),
    /mode=audit/,
  );
  assert.equal((await health(external.port)).ok, true);
});

test('reuses a guard with a different version and warns about the old build', async (t) => {
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: '0.9.0', mode: 'mask', vaultSize: 0 });
  const ctx = fakeCtx();
  t.after(() => external.close());
  await apply(ctx, { configPath: writeConfig('plugin-old-version.json', external.port) });
  assert.ok(ctx.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('runs version')));
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('reuses a matching llm-guard in mask mode', async (t) => {
  const external = await fakeGuardServer({ ok: true, guard: 'llm-guard', version: ownVersion, mode: 'mask', vaultSize: 0 });
  const ctx = fakeCtx();
  t.after(() => external.close());
  await apply(ctx, { configPath: writeConfig('plugin-match.json', external.port) });
  assert.ok(ctx.logs.some(l => l.level === 'info' && String(l.args[0]).includes('reusing')));
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
});

test('logs secret-file load warnings instead of failing open silently', async (t) => {
  const missing = path.join(tmpDir, 'does-not-exist.env');
  const ctx = fakeCtx();
  t.after(() => ctx.dispose());
  await apply(ctx, { configPath: writeConfig('plugin-warnings.json', 18788, { secretFiles: [missing] }) });
  const warn = ctx.logs.find(l => l.level === 'warn' && String(l.args[0]).includes('secret file'));
  assert.ok(warn, 'expected a secret-file load warning');
  assert.equal(warn.args[1], missing);
  assert.match(String(warn.args[2]), /ENOENT/);
});

test('resolves a relative configPath against the package, not the cwd', async (t) => {
  const file = writeConfig('plugin-relative.json', 18789);
  const cwd = process.cwd();
  const ctx = fakeCtx();
  t.after(async () => { process.chdir(cwd); await ctx.dispose(); });
  process.chdir(tmpDir);
  await apply(ctx, { configPath: path.relative(packageDir, file) });
  assert.equal((await health(18789)).ok, true);
});
