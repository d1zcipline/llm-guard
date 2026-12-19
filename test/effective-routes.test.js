import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import { routeSummary, overridePlan, applyOverrides, removeOverrides, PROVIDER_ROW_NAME } from '../src/overrides.js';
import { doctorFindings, protectedState } from '../src/doctor.js';

const PORT = 8787;
const ROOT = `http://127.0.0.1:${PORT}`;
const OTHER = 'http://127.0.0.1:8788';
const ROW = PROVIDER_ROW_NAME;
const MASK = { guard: true, mode: 'mask', version: '2.2.0' };
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-effective-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const openai = baseURL => ({ api: 'openai-completions', baseURL });
const dictDecl = (provider, profile) => ({
  id: 'llm-pi-ai',
  config: { providers: { [provider]: profile } },
  override: { providers: { [provider]: structuredClone(profile) } },
});
const rowDecl = (id, provider, profile) => ({
  id, name: ROW,
  config: { provider, ...structuredClone(profile) },
  override: { provider, ...structuredClone(profile) },
});

function mockEditor(decls) {
  const rows = {};
  for (const d of decls) rows[d.id] = { name: d.name ?? d.id, config: structuredClone(d.config), override: structuredClone(d.override ?? d.config) };
  return {
    rows,
    entries: () => Object.keys(rows).map(id => ({ options: { id, name: rows[id].name, config: rows[id].config } })),
    configuration: () => Object.keys(rows).map(id => ({
      entry: { options: { id, name: rows[id].name, config: rows[id].config } },
      inherited: {},
      override: rows[id].override,
    })),
    async edit(entry, change) {
      const r = rows[entry.options.id];
      r.config = change(structuredClone(r.config), {});
      r.override = r.config;
    },
  };
}
const configsOf = editor => editor.configuration().map(c => ({
  id: c.entry.options.id, name: c.entry.options.name, config: c.entry.options.config, override: c.override,
}));
let stateSeq = 0;
const stateFile = () => path.join(tmpDir, `state-${++stateSeq}.json`);
const readState = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('duplicate dict then row: last row is effective, guarded dict is only shadowed', async () => {
  const dict = dictDecl('gw', openai(`${ROOT}/v1`));
  const row = rowDecl('llm-pi-ai-gw', 'gw', openai('https://gw.example/v1'));
  const routes = routeSummary([dict, row], PORT);
  assert.deepEqual(routes.map(r => r.route), ['llm-pi-ai:gw', 'llm-pi-ai-gw']);
  assert.equal(routes[0].effective, false);
  assert.equal(routes[0].shadowed, true);
  assert.equal(routes[0].declaredBy, 'dict');
  assert.equal(routes[0].provider, 'gw');
  assert.equal(routes[0].shadowedBy, 'llm-pi-ai-gw');
  assert.equal(routes[0].guarded, true, 'classification still describes the declaration itself');
  assert.equal(routes[1].effective, true);
  assert.equal(routes[1].shadowed, false);
  assert.equal(routes[1].declaredBy, 'row');
  assert.equal(routes[1].provider, 'gw');
  assert.equal(routes[1].shadowedBy, undefined);
  assert.equal(routes[1].guarded, false);
  assert.equal(protectedState(MASK, routes, PORT), false);
  const findings = doctorFindings({ health: MASK, cfg: { port: PORT, mode: 'mask' }, routes, port: PORT });
  assert.ok(findings.some(f => f.code === 'unprotected'));
  assert.equal(findings.some(f => f.code === 'fail-closed'), false);

  const editor = mockEditor([dict, row]);
  const plan = overridePlan(configsOf(editor), PORT);
  assert.deepEqual(plan[0], { route: 'llm-pi-ai:gw', skip: 'shadowed by llm-pi-ai-gw' });
  assert.equal(plan[1].route, 'llm-pi-ai-gw');
  assert.equal(plan[1].skip, undefined);
  assert.equal(plan[1].entryId, 'llm-pi-ai-gw');
  assert.equal(plan[1].protocol, 'openai');
  const file = stateFile();
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile: file });
  assert.deepEqual(res.applied, ['llm-pi-ai-gw']);
  assert.equal(editor.rows['llm-pi-ai-gw'].config.baseURL, `${ROOT}/v1`);
  assert.equal(editor.rows['llm-pi-ai'].config.providers.gw.baseURL, `${ROOT}/v1`, 'shadowed dict was not edited');
  assert.deepEqual(readState(file)['llm-pi-ai-gw'], {
    previous: 'https://gw.example/v1', own: true, entryId: 'llm-pi-ai-gw', provider: null,
  });
});

