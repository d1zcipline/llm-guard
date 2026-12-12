// Stage 1: `make pi-install` must be idempotent, must not overwrite somebody else's extension directory, and must
// generate a config that follows the guard config's port instead of pinning one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertMode, canSymlink, gate, isWindows } from '../../test/support/platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const installer = path.join(repoRoot, 'scripts', 'pi-install.mjs');
const extensionSource = path.join(repoRoot, 'pi-extension');

// Pi itself is not required: the installer is driven against temp dirs with a stand-in `pi`.
// What a stock Windows host cannot provide is a symlink without Developer Mode/elevation and a
// `#!/bin/sh` stand-in for the CLI, so only those cases are gated (with a printed reason).
const noSymlink = canSymlink() ? null : 'creating a symlink needs Developer Mode or an elevated shell on Windows';
const noPosixShell = isWindows ? 'the --package tests drive a `#!/bin/sh` stand-in for the pi CLI' : null;

const tmpDirs = [];
function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
process.on('exit', () => { for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } } });

function sandbox({ port = 8787 } = {}) {
  const root = tmpDir('llm-guard-install-');
  const source = path.join(root, 'pi-extension');
  fs.mkdirSync(source);
  fs.copyFileSync(path.join(extensionSource, 'index.ts'), path.join(source, 'index.ts'));
  const agent = path.join(root, 'agent');
  fs.mkdirSync(agent);
  const models = path.join(agent, 'models.json');
  fs.writeFileSync(models, JSON.stringify({ providers: {} }));
  const guardConfig = path.join(root, 'config.json');
  fs.writeFileSync(guardConfig, JSON.stringify({
    port,
    mode: 'mask',
    routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com', piProvider: 'deepseek' } },
  }));
  return { root, source, agent, models, guardConfig, target: path.join(agent, 'extensions', 'llm-guard') };
}

function install(sb, extra = [], env = {}) {
  return spawnSync(process.execPath, [
    installer,
    '--source', sb.source,
    '--target', sb.target,
    '--guard-config', sb.guardConfig,
    '--models', sb.models,
    ...extra,
  ], { encoding: 'utf8', env: { ...process.env, PI_CODING_AGENT_DIR: sb.agent, ...env } });
}

// A stand-in for the `pi` CLI: records argv and exits 0, so package-mode wiring is testable without Pi installed.
function fakePi(dir) {
  const file = path.join(dir, 'pi');
  fs.writeFileSync(file, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PI_ARGS_FILE"\n', { mode: 0o755 });
  return file;
}

test('install links the extension and generates a config without a pinned port', gate(noSymlink), (t) => {
  const sb = sandbox();
  const res = install(sb);
  assert.equal(res.status, 0, res.stderr);

  assert.equal(fs.lstatSync(sb.target).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(sb.target), fs.realpathSync(sb.source));

  const configPath = path.join(sb.source, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(config.dir, fs.realpathSync(sb.source));
  assert.equal('port' in config, false, 'the port must come from the guard config, not be pinned here');
  assertMode(t, configPath, 0o600);
  assert.match(res.stdout, /make pi-on/);
});

test('install is idempotent and reports the existing link', gate(noSymlink), () => {
  const sb = sandbox();
  assert.equal(install(sb).status, 0);
  const second = install(sb);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already installed/);
  assert.equal(fs.realpathSync(sb.target), fs.realpathSync(sb.source));
});

test('install refuses to replace a real directory and leaves it intact', () => {
  const sb = sandbox();
  fs.mkdirSync(sb.target, { recursive: true });
  fs.writeFileSync(path.join(sb.target, 'index.ts'), '// somebody else\'s extension\n');

  const res = install(sb);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /is not a symlink/);
  assert.equal(fs.lstatSync(sb.target).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(sb.target, 'index.ts'), 'utf8'), '// somebody else\'s extension\n');
});

test('install refuses to move an existing link that points somewhere else', gate(noSymlink), () => {
  const sb = sandbox();
  const elsewhere = tmpDir('llm-guard-install-other-');
  fs.mkdirSync(path.dirname(sb.target), { recursive: true });
  fs.symlinkSync(elsewhere, sb.target, 'dir');

  const res = install(sb);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /already points at/);
  assert.equal(fs.realpathSync(sb.target), fs.realpathSync(elsewhere));
});

test('--dry-run writes nothing', () => {
  const sb = sandbox();
  const res = install(sb, ['--dry-run']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /would: /);
  assert.equal(fs.existsSync(sb.target), false);
  assert.equal(fs.existsSync(path.join(sb.source, 'config.json')), false);
});

test('--uninstall removes only the symlink and leaves models.json alone', gate(noSymlink), () => {
  const sb = sandbox();
  assert.equal(install(sb).status, 0);
  const before = fs.readFileSync(sb.models, 'utf8');

  const res = install(sb, ['--uninstall']);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(sb.target), false);
  assert.equal(fs.readFileSync(sb.models, 'utf8'), before);
});

test('--package installs through `pi install <repo>` instead of a symlink', gate(noPosixShell), () => {
  const sb = sandbox();
  const bin = fakePi(sb.root);
  const argsFile = path.join(sb.root, 'pi-args');
  const res = install(sb, ['--package', '--pi', bin], { PI_ARGS_FILE: argsFile });

  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), ['install', path.resolve(sb.source, '..')]);
  assert.equal(fs.existsSync(sb.target), false, 'the package flow must not also create a symlink');
  assert.equal(fs.existsSync(path.join(sb.source, 'config.json')), true);
  assert.match(res.stdout, /installed as a Pi package/);
});

test('--package --uninstall removes the package through `pi remove <repo>`', gate(noPosixShell), () => {
  const sb = sandbox();
  const bin = fakePi(sb.root);
  const argsFile = path.join(sb.root, 'pi-args');
  const res = install(sb, ['--package', '--uninstall', '--pi', bin], { PI_ARGS_FILE: argsFile });

  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(fs.readFileSync(argsFile, 'utf8').trim().split('\n'), ['remove', path.resolve(sb.source, '..')]);
});

test('--package fails clearly when the pi binary is missing', () => {
  const sb = sandbox();
  const res = install(sb, ['--package', '--pi', path.join(sb.root, 'no-such-pi')]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /pi binary not found/);
});

test('symlink install warns when the same repo is already a Pi package', gate(noSymlink), () => {
  const sb = sandbox();
  const settings = path.join(sb.agent, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ packages: [path.resolve(sb.source, '..')] }));
  const res = install(sb);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /already configured as a Pi package/);
});

test('--package warns when a symlink install is still present', gate(noSymlink || noPosixShell), () => {
  const sb = sandbox();
  assert.equal(install(sb).status, 0);
  const bin = fakePi(sb.root);
  const res = install(sb, ['--package', '--pi', bin], { PI_ARGS_FILE: path.join(sb.root, 'pi-args') });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /symlink install exists/);
});
