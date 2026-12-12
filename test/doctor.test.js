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
import { doctorFindings, protectedState, configHashOf } from '../src/doctor.js';
import { loadConfig } from '../src/config.js';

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

function modelsFile(name, port, provider = 'deepseek') {
  return tmpFile(name, JSON.stringify({ providers: { [provider]: { baseUrl: `http://127.0.0.1:${port}/r/${provider}/v1` } } }));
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
  const models = modelsFile('dead-models.json', port);
  const token = writeToken('dead-token');
  const res = await runDoctor(['--config', config, '--models', models, '--token', token, '--no-dsh']);
  assert.equal(res.status, 1);
  assert.match(res.stdout, /\[error\] fail-closed/);
  assert.match(res.stdout, /route: pi:deepseek guarded/);
});

test('doctor exits 0 for a running, verified guard with a guarded Pi route', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('ok-token');
  const configPath = writeConfig('ok.json', guardConfig(port, { auditFile: tmpFile('ok-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const models = modelsFile('ok-models.json', port);

  const res = await runDoctor(['--config', configPath, '--models', models, '--token', tokenFile, '--no-dsh']);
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

test('a Pi route on another guard port still counts as guarded', async (t) => {
  // The Pi extension normally talks to its own instance (8788) while the DSH bundle listens on config.port:
  // port-bound matching called that route `direct` and produced a false `unprotected` warning.
  const port = await freePort();
  const otherPort = await freePort();
  const tokenFile = writeToken('other-port-token');
  const configPath = writeConfig('other-port.json', guardConfig(port, { auditFile: tmpFile('other-port-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const models = modelsFile('other-port-models.json', otherPort);
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--models', models, '--no-dsh']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, new RegExp('route: pi:deepseek guarded http://127.0.0.1:' + otherPort + '/r/deepseek/v1'));
  assert.doesNotMatch(res.stdout, /unprotected/);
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
  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--models', path.join(tmpDir, `${runId}-none.json`)]);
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

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--models', path.join(tmpDir, `${runId}-none.json`)]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /route: dsh:desktop direct/);
  assert.match(res.stdout, /\[warn\] unprotected/);
});

test('the Orca acp profile patch pointing at the guard counts as a guarded route', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('orca-token');
  const configPath = writeConfig('orca.json', guardConfig(port, { auditFile: tmpFile('orca-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = path.join(tmpDir, `${runId}-orca-profiles`);
  fs.mkdirSync(path.join(profiles, 'acp'), { recursive: true });
  created.push(profiles);
  fs.writeFileSync(path.join(profiles, 'acp', 'cordis.patch.yml'), `- id: llm-deepseek\n  config:\n    baseURL: http://127.0.0.1:${port}\n`);

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--models', path.join(tmpDir, `${runId}-none.json`)]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, new RegExp('route: dsh:acp guarded http://127.0.0.1:' + port));
  assert.doesNotMatch(res.stdout, /unprotected/);
});

test('an Orca acp patch pointing elsewhere is reported as unprotected', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('orca-direct-token');
  const configPath = writeConfig('orca-direct.json', guardConfig(port, { auditFile: tmpFile('orca-direct-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const profiles = path.join(tmpDir, `${runId}-orca-direct-profiles`);
  fs.mkdirSync(path.join(profiles, 'acp'), { recursive: true });
  created.push(profiles);
  fs.writeFileSync(path.join(profiles, 'acp', 'cordis.patch.yml'), '- id: llm-deepseek\n  config:\n    baseURL: https://api.deepseek.com\n');

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--models', path.join(tmpDir, `${runId}-none.json`)]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /route: dsh:acp direct https:\/\/api\.deepseek\.com/);
  assert.match(res.stdout, /\[warn\] unprotected/);
});

test('doctor --json is machine-readable and never prints the token', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('json-token');
  const configPath = writeConfig('json.json', guardConfig(port, { auditFile: tmpFile('json-audit.jsonl', '') }));
  const guard = await startServer(loadConfig(configPath), { tokenFile });
  t.after(() => guard.close());
  const models = modelsFile('json-models.json', port);

  const res = await runDoctor(['--config', configPath, '--models', models, '--token', tokenFile, '--no-dsh', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.health.guard, true);
  assert.equal(parsed.routes.some(r => r.route === 'pi:deepseek' && r.guarded), true);
  assert.deepEqual(parsed.accountRoutes, []);
  assert.equal(typeof parsed.deepseekBaseUrl, 'boolean');
  assert.equal(parsed.protected, true, 'verified mask guard behind a guarded route');
  assert.equal(res.stdout.includes(fs.readFileSync(tokenFile, 'utf8')), false);
});

test('doctor reports an account baseURL override and fails the check', async (t) => {
  const port = await freePort();
  const tokenFile = writeToken('account-cli-token');
  const configPath = writeConfig('account-cli.json', guardConfig(port, { auditFile: tmpFile('account-cli-audit.jsonl', '') }));
  const profiles = path.join(tmpDir, `${runId}-account-cli-profiles`);
  fs.mkdirSync(path.join(profiles, 'acp'), { recursive: true });
  created.push(profiles);
  fs.writeFileSync(path.join(profiles, 'acp', 'cordis.patch.yml'), '- id: llm-deepseek-account\n  config:\n    baseURL: https://api.deepseek.com\n');

  const res = await runDoctor(['--config', configPath, '--token', tokenFile, '--profiles', profiles, '--models', path.join(tmpDir, `${runId}-none.json`)]);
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
