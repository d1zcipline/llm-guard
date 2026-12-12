import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, initConfig, routeSummary, doctorFindings, guardStatus, guardToolDefinition, Config, configPathOf } from '../index.js';
import { overridePlan, accountRoutes, isAccountRoute, applyOverrides, removeOverrides } from '../src/overrides.js';
import { assertMode } from './support/platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.join(here, '..');
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;

function fakeCtx(services = {}) {
  const disposers = [];
  return {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    get: name => services[name],
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
    async dispose() { while (disposers.length) await disposers.pop()(); },
  };
}

// Stage-3 tests start real proxies: isolate the runtime credential like plugin.test.js (R4-REV-03).
const tokenFile = path.join(tmpDir, `${runId}-ops-token`);
process.env.LLM_GUARD_TOKEN_FILE = tokenFile;
after(() => fs.rmSync(tokenFile, { force: true }));

async function freePort() {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function writeOpsConfig(name, port, extra = {}) {
  const file = path.join(tmpDir, `${runId}-${name}`);
  fs.writeFileSync(file, JSON.stringify({
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, `${runId}-ops-audit.jsonl`),
    ...extra,
  }));
  return file;
}

test('initConfig creates the config from the example with 0600', (t) => {
  const target = path.join(tmpDir, `${runId}-init.json`);
  const res = initConfig(target);
  assert.equal(res.created, true);
  assert.equal(res.path, target);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(packageDir, 'config.example.json'), 'utf8'));
  assertMode(t, target, 0o600);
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