test('duplicate dict then guarded row: effective row protects, shadowed dict is skipped', async () => {
  const dict = dictDecl('gw', openai('https://gw.example/v1'));
  const row = rowDecl('llm-pi-ai-gw', 'gw', openai(`${ROOT}/v1`));
  const routes = routeSummary([dict, row], PORT);
  assert.equal(protectedState(MASK, routes, PORT), true);
  const plan = overridePlan([dict, row], PORT);
  assert.deepEqual(plan[0], { route: 'llm-pi-ai:gw', skip: 'shadowed by llm-pi-ai-gw' });
  assert.match(plan[1].skip, /already guarded/);
  const editor = mockEditor([dict, row]);
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile: stateFile() });
  assert.deepEqual(res.applied, []);
});

test('duplicate row then dict: dict is effective only when it comes last', () => {
  const guardedDict = dictDecl('gw', openai(`${ROOT}/v1`));
  const directRow = rowDecl('llm-pi-ai-gw', 'gw', openai('https://gw.example/v1'));
  const routes = routeSummary([directRow, guardedDict], PORT);
  assert.equal(routes[0].route, 'llm-pi-ai-gw');
  assert.equal(routes[0].shadowed, true);
  assert.equal(routes[0].declaredBy, 'row');
  assert.equal(routes[0].shadowedBy, 'llm-pi-ai:gw');
  assert.equal(routes[1].route, 'llm-pi-ai:gw');
  assert.equal(routes[1].effective, true);
  assert.equal(routes[1].declaredBy, 'dict');
  assert.equal(protectedState(MASK, routes, PORT), true);
  const plan = overridePlan([directRow, guardedDict], PORT);
  assert.deepEqual(plan[0], { route: 'llm-pi-ai-gw', skip: 'shadowed by llm-pi-ai:gw' });
  assert.match(plan[1].skip, /already guarded/);
});

test('guarded row shadowed by later direct dict: dict effective is unprotected, row never edited', async () => {
  const row = rowDecl('llm-pi-ai-gw', 'gw', openai(`${ROOT}/v1`));
  const dict = dictDecl('gw', openai('https://gw.example/v1'));
  const routes = routeSummary([row, dict], PORT);
  assert.equal(protectedState(MASK, routes, PORT), false);
  const editor = mockEditor([row, dict]);
  const plan = overridePlan(configsOf(editor), PORT);
  assert.deepEqual(plan[0], { route: 'llm-pi-ai-gw', skip: 'shadowed by llm-pi-ai:gw' });
  assert.equal(plan[1].route, 'llm-pi-ai:gw');
  assert.equal(plan[1].entryId, 'llm-pi-ai');
  assert.equal(plan[1].provider, 'gw');
  const file = stateFile();
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile: file });
  assert.deepEqual(res.applied, ['llm-pi-ai:gw']);
  assert.equal(editor.rows['llm-pi-ai'].config.providers.gw.baseURL, `${ROOT}/v1`);
  assert.equal(editor.rows['llm-pi-ai-gw'].config.baseURL, `${ROOT}/v1`, 'shadowed row kept its guard URL');
  assert.equal(readState(file)['llm-pi-ai:gw'].entryId, 'llm-pi-ai');
  assert.equal(readState(file)['llm-pi-ai:gw'].provider, 'gw');
});

test('three declarations of one provider: only the last row is actionable', async () => {
  const dict = dictDecl('gw', openai('https://dict.example/v1'));
  const row1 = rowDecl('llm-pi-ai-gw1', 'gw', openai(`${ROOT}/v1`));
  const row2 = rowDecl('llm-pi-ai-gw2', 'gw', openai('https://last.example/v1'));
  const routes = routeSummary([dict, row1, row2], PORT);
  assert.deepEqual(routes.map(r => [r.route, r.effective, r.shadowed]), [
    ['llm-pi-ai:gw', false, true],
    ['llm-pi-ai-gw1', false, true],
    ['llm-pi-ai-gw2', true, false],
  ]);
  assert.equal(routes[0].shadowedBy, 'llm-pi-ai-gw2');
  assert.equal(routes[1].shadowedBy, 'llm-pi-ai-gw2');
  assert.equal(protectedState(MASK, routes, PORT), false);
  const editor = mockEditor([dict, row1, row2]);
  const plan = overridePlan(configsOf(editor), PORT);
  assert.deepEqual(plan.map(p => p.skip), ['shadowed by llm-pi-ai-gw2', 'shadowed by llm-pi-ai-gw2', undefined]);
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile: stateFile() });
  assert.deepEqual(res.applied, ['llm-pi-ai-gw2']);
  assert.equal(editor.rows['llm-pi-ai'].config.providers.gw.baseURL, 'https://dict.example/v1');
  assert.equal(editor.rows['llm-pi-ai-gw1'].config.baseURL, `${ROOT}/v1`);
  assert.equal(editor.rows['llm-pi-ai-gw2'].config.baseURL, `${ROOT}/v1`);
});

