// Wave 5: the CLI YAML reader is fail-closed — only a valid patch with no routes is [], unsupported YAML is null.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dshPatchRoutes } from '../src/profile-patch.js';
import { doctorFindings, protectedState } from '../src/doctor.js';

const PORT = 8787;
const ROOT = `http://127.0.0.1:${PORT}`;
const MASK = { guard: true, mode: 'mask', version: '2.2.0' };
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const doctorScript = path.join(repoRoot, 'scripts', 'doctor.mjs');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-profile-patch-'));
after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const patchOf = (...lines) => dshPatchRoutes(lines.join('\n') + '\n', 'dsh:work', PORT);
const guardedRow = id => [`- id: ${id}`, '  config:', `    baseURL: ${ROOT}`];
const providerRow = (id, provider, baseURL) => [
  `- id: ${id}`,
  "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
  '  config:',
  `    provider: ${provider}`,
  '    api: openai-completions',
  `    baseURL: ${baseURL}`,
];
const dictRow = (provider, baseURL) => [
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  `      ${provider}:`,
  '        api: openai-completions',
  `        baseURL: ${baseURL}`,
];

test('dshPatchRoutes returns [] only for a valid empty patch, not for empty or comments-only input', () => {
  assert.deepEqual(dshPatchRoutes('[]\n', 'dsh:work', PORT), []);
  assert.deepEqual(dshPatchRoutes('---\n[]\n...\n', 'dsh:work', PORT), []);
  for (const text of ['', '\n\n', '# only a comment\n', '  # indented comment\n', '---\n# comment\n...\n']) {
    assert.equal(dshPatchRoutes(text, 'dsh:work', PORT), null, JSON.stringify(text));
  }
});

test('dshPatchRoutes accepts one leading --- and one trailing ...', () => {
  const routes = patchOf('---', ...guardedRow('llm-deepseek'), '...');
  assert.deepEqual(routes.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]]);
});

test('dshPatchRoutes rejects multi-document patches instead of merging their routes', () => {
  assert.equal(patchOf('[]', '---', ...guardedRow('llm-deepseek')), null);
  assert.equal(patchOf(...guardedRow('llm-deepseek'), '---', ...guardedRow('llm-deepseek')), null);
  assert.equal(patchOf(...guardedRow('llm-deepseek'), '...', '---', ...guardedRow('llm-deepseek')), null);
});

test('dshPatchRoutes treats anchors and aliases as unknown', () => {
  assert.equal(patchOf(
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: &u ' + ROOT,
    '- id: llm-deepseek-other',
    '  config:',
    '    baseURL: *u',
  ), null);
  assert.equal(patchOf(
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: *u',
    '- id: llm-deepseek-other',
    '  config:',
    '    baseURL: &u ' + ROOT,
  ), null);
  assert.equal(patchOf(
    '- id: llm-pi-ai-gw',
    "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '  config: &cfg',
    '    provider: gw',
    '    api: openai-completions',
    `    baseURL: ${ROOT}/v1`,
    '- id: llm-pi-ai-gw2',
    "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '  config: *cfg',
  ), null);
});

test('dshPatchRoutes rejects merge keys and flow sequence items', () => {
  assert.equal(patchOf('- id: llm-deepseek', '  config:', `    <<: {baseURL: ${ROOT}}`), null);
  assert.equal(patchOf('- id: llm-deepseek', `  config: {<<: {baseURL: '${ROOT}'}}`), null);
  assert.equal(patchOf(`- {id: llm-deepseek, config: {baseURL: '${ROOT}'}}`), null);
});

test('dshPatchRoutes keeps simple single-line flow values but rejects multiline flow collections', () => {
  const routes = patchOf('- id: llm-deepseek', `  config: {baseURL: '${ROOT}'}`);
  assert.deepEqual(routes.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]]);
  const nested = patchOf('- id: llm-pi-ai', `  config: {providers: {gw: {api: openai-completions, baseURL: '${ROOT}/v1'}}}`);
  assert.deepEqual(nested.map(r => [r.route, r.guarded]), [['dsh:work:llm-pi-ai:gw', true]]);
  assert.equal(patchOf('- id: llm-deepseek', '  config: {', `    baseURL: ${ROOT}`, '  }'), null);
});

