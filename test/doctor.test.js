// Stage 3/4: `make doctor` must diagnose a local install read-only, and health must carry a config fingerprint so an
// edit made after startup is visible instead of silently ignored.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { accountBaseURLInPatch, doctorFindings, protectedState, configHashOf } from '../src/doctor.js';
import { loadConfig } from '../src/config.js';
import { dshPatchRoutes } from '../src/profile-patch.js';
import { hasPosixModes } from './support/platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const doctorScript = path.join(repoRoot, 'scripts', 'doctor.mjs');
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
const created = [];
after(() => { for (const file of created) { try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* best effort */ } } });

function tmpFile(name, content, mode = 0o600) {
  const file = path.join(tmpDir, `${runId}-${name}`);
  fs.writeFileSync(file, content, { mode });
  created.push(file);
  return file;
}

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

function guardConfig(port, extra = {}) {
  return {
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    ...extra,
  };
}

function writeConfig(name, config) {
  const file = tmpFile(name, JSON.stringify(config));
  return file;
}

function writeToken(name = 'token') {
  return tmpFile(name, 'a'.repeat(64));
}

function writeProfiles(name, files) {
  const dir = path.join(tmpDir, `${runId}-${name}`);
  for (const [profile, patch] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, profile), { recursive: true });
    fs.writeFileSync(path.join(dir, profile, 'cordis.patch.yml'), patch);
  }
  created.push(dir);
  return dir;
}

// execFile, not spawnSync: the guard under test lives in this process, and a sync spawn would block its event loop.
const execFileAsync = promisify(execFile);
async function runDoctor(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [doctorScript, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
    return { status: 0, stdout, stderr };
  } catch (error) {
    if (typeof error?.code === 'number') return { status: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
    throw error;
  }
}

test('configHashOf ignores key order and changes with values', () => {
  const a = { port: 8787, mode: 'mask', upstreams: { openai: { baseURL: 'http://x' }, anthropic: { baseURL: 'http://y' } } };
  const b = { upstreams: { anthropic: { baseURL: 'http://y' }, openai: { baseURL: 'http://x' } }, mode: 'mask', port: 8787 };
  assert.equal(configHashOf(a), configHashOf(b));
  assert.notEqual(configHashOf(a), configHashOf({ ...a, enableEntropy: true }));
  assert.match(configHashOf(a), /^[0-9a-f]{16}$/);
});

test('doctorFindings reports a config edit made after startup', () => {
  const cfg = guardConfig(8787);
  const health = { guard: true, mode: 'mask', version: '2.5.0', configHash: configHashOf(cfg) };
  const same = doctorFindings({ health, cfg, routes: [{ guarded: true }], configHash: configHashOf(cfg) });
  assert.equal(same.some(f => f.code === 'config-drift'), false);
  const drifted = doctorFindings({ health, cfg, routes: [{ guarded: true }], configHash: configHashOf({ ...cfg, enableEntropy: true }) });
  assert.equal(drifted.some(f => f.code === 'config-drift'), true);
});

test('health carries the config fingerprint of the running config', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('health-token');
  const configPath = writeConfig('health.json', guardConfig(port, { auditFile: tmpFile('health-audit.jsonl', '') }));
  const cfg = loadConfig(configPath);
  const guard = await startServer(cfg, { tokenFile });
  t.after(() => guard.close());
  const res = await fetch(`http://127.0.0.1:${port}/`);
  const body = await res.json();
  assert.match(body.configHash, /^[0-9a-f]{16}$/);
  assert.equal(body.configHash, configHashOf(loadConfig(configPath)));
  assert.equal(JSON.stringify(body).includes(tokenFile), false);
});

test('doctor exits 1 with the config error when config.json is missing', async () => {
  // An explicit free port keeps an already-running guard on the default port from turning this into "up verified".
  const port = await freePort();
  const res = await runDoctor(['--config', path.join(tmpDir, `${runId}-absent.json`), '--port', String(port), '--no-dsh']);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[error\] config:/);
  assert.match(res.stdout, /not running/);
});

test('doctor reports fail-closed when a route points at a dead guard', async () => {
  const port = await freePort();
  const config = writeConfig('dead.json', guardConfig(port));
  const profiles = writeProfiles('dead-profiles', { desktop: `llm-deepseek:\n  baseURL: http://127.0.0.1:${port}\n` });
  const token = writeToken('dead-token');
  const res = await runDoctor(['--config', config, '--profiles', profiles, '--token', token]);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[error\] fail-closed/);
  assert.match(res.stdout, /route: dsh:desktop guarded/);
});

