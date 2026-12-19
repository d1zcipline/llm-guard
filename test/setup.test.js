// Stage 7: the wizard must reject an invalid config before writing, keep a backup, and never erase untouched settings.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { assertMode } from './support/platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const setupScript = path.join(repoRoot, 'scripts', 'setup.mjs');
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
const created = [];
after(() => { for (const entry of created) { try { fs.rmSync(entry, { recursive: true, force: true }); } catch { /* best effort */ } } });

function tmpPath(name) {
  const file = path.join(tmpDir, `${runId}-${name}`);
  created.push(file);
  return file;
}

function runSetup(args) {
  return spawnSync(process.execPath, [setupScript, ...args], { encoding: 'utf8', input: '' });
}

test('setup writes a validated config from flags', (t) => {
  const target = tmpPath('fresh.json');
  const res = runSetup(['--yes', '--config', target, '--port', '8799', '--mode', 'audit', '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com']);
  assert.equal(res.status, 0, res.stderr);
  assertMode(t, target, 0o600);

  const cfg = loadConfig(target);
  assert.equal(cfg.port, 8799);
  assert.equal(cfg.mode, 'audit');
  assert.equal(cfg.upstreams.openai.baseURL, 'https://api.example.com/v1');
  assert.equal(cfg.upstreams.anthropic.baseURL, 'https://api.example.com');
});

test('setup refuses to replace an existing config without --force', () => {
  const target = tmpPath('keep.json');
  const first = runSetup(['--yes', '--config', target, '--port', '8799', '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com']);
  assert.equal(first.status, 0, first.stderr);
  const before = fs.readFileSync(target, 'utf8');

  const second = runSetup(['--yes', '--config', target, '--port', '8800']);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists/);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
});

test('setup --force keeps a 0600 backup and preserves settings it was not asked to change', (t) => {
  const target = tmpPath('backup.json');
  const secret = tmpPath('secrets.env');
  fs.writeFileSync(secret, 'CANARY=keepme12345\n', { mode: 0o600 });
  assert.equal(runSetup(['--yes', '--config', target, '--port', '8799', '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com', '--secret-file', secret]).status, 0);

  const res = runSetup(['--yes', '--force', '--config', target, '--port', '8801']);
  assert.equal(res.status, 0, res.stderr);
  const cfg = loadConfig(target);
  assert.equal(cfg.port, 8801);
  assert.deepEqual(cfg.secretFiles, [secret]);
  assert.equal(cfg.upstreams.openai.baseURL, 'https://api.example.com/v1');

  const backups = fs.readdirSync(path.dirname(target)).filter(name => name.startsWith(path.basename(target) + '.bak-'));
  assert.equal(backups.length >= 1, true);
  const backup = path.join(path.dirname(target), backups[0]);
  created.push(backup);
  assertMode(t, backup, 0o600);
});

test('setup rejects an invalid upstream and leaves the previous file untouched', () => {
  const target = tmpPath('invalid.json');
  assert.equal(runSetup(['--yes', '--config', target, '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com']).status, 0);
  const before = fs.readFileSync(target, 'utf8');

  const res = runSetup(['--yes', '--force', '--config', target, '--anthropic', 'ftp://not-http']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /config rejected/);
  assert.equal(fs.readFileSync(target, 'utf8'), before);
  assert.equal(fs.readdirSync(path.dirname(target)).some(name => name.startsWith(path.basename(target) + '.tmp-')), false);
});

test('setup --no-tools removes upstreams.tools and keeps the other settings', () => {
  const target = tmpPath('no-tools.json');
  const secret = tmpPath('no-tools-secrets.env');
  fs.writeFileSync(secret, 'CANARY=keepme12345\n', { mode: 0o600 });
  const first = runSetup(['--yes', '--config', target, '--port', '8799', '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com', '--tools', 'https://tools.example.com', '--secret-file', secret]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(loadConfig(target).upstreams.tools.baseURL, 'https://tools.example.com');

  const res = runSetup(['--yes', '--force', '--config', target, '--no-tools']);
  assert.equal(res.status, 0, res.stderr);
  const cfg = loadConfig(target);
  assert.equal('tools' in cfg.upstreams, false);
  assert.deepEqual(cfg.secretFiles, [secret]);
  assert.equal(cfg.port, 8799);
  assert.equal(cfg.upstreams.openai.baseURL, 'https://api.example.com/v1');
});

test('setup --clear-secret-files empties secretFiles and keeps upstreams.tools', () => {
  const target = tmpPath('clear-secrets.json');
  const secret = tmpPath('clear-secrets.env');
  fs.writeFileSync(secret, 'CANARY=keepme12345\n', { mode: 0o600 });
  const first = runSetup(['--yes', '--config', target, '--port', '8799', '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com', '--tools', 'https://tools.example.com', '--secret-file', secret]);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(loadConfig(target).secretFiles, [secret]);

  const res = runSetup(['--yes', '--force', '--config', target, '--clear-secret-files']);
  assert.equal(res.status, 0, res.stderr);
  const cfg = loadConfig(target);
  assert.deepEqual(cfg.secretFiles, []);
  assert.equal(cfg.upstreams.tools.baseURL, 'https://tools.example.com');
  assert.equal(cfg.port, 8799);
  assert.equal(cfg.upstreams.anthropic.baseURL, 'https://api.example.com');
});

test('setup without clearing flags preserves secretFiles and upstreams.tools', () => {
  const target = tmpPath('preserve-both.json');
  const secret = tmpPath('preserve-both.env');
  fs.writeFileSync(secret, 'CANARY=keepme12345\n', { mode: 0o600 });
  const first = runSetup(['--yes', '--config', target, '--port', '8799', '--openai', 'https://api.example.com/v1', '--anthropic', 'https://api.example.com', '--tools', 'https://tools.example.com', '--secret-file', secret]);
  assert.equal(first.status, 0, first.stderr);

  const res = runSetup(['--yes', '--force', '--config', target, '--port', '8802']);
  assert.equal(res.status, 0, res.stderr);
  const cfg = loadConfig(target);
  assert.equal(cfg.port, 8802);
  assert.equal(cfg.upstreams.tools.baseURL, 'https://tools.example.com');
  assert.deepEqual(cfg.secretFiles, [secret]);
});

test('setup usage documents the explicit clearing flags', () => {
  const res = runSetup(['--help']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--no-tools/);
  assert.match(res.stdout, /--clear-secret-files/);
});

test('test runner does not delete foreign files in test/.tmp', () => {
  const fakeRoot = tmpPath('runner');
  fs.mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, 'test'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'test.mjs'), path.join(fakeRoot, 'scripts', 'test.mjs'));
  fs.writeFileSync(path.join(fakeRoot, 'test', 'ok.test.js'), "import { test } from 'node:test'; test('ok', () => {});\n");
  const sentinel = path.join(fakeRoot, 'test', '.tmp', 'foreign-sentinel');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'keep');

  const res = spawnSync(process.execPath, [path.join(fakeRoot, 'scripts', 'test.mjs')], { cwd: fakeRoot, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(fs.existsSync(sentinel), true);
});