test('dshPatchRoutes skips non-route block scalars but rejects a route-relevant block scalar', () => {
  const routes = patchOf(
    '- id: prompt',
    '  config:',
    '    section: |-',
    `      baseURL: ${ROOT}`,
    '      *not-an-alias',
    ...guardedRow('llm-deepseek'),
  );
  assert.deepEqual(routes.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]]);
  assert.equal(patchOf('- id: llm-deepseek', '  config:', '    baseURL: |', `      ${ROOT}`), null);
  assert.equal(patchOf('- id: llm-deepseek', '  config: |', `    baseURL: ${ROOT}`), null);
});

test('dshPatchRoutes rejects tags such as !!js on route-relevant values without evaluating them', () => {
  assert.equal(patchOf('- id: llm-deepseek', '  config:', `    baseURL: !!js "${ROOT}"`), null);
  assert.equal(patchOf('- id: llm-deepseek', `  config: !!js "{baseURL: '${ROOT}'}"`), null);
  assert.equal(patchOf('- id: llm-deepseek', '  config:', `    baseURL: !custom ${ROOT}`), null);
});

test('dshPatchRoutes marks file-local dict->row duplicates; the last declaration is effective', () => {
  const routes = patchOf(
    ...dictRow('gw', ROOT),
    ...providerRow('llm-pi-ai-gw', 'gw', 'https://gw.example/v1'),
  );
  assert.deepEqual(routes.map(r => r.route), ['dsh:work:llm-pi-ai:gw', 'dsh:work:llm-pi-ai-gw']);
  const [dict, row] = routes;
  assert.equal(dict.effective, false);
  assert.equal(dict.shadowed, true);
  assert.equal(dict.declaredBy, 'dict');
  assert.equal(dict.provider, 'gw');
  assert.equal(dict.shadowedBy, 'dsh:work:llm-pi-ai-gw');
  assert.equal(row.effective, true);
  assert.equal(row.shadowed, false);
  assert.equal(row.declaredBy, 'row');
  assert.equal(row.provider, 'gw');
  assert.equal(row.shadowedBy, undefined);
  assert.equal(dict.wrongPath, true, 'classification of the declaration itself');
  assert.equal(row.guarded, false);
  assert.equal(protectedState(MASK, routes, PORT), false);
  const findings = doctorFindings({ health: MASK, cfg: { port: PORT, mode: 'mask' }, routes, port: PORT });
  assert.ok(findings.some(f => f.code === 'unprotected'));
  assert.equal(findings.some(f => f.code === 'wrong-proxy-path' || f.code === 'fail-closed'), false);
  const stopped = doctorFindings({ health: null, cfg: { port: PORT, mode: 'mask' }, routes, port: PORT });
  assert.equal(stopped.some(f => f.code === 'fail-closed'), false);
});

test('dshPatchRoutes marks file-local row->dict duplicates; a shadowed guarded row does not protect', () => {
  const routes = patchOf(
    ...providerRow('llm-pi-ai-gw', 'gw', `${ROOT}/v1`),
    ...dictRow('gw', 'https://gw.example/v1'),
  );
  assert.deepEqual(routes.map(r => r.route), ['dsh:work:llm-pi-ai-gw', 'dsh:work:llm-pi-ai:gw']);
  const [row, dict] = routes;
  assert.equal(row.effective, false);
  assert.equal(row.shadowed, true);
  assert.equal(row.declaredBy, 'row');
  assert.equal(row.provider, 'gw');
  assert.equal(row.shadowedBy, 'dsh:work:llm-pi-ai:gw');
  assert.equal(row.guarded, true);
  assert.equal(dict.effective, true);
  assert.equal(dict.shadowed, false);
  assert.equal(dict.declaredBy, 'dict');
  assert.equal(dict.provider, 'gw');
  assert.equal(dict.shadowedBy, undefined);
  assert.equal(dict.guarded, false);
  assert.equal(protectedState(MASK, routes, PORT), false);
  const findings = doctorFindings({ health: MASK, cfg: { port: PORT, mode: 'mask' }, routes, port: PORT });
  assert.ok(findings.some(f => f.code === 'unprotected'));
  assert.equal(findings.some(f => f.code === 'fail-closed'), false);
});