test('both guarded: only the last declaration is considered effective', async () => {
  const dict = dictDecl('gw', openai(`${ROOT}/v1`));
  const row = rowDecl('llm-pi-ai-gw', 'gw', openai(`${ROOT}/v1`));
  const routes = routeSummary([dict, row], PORT);
  assert.equal(protectedState(MASK, routes, PORT), true);
  const editor = mockEditor([dict, row]);
  const plan = overridePlan(configsOf(editor), PORT);
  assert.deepEqual(plan.map(p => [p.route, Boolean(p.skip), /already guarded/.test(p.skip ?? '')]), [
    ['llm-pi-ai:gw', true, false],
    ['llm-pi-ai-gw', true, true],
  ]);
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile: stateFile() });
  assert.deepEqual(res.applied, []);
});

test('both direct: only the effective row is planned and changed', async () => {
  const dict = dictDecl('gw', openai('https://dict.example/v1'));
  const row = rowDecl('llm-pi-ai-gw', 'gw', openai('https://row.example/v1'));
  const editor = mockEditor([dict, row]);
  const plan = overridePlan(configsOf(editor), PORT);
  assert.deepEqual(plan.map(p => [p.route, p.skip]), [
    ['llm-pi-ai:gw', 'shadowed by llm-pi-ai-gw'],
    ['llm-pi-ai-gw', undefined],
  ]);
  const res = await applyOverrides({ editor, configs: configsOf(editor), port: PORT, stateFile: stateFile() });
  assert.deepEqual(res.applied, ['llm-pi-ai-gw']);
  assert.equal(editor.rows['llm-pi-ai'].config.providers.gw.baseURL, 'https://dict.example/v1');
  assert.equal(editor.rows['llm-pi-ai-gw'].config.baseURL, `${ROOT}/v1`);
});

test('routes filter accepts canonical provider label and shadowed aliases, edits effective only', async () => {
  // Canonical label resolves to the effective row for a duplicate group.
  const dict1 = dictDecl('gw', openai('https://dict.example/v1'));
  const row1 = rowDecl('llm-pi-ai-gw', 'gw', openai('https://row.example/v1'));
  const editor1 = mockEditor([dict1, row1]);
  const filtered1 = overridePlan(configsOf(editor1), PORT, ['llm-pi-ai:gw']);
  assert.deepEqual(filtered1.map(p => [p.route, p.skip]), [
    ['llm-pi-ai:gw', 'shadowed by llm-pi-ai-gw'],
    ['llm-pi-ai-gw', undefined],
  ]);
  const file1 = stateFile();
  const res1 = await applyOverrides({ editor: editor1, configs: configsOf(editor1), port: PORT, routes: ['llm-pi-ai:gw'], stateFile: file1 });
  assert.deepEqual(res1.applied, ['llm-pi-ai-gw']);
  assert.equal(editor1.rows['llm-pi-ai-gw'].config.baseURL, `${ROOT}/v1`);
  assert.equal(editor1.rows['llm-pi-ai'].config.providers.gw.baseURL, 'https://dict.example/v1');

  // Old row id resolves to the effective dict when the dict comes last.
  const row2 = rowDecl('llm-pi-ai-gw', 'gw', openai(`${ROOT}/v1`));
  const dict2 = dictDecl('gw', openai('https://dict.example/v1'));
  const editor2 = mockEditor([row2, dict2]);
  const filtered2 = overridePlan(configsOf(editor2), PORT, ['llm-pi-ai-gw']);
  assert.deepEqual(filtered2.map(p => [p.route, p.skip]), [
    ['llm-pi-ai-gw', 'shadowed by llm-pi-ai:gw'],
    ['llm-pi-ai:gw', undefined],
  ]);
  const file2 = stateFile();
  const res2 = await applyOverrides({ editor: editor2, configs: configsOf(editor2), port: PORT, routes: ['llm-pi-ai-gw'], stateFile: file2 });
  assert.deepEqual(res2.applied, ['llm-pi-ai:gw']);
  assert.equal(editor2.rows['llm-pi-ai'].config.providers.gw.baseURL, `${ROOT}/v1`);
  assert.equal(editor2.rows['llm-pi-ai-gw'].config.baseURL, `${ROOT}/v1`, 'shadowed row untouched');
  assert.equal(readState(file2)['llm-pi-ai-gw'], undefined, 'state uses the effective label');
  assert.equal(readState(file2)['llm-pi-ai:gw'].entryId, 'llm-pi-ai');
  assert.equal(readState(file2)['llm-pi-ai:gw'].provider, 'gw');
  const back = await removeOverrides({ editor: editor2, stateFile: file2 });
  assert.deepEqual(back.restored, ['llm-pi-ai:gw']);
  assert.equal(editor2.rows['llm-pi-ai'].config.providers.gw.baseURL, 'https://dict.example/v1');
  assert.equal(editor2.rows['llm-pi-ai-gw'].config.baseURL, `${ROOT}/v1`);
});