test('doctor exits 0 for a running, verified guard with a guarded DSH route', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('ok-token');
  const configPath = writeConfig('ok.json', guardConfig(port, { auditFile: tmpFile('ok-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = writeProfiles('ok-profiles', { desktop: `llm-deepseek:\n  baseURL: http://127.0.0.1:${port}\n` });

  const res = await runDoctor(['--config', configPath, '--profiles', profiles, '--token', tokenFile]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /guard: up verified mode=mask/);
  assert.match(res.stdout, /findings: none/);
});

test('doctor reports config drift after the file is edited while the guard keeps running', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('drift-token');
  const configPath = writeConfig('drift.json', guardConfig(port, { auditFile: tmpFile('drift-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  fs.writeFileSync(configPath, JSON.stringify(guardConfig(port, { auditFile: loadConfig(configPath).auditFile, enableEntropy: true })));

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--no-dsh']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /\[warn\] config-drift/);
});

test('a DSH profile pointing at the guard counts as a guarded route', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('dsh-token');
  const configPath = writeConfig('dsh.json', guardConfig(port, { auditFile: tmpFile('dsh-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = path.join(tmpDir, `${runId}-profiles`);
  fs.mkdirSync(path.join(profiles, 'desktop'), { recursive: true });
  created.push(profiles);
  fs.writeFileSync(path.join(profiles, 'desktop', 'cordis.patch.yml'), `llm-deepseek:\n  baseURL: http://127.0.0.1:${port}\n`);
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /route: dsh:desktop guarded/);
  assert.doesNotMatch(res.stdout, /unprotected/);
});

test('a profile port that only starts with config.port is not guarded', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('dsh-prefix-token');
  const configPath = writeConfig('dsh-prefix.json', guardConfig(port, { auditFile: tmpFile('dsh-prefix-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = path.join(tmpDir, `${runId}-prefix-profiles`);
  fs.mkdirSync(path.join(profiles, 'desktop'), { recursive: true });
  created.push(profiles);
  fs.writeFileSync(path.join(profiles, 'desktop', 'cordis.patch.yml'), `llm-deepseek:\n  baseURL: http://127.0.0.1:${port}0\n`);

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /route: dsh:desktop direct/);
  assert.match(res.stdout, /\[warn\] unprotected/);
});

test('doctor --json is machine-readable and never prints the token', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('json-token');
  const configPath = writeConfig('json.json', guardConfig(port, { auditFile: tmpFile('json-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = writeProfiles('json-profiles', { desktop: `llm-deepseek:\n  baseURL: http://127.0.0.1:${port}\n` });

  const res = await runDoctor(['--config', configPath, '--profiles', profiles, '--token', tokenFile, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.health.guard, true);
  assert.equal(parsed.routes.some(r => r.route === 'dsh:desktop' && r.guarded), true);
  assert.deepEqual(parsed.accountRoutes, []);
  assert.equal(typeof parsed.deepseekBaseUrl, 'boolean');
  assert.equal(parsed.protected, true, 'verified mask guard behind a guarded route');
  assert.equal(res.stdout.includes(fs.readFileSync(tokenFile, 'utf8')), false);
});

test('doctor reports an account baseURL override and fails the check', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('account-cli-token');
  const configPath = writeConfig('account-cli.json', guardConfig(port, { auditFile: tmpFile('account-cli-audit.jsonl', '') }));
  const profiles = writeProfiles('account-cli-profiles', { desktop: '- id: llm-deepseek-account\n  config:\n    baseURL: https://api.deepseek.com\n' });

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles]);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /account: OVERRIDE/);
  assert.match(res.stdout, /account-guard-override/);
});

test('doctorFindings rejects a baseURL override on the DeepSeek Account route', () => {
  const f = doctorFindings({
    health: { guard: true, mode: 'mask' },
    cfg: { port: 8787, mode: 'mask' },
    routes: [{ guarded: true }],
    accountRoutes: [{ route: 'llm-deepseek-account', baseURL: 'https://api.deepseek.com' }],
  });
  const finding = f.find(item => item.code === 'account-guard-override');
  assert.equal(finding.severity, 'error');
  assert.equal(finding.message, 'the DeepSeek Account route has a baseURL override: llm-deepseek-account; account traffic must go direct');
  assert.equal(finding.remedy, 'remove baseURL from the DeepSeek Account row (it is not guarded)');
  assert.equal(doctorFindings({ health: { guard: true, mode: 'mask' }, cfg: { port: 8787, mode: 'mask' }, routes: [{ guarded: true }] }).some(item => item.code === 'account-guard-override'), false);
});

test('doctorFindings rejects DEEPSEEK_BASE_URL because it moves the account route too', () => {
  const f = doctorFindings({ health: null, cfg: { port: 8787 }, routes: [], deepseekBaseUrl: true });
  const finding = f.find(item => item.code === 'account-env-override');
  assert.equal(finding.severity, 'error');
  assert.equal(finding.message, 'DEEPSEEK_BASE_URL is set; it moves both the API and the Account route and breaks DeepSeek Account');
  assert.equal(finding.remedy, 'unset DEEPSEEK_BASE_URL; point only the llm-deepseek API row at the guard');
});

test('protectedState needs a verified mask guard behind a guarded route', () => {
  const routes = [{ guarded: true }, { guarded: false }];
  assert.equal(protectedState({ guard: true, mode: 'mask' }, routes), true);
  assert.equal(protectedState({ guard: true, mode: 'audit' }, routes), false);
  assert.equal(protectedState(null, routes), false);
  assert.equal(protectedState({ guard: false, mode: 'mask' }, routes), false);
  assert.equal(protectedState({ guard: true, mode: 'mask' }, [{ guarded: false }]), false);
  assert.equal(protectedState({ guard: true, mode: 'mask' }, []), false);
});

test('accountBaseURLInPatch flags only an Account row that owns a baseURL', () => {
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek\n  config:\n    baseURL: https://api.deepseek.com\n'), false);
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek-account\n  config:\n    baseURL: https://api.deepseek.com\n'), true);
  assert.equal(accountBaseURLInPatch('- id: "llm-deepseek-account"\n  config:\n    baseURL: https://api.deepseek.com\n'), true);
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek-account\n  config:\n    enabled: true\n'), false);
  assert.equal(accountBaseURLInPatch('- id: deepseek-account\n  config:\n    enabled: true\n- id: llm-deepseek\n  config:\n    baseURL: http://127.0.0.1:8787\n'), false);
  assert.equal(accountBaseURLInPatch('- id: deepseek-account\n  config:\n    models:\n      - id: m\n    baseURL: https://account.deepseek.com\n'), true);
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek-account\n  config:\n    providers:\n      gw:\n        baseURL: https://gw.example\n'), false);
  assert.equal(accountBaseURLInPatch('# comments\n[]\n'), false);
});

test('dshPatchRoutes reads real baseURL values, ignoring comments and decoding quotes', () => {
  const port = 8787;
  const direct = dshPatchRoutes('# old guard URL was http://127.0.0.1:' + port + '\nllm-deepseek:\n  baseURL: "https://api.example.invalid" # direct value\n', 'dsh:work', port);
  assert.equal(direct.length, 1);
  assert.equal(direct[0].route, 'dsh:work');
  assert.equal(direct[0].baseURL, 'https://api.example.invalid');
  assert.equal(direct[0].guarded, false);

  const quoted = dshPatchRoutes([
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: "http://127.0.0.1:' + port + '" # trailing comment',
    '- id: llm-pi-ai-team-gateway',
    "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '  config:',
    '    provider: team-gateway',
    '    api: openai-completions',
    '    baseURL: "http://[::1]:' + port + '/v1" # trailing comment',
  ].join('\n'), 'dsh:work', port);
  assert.deepEqual(quoted.map(r => [r.route, r.guarded]), [
    ['dsh:work:llm-deepseek', true],
    ['dsh:work:llm-pi-ai-team-gateway', true],
  ]);
});

test('dshPatchRoutes normalises loopback and accepts named routes on another port only with the right path', () => {
  const routes = dshPatchRoutes([
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: http://localhost:8787/',
    '- id: llm-pi-ai-other',
    "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '  config:',
    '    provider: other',
    '    api: openai-completions',
    '    baseURL: http://127.0.0.1:9999/r/other/v1/',
    '- id: llm-pi-ai-wrong',
    "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '  config:',
    '    provider: wrong',
    '    api: openai-completions',
    '    baseURL: http://127.0.0.1:9999/r/other',
  ].join('\n'), 'dsh:work', 8787);
  assert.deepEqual(routes.map(r => [r.route, r.guarded]), [
    ['dsh:work:llm-deepseek', true],
    ['dsh:work:llm-pi-ai-other', true],
    ['dsh:work:llm-pi-ai-wrong', false],
  ]);
  assert.equal(routes[2].wrongPath, true);
});

test('dshPatchRoutes reads nested insert rows and dict providers', () => {
  const routes = dshPatchRoutes([
    '- insert:',
    '    - id: llm-deepseek',
    '      config:',
    '        baseURL: http://127.0.0.1:8787',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      gw:',
    '        api: openai-completions',
    '        baseURL: http://127.0.0.1:8787/v1',
  ].join('\n'), 'dsh:work', 8787);
  assert.deepEqual(routes.map(r => [r.route, r.protocol, r.guarded]), [
    ['dsh:work:llm-deepseek', 'anthropic', true],
    ['dsh:work:llm-pi-ai:gw', 'openai', true],
  ]);
});

test('doctor ignores a guard URL in a comment and reports the real direct route', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('comment-token');
  const configPath = writeConfig('comment.json', guardConfig(port, { auditFile: tmpFile('comment-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = writeProfiles('comment-profiles', { desktop: '# old guard URL was http://127.0.0.1:' + port + '\nllm-deepseek:\n  baseURL: "https://api.example.invalid" # direct\n' });
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.protected, false);
  assert.equal(parsed.routes.length, 1);
  assert.equal(parsed.routes[0].baseURL, 'https://api.example.invalid');
  assert.equal(parsed.routes[0].guarded, false);
  assert.equal(parsed.findings.some(f => f.code === 'unprotected'), true);
  assert.equal(parsed.findings.some(f => f.code === 'fail-closed'), false);
});

test('doctor shows guarded and direct DSH rows separately', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('rows-token');
  const configPath = writeConfig('rows.json', guardConfig(port, { auditFile: tmpFile('rows-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const patch = [
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: http://127.0.0.1:' + port,
    '- id: llm-pi-ai-team-gateway',
    "  name: '@deepseek-ai/dsh-llm-pi-ai/provider'",
    '  config:',
    '    provider: team-gateway',
    '    api: openai-completions',
    '    baseURL: https://gateway.example/v1',
  ].join('\n');
  const profiles = writeProfiles('rows-profiles', { desktop: patch });
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.routes.length, 2);
  const byRoute = Object.fromEntries(parsed.routes.map(r => [r.route, r]));
  assert.equal(byRoute['dsh:desktop:llm-deepseek'].guarded, true);
  assert.equal(byRoute['dsh:desktop:llm-pi-ai-team-gateway'].guarded, false);
  assert.equal(parsed.protected, true);
  assert.equal(parsed.findings.some(f => f.code === 'unprotected'), false);
});

test('doctor --no-dsh reports routes as unknown, not unprotected', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('unknown-token');
  const configPath = writeConfig('unknown.json', guardConfig(port, { auditFile: tmpFile('unknown-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--no-dsh', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.routes, null);
  assert.equal(parsed.protected, null);
  assert.equal(parsed.findings.some(f => f.code === 'routes-unknown' && f.severity === 'info'), true);
  assert.equal(parsed.findings.some(f => f.code === 'unprotected'), false);
});

test('dshPatchRoutes skips YAML block scalar bodies and keeps following route rows', () => {
  const port = 8787;
  for (const indicator of ['|', '>', '|-', '|+', '>-']) {
    const text = [
      '- id: prompt',
      '  config:',
      '    section: ' + indicator,
      '      line1',
      '      line2',
      '',
      '- id: llm-deepseek',
      '  config:',
      '    baseURL: http://127.0.0.1:' + port,
    ].join('\n');
    const routes = dshPatchRoutes(text, 'dsh:work', port);
    assert.deepEqual(routes.map(r => [r.route, r.guarded]), [['dsh:work:llm-deepseek', true]], indicator);
  }
});

test('doctor reports unknown routes when the profiles directory is missing or unreadable', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('profiles-unknown-token');
  const configPath = writeConfig('profiles-unknown.json', guardConfig(port, { auditFile: tmpFile('profiles-unknown-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const check = async profiles => {
    const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.routes, null);
    assert.equal(parsed.protected, null);
    assert.equal(parsed.findings.some(f => f.code === 'routes-unknown' && f.severity === 'info'), true);
    assert.equal(parsed.findings.some(f => f.code === 'unprotected'), false);
  };
  await check(path.join(tmpDir, `${runId}-absent-profiles`));
  if (hasPosixModes && process.getuid?.() !== 0) {
    const unreadable = path.join(tmpDir, `${runId}-unreadable-profiles`);
    fs.mkdirSync(unreadable, { recursive: true });
    created.push(unreadable);
    fs.chmodSync(unreadable, 0o000);
    try { await check(unreadable); } finally { fs.chmodSync(unreadable, 0o700); }
  }
});

test('accountBaseURLInPatch ignores baseURL text inside block scalars and nested maps', () => {
  const notes = [
    '- id: llm-deepseek-account',
    '  config:',
    '    notes: |',
    '      baseURL: https://api.deepseek.com',
    '    enabled: true',
  ].join('\n');
  assert.equal(accountBaseURLInPatch(notes), false);
  const notesWithReal = [
    '- id: llm-deepseek-account',
    '  config:',
    '    notes: |-',
    '      baseURL: https://api.deepseek.com',
    '    baseURL: https://account.deepseek.com',
  ].join('\n');
  assert.equal(accountBaseURLInPatch(notesWithReal), true);
  const nested = '- id: llm-deepseek-account\n  config:\n    providers:\n      gw:\n        baseURL: https://gw.example\n';
  assert.equal(accountBaseURLInPatch(nested), false);
  const scalarField = '- id: llm-deepseek-account\n  config:\n    baseURL: |\n      https://api.deepseek.com\n';
  assert.notEqual(accountBaseURLInPatch(scalarField), true, 'a block scalar baseURL is unknown, never a confirmed override');
});

test('accountBaseURLInPatch reads flow-style account rows and preserves quoted/nested-insert forms', () => {
  assert.equal(accountBaseURLInPatch("- id: llm-deepseek-account\n  config: {baseURL: 'https://api.deepseek.com'}\n"), true);
  assert.equal(accountBaseURLInPatch("[{id: 'llm-deepseek-account', config: {baseURL: 'https://api.deepseek.com'}}]\n"), true);
  assert.equal(accountBaseURLInPatch("{llm-deepseek-account: {baseURL: 'https://api.deepseek.com'}}\n"), true);
  assert.equal(accountBaseURLInPatch("[{id: llm-deepseek-account, config: {enabled: true}}]\n"), false);
  assert.equal(accountBaseURLInPatch('- insert:\n    - id: "llm-deepseek-account"\n      config:\n        baseURL: https://api.deepseek.com\n'), true);
  assert.equal(accountBaseURLInPatch('[{"id": "llm-deepseek-account", "config": {"baseURL": "https://api.deepseek.com"}}]\n'), true);
  assert.equal(accountBaseURLInPatch('# comments only\n'), null);
});

test('doctor CLI ignores baseURL text inside an account block scalar', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('account-notes-token');
  const configPath = writeConfig('account-notes.json', guardConfig(port, { auditFile: tmpFile('account-notes-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = writeProfiles('account-notes-profiles', { desktop: [
    '- id: llm-deepseek-account',
    '  config:',
    '    notes: |',
    '      baseURL: https://api.deepseek.com',
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: http://127.0.0.1:' + port,
  ].join('\n') + '\n' });
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.accountRoutes, []);
  assert.equal(parsed.findings.some(f => f.code === 'account-guard-override'), false);
  assert.equal(parsed.protected, true);
});

test('doctor CLI reports a flow-style account baseURL override', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('account-flow-token');
  const configPath = writeConfig('account-flow.json', guardConfig(port, { auditFile: tmpFile('account-flow-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = writeProfiles('account-flow-profiles', { desktop: "- id: llm-deepseek-account\n  config: {baseURL: 'https://api.deepseek.com'}\n" });
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--json']);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.deepEqual(parsed.accountRoutes, [{ route: 'dsh:desktop:account' }]);
  assert.equal(parsed.findings.some(f => f.code === 'account-guard-override' && f.severity === 'error'), true);
});

test('doctor CLI treats an unparseable account patch as unknown, not direct or override', async () => {
  const port = await freePort();
  const tokenFile = writeToken('account-unknown-token');
  const configPath = writeConfig('account-unknown.json', guardConfig(port));
  const profiles = writeProfiles('account-unknown-profiles', { desktop: [
    '- id: llm-deepseek-account',
    '  config:',
    '    baseURL: https://api.deepseek.com',
    '---',
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: http://127.0.0.1:' + port,
  ].join('\n') + '\n' });
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.routes, null);
  assert.equal(parsed.protected, null);
  assert.equal(parsed.accountRoutes, null);
  assert.equal(parsed.findings.some(f => f.code === 'routes-unknown' && f.severity === 'info'), true);
  assert.equal(parsed.findings.some(f => ['account-guard-override', 'unprotected', 'fail-closed', 'stopped'].includes(f.code)), false);
  const text = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles]);
  assert.equal(text.status, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /account: unknown/);
  assert.match(text.stdout, /routes: unknown/);
  assert.doesNotMatch(text.stdout, /account: direct/);
});