test('routeSummary accepts a named /r/ guard route on any port', () => {
  const named = [{
    id: 'llm-pi-ai',
    config: { providers: {
      ds: { api: 'openai-completions', baseURL: 'http://127.0.0.1:8788/r/deepseek/v1' },
      other: { api: 'openai-completions', baseURL: 'http://127.0.0.1:8788/v1' },
    } },
  }];
  assert.deepEqual(routeSummary(named, PORT).map(r => [r.route, r.guarded]), [
    ['llm-pi-ai:ds', true],
    ['llm-pi-ai:other', false],
  ]);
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

test('llm_guard tool: init-config creates and never overwrites', async () => {
  const target = path.join(tmpDir, `${runId}-tool-init.json`);
  const tool = guardToolDefinition({ configPath: target, readConfigs: () => null, tokenFile });
  const first = await tool.execute({ action: 'init-config' });
  assert.equal(first.created, true);
  assert.ok(first.nextSteps.length >= 2);
  const second = await tool.execute({ action: 'init-config' });
  assert.equal(second.created, false);
  fs.rmSync(target, { force: true });
});

test('llm_guard tool: status and doctor against a verified guard', async (t) => {
  const token = 'd'.repeat(64);
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const stand = await fakeHealth({ ok: true, guard: 'llm-guard', mode: 'mask', version: '2.2.0' }, token);
  t.after(() => stand.close());
  const cfgFile = writeOpsConfig('tool-status.json', stand.port);
  const tool = guardToolDefinition({ configPath: cfgFile, readConfigs: () => [{ id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${stand.port}` } }], tokenFile });
  const status = await tool.execute({ action: 'status' });
  assert.equal(status.health.guard, true);
  assert.equal(status.routes[0].guarded, true);
  assert.equal(status.configError, null);
  const doctor = await tool.execute({ action: 'doctor' });
  assert.deepEqual(doctor.findings, []);
});

test('llm_guard tool: doctor reports the config error with a recipe', async () => {
  const tool = guardToolDefinition({ configPath: path.join(tmpDir, `${runId}-nope.json`), readConfigs: () => null, tokenFile });
  const res = await tool.execute({ action: 'doctor' });
  assert.match(res.configError, /config file not found/);
  assert.ok(res.findings.some(f => f.code === 'config' && f.severity === 'error'));
});

test('llm_guard tool: render emits compact JSON text', () => {
  const tool = guardToolDefinition({ configPath: null, readConfigs: () => null, tokenFile });
  assert.deepEqual(tool.output.render({}, { a: 1 }), [{ type: 'text', text: '{"a":1}' }]);
});

test('apply registers the skill and tool, and dispose removes both', async () => {
  fs.writeFileSync(tokenFile, 'e'.repeat(64) + '\n', { mode: 0o600 });
  const registered = { skills: [], tools: [] };
  const services = {
    skills: { register: s => { registered.skills.push(s); return () => { registered.skills.pop(); }; } },
    tools: { register: d => { registered.tools.push(d); return () => { registered.tools.pop(); }; } },
  };
  const ctx = fakeCtx(services);
  const port = await freePort();
  await apply(ctx, { configPath: writeOpsConfig('tool-reg.json', port) });
  assert.equal(registered.skills[0].name, 'llm-guard-setup');
  assert.ok(registered.skills[0].content.includes('## Процедура'));
  assert.equal(registered.skills[0].invocation.modelInvocable, true);
  assert.equal(registered.skills[0].source, 'runtime', 'load-time validation requires a string source');
  assert.equal(registered.tools[0].name, 'llm_guard');
  await ctx.dispose();
  assert.equal(registered.skills.length, 0);
  assert.equal(registered.tools.length, 0);
});

test('apply stays proxy-only when skills/tools services are absent', async () => {
  fs.writeFileSync(tokenFile, 'e'.repeat(64) + '\n', { mode: 0o600 });
  const ctx = fakeCtx();
  const port = await freePort();
  await apply(ctx, { configPath: writeOpsConfig('tool-nosvc.json', port) });
  await ctx.dispose();
});

// --- stage 4: override automation through a mock config editor ---
function mockEditor(rows) {
  const edits = [];
  return {
    edits,
    entries: () => Object.keys(rows).map(id => ({ options: { id, name: id, config: rows[id].config } })),
    configuration: () => Object.keys(rows).map(id => ({ entry: { options: { id, config: rows[id].config } }, inherited: rows[id].inherited ?? {}, override: rows[id].override ?? {} })),
    async edit(entry, change) {
      const r = rows[entry.options.id];
      if (r.failEdit) throw new Error('higher layer overrides this entry');
      const next = change(structuredClone(r.config ?? {}), structuredClone(r.inherited ?? {}));
      r.config = next;
      r.override = next;
      edits.push({ id: entry.options.id, next });
    },
  };
}
const configsOf = editor => editor.configuration().map(c => ({ id: c.entry.options.id, config: c.entry.options.config, override: c.override }));

function overrideRows() {
  return {
    'llm-deepseek': { config: { baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' }, override: { baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY' } },
    'llm-pi-ai': {
      config: { providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'm' }] }, anth: { api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic' }, noapi: { baseURL: 'https://x.example' }, guarded: { api: 'openai-completions', baseURL: `${ROOT}/v1` } } },
      override: { providers: { gw: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'm' }] }, anth: { api: 'anthropic-messages', baseURL: 'https://api.deepseek.com/anthropic' }, noapi: { baseURL: 'https://x.example' }, guarded: { api: 'openai-completions', baseURL: `${ROOT}/v1` } } },
    },
  };
}

test('overridePlan picks configurable routes, skips guarded and unknown protocols', () => {
  const rows = overrideRows();
  const editor = mockEditor(rows);
  const plan = overridePlan(configsOf(editor), PORT);
  const byRoute = Object.fromEntries(plan.map(p => [p.route, p]));
  assert.equal(byRoute['llm-deepseek'].url, ROOT);
  assert.equal(byRoute['llm-deepseek'].own, true);
  assert.equal(byRoute['llm-pi-ai:gw'].url, `${ROOT}/v1`);
  assert.equal(byRoute['llm-pi-ai:anth'].url, ROOT);
  assert.match(byRoute['llm-pi-ai:noapi'].skip, /api/);
  assert.match(byRoute['llm-pi-ai:guarded'].skip, /guarded/);
  const filtered = overridePlan(configsOf(editor), PORT, ['llm-pi-ai:gw']);
  assert.deepEqual(filtered.map(p => p.route), ['llm-pi-ai:gw']);
});

test('overridePlan skips named routes and refuses mixed hosts inside one protocol', () => {
  const named = [{
    id: 'llm-pi-ai',
    config: { providers: { ds: { api: 'openai-completions', baseURL: 'http://127.0.0.1:8788/r/deepseek/v1' } } },
    override: {},
  }];
  assert.match(overridePlan(named, PORT)[0].skip, /guarded/);

  const mixed = [{
    id: 'llm-pi-ai',
    config: { providers: {
      a: { api: 'openai-completions', baseURL: 'https://a.example/v1' },
      b: { api: 'openai-completions', baseURL: 'https://b.example/v1' },
    } },
    override: {},
  }];
  const plan = overridePlan(mixed, PORT);
  assert.equal(plan.length, 2);
  for (const p of plan) assert.match(p.skip, /different hosts/);
  assert.equal(plan.filter(p => !p.skip).length, 0, 'no provider may be routed through a shared upstream');
});

test('overridePlan always skips the DeepSeek Account route, even when requested', () => {
  const rows = [{ id: 'llm-deepseek-account', config: { baseURL: 'https://api.deepseek.com' }, override: {} }];
  const skip = { route: 'llm-deepseek-account', skip: 'account route is never proxied' };
  assert.deepEqual(overridePlan(rows, PORT), [skip]);
  assert.deepEqual(overridePlan(rows, PORT, ['llm-deepseek-account']), [skip]);
});

test('accountRoutes finds only Account rows with a non-empty baseURL', () => {
  const routes = accountRoutes([
    { id: 'llm-deepseek-account', config: { baseURL: 'https://account.deepseek.com' } },
    { id: 'deepseek-account', config: { baseURL: '' } },
    { id: 'llm-deepseek', config: { baseURL: ROOT } },
  ]);
  assert.deepEqual(routes, [{ route: 'llm-deepseek-account', baseURL: 'https://account.deepseek.com' }]);
  assert.equal(isAccountRoute('llm-deepseek-account'), true);
  assert.equal(isAccountRoute('llm-deepseek'), false);
  assert.deepEqual(accountRoutes(null), []);
});

test('applyOverrides keeps the original previous across a guard port change', async () => {
  const rows = { 'llm-deepseek': { config: { baseURL: 'https://api.deepseek.com' }, override: { baseURL: 'https://api.deepseek.com' } } };
  const editor = mockEditor(rows);
  const stateFile = path.join(tmpDir, `${runId}-ov-port.json`);
  await applyOverrides({ editor, configs: configsOf(editor), port: 8787, stateFile });
  assert.equal(rows['llm-deepseek'].config.baseURL, 'http://127.0.0.1:8787');
  await applyOverrides({ editor, configs: configsOf(editor), port: 9000, stateFile });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8'))['llm-deepseek'].previous, 'https://api.deepseek.com');
  await removeOverrides({ editor, stateFile });
  assert.equal(rows['llm-deepseek'].config.baseURL, 'https://api.deepseek.com');
  fs.rmSync(stateFile, { force: true });
});

test('applyOverrides preserves unrelated fields, saves state, and is idempotent', async (t) => {
  const rows = overrideRows();
  const editor = mockEditor(rows);
  const stateFile = path.join(tmpDir, `${runId}-ov-state.json`);
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile });
  assert.deepEqual(res.applied, ['llm-deepseek', 'llm-pi-ai:gw', 'llm-pi-ai:anth']);
  assert.equal(rows['llm-deepseek'].config.baseURL, ROOT);
  assert.equal(rows['llm-deepseek'].config.apiKeyEnv, 'DEEPSEEK_API_KEY');
  assert.equal(rows['llm-pi-ai'].config.providers.gw.baseURL, `${ROOT}/v1`);
  assert.deepEqual(rows['llm-pi-ai'].config.providers.gw.models, [{ id: 'm' }]);
  assertMode(t, stateFile, 0o600, 'override state is not world-readable');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state['llm-deepseek'].previous, 'https://api.deepseek.com');
  assert.equal(state['llm-pi-ai:gw'].own, true);
  const again = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile });
  assert.deepEqual(again.applied, []);
  assert.equal(again.skipped.length, 5);
  fs.rmSync(stateFile, { force: true });
});

test('applyOverrides finds entries in a configuration()-only editor', async () => {
  const rows = overrideRows();
  const editor = mockEditor(rows);
  // Older DSH builds expose configuration() without entries(); the adapter must still find the row.
  delete editor.entries;
  const stateFile = path.join(tmpDir, `${runId}-ov-config-only.json`);
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile });
  assert.deepEqual(res.applied, ['llm-deepseek', 'llm-pi-ai:gw', 'llm-pi-ai:anth']);
  assert.equal(rows['llm-deepseek'].config.baseURL, ROOT);
  fs.rmSync(stateFile, { force: true });
});

test('removeOverrides restores own previous values and drops unowned keys', async () => {
  const rows = overrideRows();
  rows['llm-deepseek'] = { config: { baseURL: 'https://catalog.example' }, inherited: { baseURL: 'https://catalog.example' }, override: {} };
  // Same anthropic origin as llm-deepseek: different hosts would be refused by overridePlan.
  rows['llm-pi-ai'].config.providers.anth.baseURL = 'https://catalog.example/anthropic';
  rows['llm-pi-ai'].override.providers.anth.baseURL = 'https://catalog.example/anthropic';
  const editor = mockEditor(rows);
  const stateFile = path.join(tmpDir, `${runId}-ov-state2.json`);
  await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8'))['llm-deepseek'].own, false);
  const res = await removeOverrides({ editor, stateFile });
  assert.deepEqual(res.restored, ['llm-deepseek', 'llm-pi-ai:gw', 'llm-pi-ai:anth']);
  assert.ok(!('baseURL' in rows['llm-deepseek'].config), 'unowned key is dropped, inherited default applies');
  assert.equal(rows['llm-pi-ai'].config.providers.gw.baseURL, 'https://gw.example/v1');
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), {});
  assert.deepEqual((await removeOverrides({ editor, stateFile })).restored, []);
  fs.rmSync(stateFile, { force: true });
});

test('a rejected edit surfaces and leaves a restore path in the state', async () => {
  const rows = overrideRows();
  rows['llm-deepseek'].failEdit = true;
  const editor = mockEditor(rows);
  const stateFile = path.join(tmpDir, `${runId}-ov-state3.json`);
  await assert.rejects(applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile }), /higher layer/);
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8'))['llm-deepseek']);
  fs.rmSync(stateFile, { force: true });
});

test('Config parses configPath into a volatile reference', () => {
  const parsed = Config({ configPath: '/tmp/x.json' });
  assert.equal(typeof parsed.configPath.get, 'function');
  assert.equal(parsed.configPath.get(), '/tmp/x.json');
  assert.equal(configPathOf(parsed), '/tmp/x.json');
  assert.equal(configPathOf({ configPath: '/plain.json' }), '/plain.json');
  assert.equal(configPathOf({}), undefined);
  assert.equal(configPathOf(null), undefined);
});

test('apply accepts a volatile configPath reference', async () => {
  fs.writeFileSync(tokenFile, 'e'.repeat(64) + '\n', { mode: 0o600 });
  const port = await freePort();
  const file = writeOpsConfig('volatile-ref.json', port);
  const ctx = fakeCtx();
  await apply(ctx, { configPath: { get: () => file } });
  const h = await (await fetch(`http://127.0.0.1:${port}/`)).json();
  assert.equal(h.ok, true);
  await ctx.dispose();
});

test('llm_guard tool reads configPath through a getter', async () => {
  const file = writeOpsConfig('getter-cfg.json', 8787);
  const tool = guardToolDefinition({ configPath: () => file, readConfigs: () => null, tokenFile });
  const res = await tool.execute({ action: 'status' });
  assert.equal(res.port, 8787);
  assert.equal(res.configError, null);
});

test('llm_guard tool: override actions need an editor and report its errors', async () => {
  const noEditor = guardToolDefinition({ configPath: writeOpsConfig('ov-noeditor.json', 8787), readConfigs: () => [], tokenFile });
  assert.match((await noEditor.execute({ action: 'apply-overrides' })).error, /config editor unavailable/);
  const rows = overrideRows();
  const editor = mockEditor(rows);
  const stateFile = path.join(tmpDir, `${runId}-ov-state4.json`);
  const tool = guardToolDefinition({ configPath: writeOpsConfig('ov-tool.json', PORT), readConfigs: () => configsOf(editor), tokenFile, getEditor: () => editor, stateFile });
  const res = await tool.execute({ action: 'apply-overrides', routes: ['llm-pi-ai:gw'] });
  assert.deepEqual(res.applied, ['llm-pi-ai:gw']);
  const back = await tool.execute({ action: 'remove-overrides' });
  assert.deepEqual(back.restored, ['llm-pi-ai:gw']);
  fs.rmSync(stateFile, { force: true });
});