test('single declarations keep the legacy route shape without duplicate fields', () => {
  const routes = patchOf(...dictRow('gw', `${ROOT}/v1`), ...providerRow('llm-pi-ai-other', 'other', `${ROOT}/v1`));
  for (const route of routes) {
    for (const key of ['effective', 'shadowed', 'declaredBy', 'provider', 'shadowedBy']) {
      assert.equal(Object.hasOwn(route, key), false, key);
    }
  }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
const execFileAsync = promisify(execFile);
async function runDoctor(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [doctorScript, ...args], { encoding: 'utf8', env: { ...process.env } });
    return { status: 0, stdout, stderr };
  } catch (error) {
    if (typeof error?.code === 'number') return { status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
    throw error;
  }
}

test('doctor CLI: one unsupported profile makes routes/account/protected unknown and adds routes-unknown', async () => {
  const port = await freePort();
  const configPath = path.join(tmpDir, 'doctor-config.json');
  const tokenPath = path.join(tmpDir, 'doctor-token');
  fs.writeFileSync(configPath, JSON.stringify({
    port, mode: 'mask', auditFile: path.join(tmpDir, 'doctor-audit.jsonl'),
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
  }));
  fs.writeFileSync(tokenPath, 'a'.repeat(64), { mode: 0o600 });
  const profiles = path.join(tmpDir, 'profiles');
  fs.mkdirSync(path.join(profiles, 'good'), { recursive: true });
  fs.mkdirSync(path.join(profiles, 'bad'), { recursive: true });
  fs.writeFileSync(path.join(profiles, 'good', 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: https://direct.example',
  ].join('\n'));
  fs.writeFileSync(path.join(profiles, 'bad', 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  config:',
    `    baseURL: !!js "${ROOT}"`,
  ].join('\n'));
  const args = ['--config', configPath, '--profiles', profiles, '--token', tokenPath];
  const json = await runDoctor([...args, '--json']);
  assert.equal(json.status, 0, json.stdout + json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.routes, null);
  assert.equal(parsed.protected, null);
  assert.equal(parsed.accountRoutes, null);
  assert.equal(parsed.findings.some(f => f.code === 'routes-unknown' && f.severity === 'info'), true);
  assert.equal(parsed.findings.some(f => ['unprotected', 'fail-closed', 'stopped', 'wrong-proxy-path'].includes(f.code)), false);
  const text = await runDoctor(args);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /routes: unknown/);
  assert.match(text.stdout, /account: unknown/);
  assert.match(text.stdout, /protected: unknown/);
  assert.doesNotMatch(text.stdout, /direct \(not proxied\)/);
  assert.doesNotMatch(text.stdout, /\[warn\] unprotected/);
});

test('plain scalars with apostrophes or mid-scalar quotes do not hide following routes', () => {
  for (const value of ["John's Gateway", "Don't panic", 'say "hello" now']) {
    const key = value === "Don't panic" ? 'text' : 'displayName';
    const routes = patchOf(
      '- id: prompt',
      '  config:',
      `    ${key}: ${value}`,
      ...guardedRow('llm-deepseek'),
    );
    assert.deepEqual(routes?.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]], value);
  }
});

test('unbalanced brackets inside a plain block scalar are text, not a malformed flow collection', () => {
  for (const value of ['plain [ bracket', 'plain { bracket', 'plain ] bracket']) {
    const routes = patchOf(
      '- id: prompt',
      '  config:',
      `    text: ${value}`,
      ...guardedRow('llm-deepseek'),
    );
    assert.deepEqual(routes?.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]], value);
  }
});

test('top-level flow collections are parsed, not silently turned into an unrelated empty mapping', () => {
  const arrayRoutes = patchOf(`[{id: llm-deepseek, config: {baseURL: '${ROOT}'}}]`);
  assert.deepEqual(arrayRoutes?.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]]);
  const objectRoutes = patchOf(`{llm-deepseek: {baseURL: '${ROOT}'}}`);
  assert.deepEqual(objectRoutes?.map(r => [r.route, r.guarded]), [['dsh:work', true]]);
});

test('a sequence-item block scalar skips its body without hiding following routes', () => {
  const routes = patchOf(
    '- id: prompt',
    '  config:',
    '    items:',
    '      - |',
    '        hello',
    '        world',
    ...guardedRow('llm-deepseek'),
  );
  assert.deepEqual(routes?.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]]);
  const folded = patchOf(
    '- id: prompt',
    '  config:',
    '    items:',
    '      - >-',
    '        hello',
    ...guardedRow('llm-deepseek'),
  );
  assert.deepEqual(folded?.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]]);
});

test('anchors and aliases with punctuation in the name are still unsupported', () => {
  assert.equal(patchOf('- id: llm-deepseek', '  config:', `    baseURL: &.u ${ROOT}`), null);
  assert.equal(patchOf('- id: llm-deepseek', '  config:', '    baseURL: *.u'), null);
  assert.equal(patchOf('- id: llm-deepseek', '  config:', `    baseURL: &a.b ${ROOT}`), null);
});