test('shadowed guarded/wrong-path declaration is ignored by doctor and protectedState', () => {
  const wrongDict = dictDecl('gw', openai(ROOT));
  const directRow = rowDecl('llm-pi-ai-gw', 'gw', openai('https://gw.example/v1'));
  const routes = routeSummary([wrongDict, directRow], PORT);
  assert.equal(routes[0].shadowed, true);
  assert.equal(routes[0].wrongPath, true, 'annotation keeps the declaration own classification');
  assert.equal(protectedState(MASK, routes, PORT), false);
  const healthy = doctorFindings({ health: MASK, cfg: { port: PORT, mode: 'mask' }, routes, port: PORT });
  assert.equal(healthy.some(f => f.code === 'wrong-proxy-path'), false);
  assert.ok(healthy.some(f => f.code === 'unprotected'));
  const down = doctorFindings({ health: null, cfg: { port: PORT, mode: 'mask' }, routes, port: PORT });
  assert.equal(down.some(f => f.code === 'fail-closed'), false, 'shadowed guarded route must not fail closed');
  assert.equal(down.some(f => f.code === 'wrong-proxy-path'), false);
  assert.ok(down.some(f => f.code === 'stopped'));

  const elsewhereDict = dictDecl('gw', openai(`${OTHER}/v1`));
  const routesElsewhere = routeSummary([elsewhereDict, directRow], PORT);
  const elsewhereFindings = doctorFindings({ health: MASK, cfg: { port: PORT, mode: 'mask' }, routes: routesElsewhere, port: PORT });
  assert.equal(elsewhereFindings.some(f => f.code === 'guard-port-mismatch'), false);
  assert.ok(elsewhereFindings.some(f => f.code === 'unprotected'));
});

test('single declarations keep the legacy unannotated shape', () => {
  const singleDict = routeSummary([dictDecl('gw', openai('https://gw.example/v1'))], PORT);
  assert.deepEqual(singleDict, [{
    route: 'llm-pi-ai:gw', baseURL: 'https://gw.example/v1', protocol: 'openai', guarded: false,
  }]);
  const singleRow = routeSummary([rowDecl('llm-pi-ai-gw', 'gw', openai('https://gw.example/v1'))], PORT);
  assert.deepEqual(singleRow, [{
    route: 'llm-pi-ai-gw', baseURL: 'https://gw.example/v1', protocol: 'openai', guarded: false,
  }]);
  const plan = overridePlan([rowDecl('llm-pi-ai-gw', 'gw', openai('https://gw.example/v1'))], PORT);
  assert.deepEqual(plan, [{
    route: 'llm-pi-ai-gw', entryId: 'llm-pi-ai-gw', protocol: 'openai',
    url: `${ROOT}/v1`, previous: 'https://gw.example/v1', own: true,
  }]);
});

test('activation warning ignores a guarded shadowed declaration', async (t) => {
  const tokenFile = path.join(tmpDir, 'token');
  fs.writeFileSync(tokenFile, 'e'.repeat(64) + '\n', { mode: 0o600 });
  process.env.LLM_GUARD_TOKEN_FILE = tokenFile;
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const warnings = [];
  const logger = { info() {}, warn: (...a) => warnings.push(a.join(' ')), error() {}, debug() {} };
  const guardedDict = dictDecl('gw', { api: 'openai-completions', baseURL: `http://127.0.0.1:${port}/v1` });
  const directRow = rowDecl('llm-pi-ai-gw', 'gw', openai('https://gw.example/v1'));
  const rows = [guardedDict, directRow].map(d => ({
    entry: { options: { id: d.id, name: d.name ?? d.id, config: structuredClone(d.config) } },
    inherited: {}, override: structuredClone(d.override),
  }));
  const configFile = path.join(tmpDir, `cfg-${port}.json`);
  fs.writeFileSync(configFile, JSON.stringify({
    port, mode: 'mask', upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, 'audit.jsonl'),
  }));
  const disposers = [];
  const ctx = {
    logger: () => logger,
    get: name => name === 'configEditor' ? { configuration: () => rows } : undefined,
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
  };
  try {
    await apply(ctx, { configPath: configFile });
    assert.ok(warnings.some(w => /no provider route points at it/.test(w)), 'activation warns when only a shadowed route is guarded');
  } finally {
    for (const d of disposers.reverse()) await d();
  }
});
