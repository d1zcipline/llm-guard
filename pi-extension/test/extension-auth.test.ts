// G3/G6: an instance on the configured port is used only after the A2 challenge-response proof with .guard-token.
// The extension is copied into a temp dir (its config resolves `dir` to this repo) so each test gets its own port,
// runtime dir and module instance without touching ~/.pi/agent/extensions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../../src/server.js';
import { guardServerArgs } from '../index.ts';
import { assertMode } from '../../test/support/platform.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionSource = path.join(here, '..', 'index.ts');
const repoRoot = path.resolve(here, '..', '..');

const tmpDirs = [];
function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
process.on('exit', () => { for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } } });

// Runtime credential for every extension instance in this suite: never the repo-root .guard-token (R4-REV-03).
const testTokenFile = path.join(tmpDir('llm-guard-pi-token-'), '.guard-token');
fs.writeFileSync(testTokenFile, 'f'.repeat(64), { mode: 0o600 });
process.env.LLM_GUARD_TOKEN_FILE = testTokenFile;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function runtimeDir(port) {
  return path.join(os.tmpdir(), 'llm-guard-pi-' + (process.getuid?.() ?? 'u') + '-' + port);
}

// The extension reads config.json next to itself; `manage:false` keeps a test from spawning or stopping anything.
// `omitPort` exercises the guard-config fallback, `guardConfig` points at a fixture config outside the repo.
function extensionDir({ port, dir, manage = false, omitPort = false, config = {}, modelsPort = port }) {
  const target = tmpDir('llm-guard-pi-ext-');
  fs.copyFileSync(extensionSource, path.join(target, 'index.ts'));
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ type: 'module' }));
  const models = path.join(target, 'models.json');
  fs.writeFileSync(models, JSON.stringify({ providers: { deepseek: { baseURL: 'http://127.0.0.1:' + modelsPort + '/r/deepseek' } } }));
  const row = { dir, manage, models, ...config };
  if (!omitPort) row.port = port;
  fs.writeFileSync(path.join(target, 'config.json'), JSON.stringify(row));
  return target;
}

async function loadExtension(dir) {
  const module = await import(pathToFileURL(path.join(dir, 'index.ts')).href);
  return module.default;
}

function fakePi() {
  const handlers = new Map();
  const commands = new Map();
  return {
    pi: { on: (event, handler) => handlers.set(event, handler), registerCommand: (name, def) => commands.set(name, def) },
    handlers,
    commands,
  };
}

function fakeContext() {
  const notes = [];
  const statuses = [];
  return {
    notes,
    statuses,
    ctx: {
      hasUI: true,
      ui: {
        notify: (text, level) => notes.push({ text, level }),
        setStatus: (key, text) => statuses.push({ key, text }),
      },
    },
  };
}

function readLog(port) {
  try { return fs.readFileSync(path.join(runtimeDir(port), 'guard.log'), 'utf8'); } catch { return ''; }
}

// A squatter copies the health marker the extension used to trust blindly.
async function squatter(port) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, guard: 'llm-guard', version: '9.9.9', mode: 'mask' }));
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return server;
}

function closeServer(server) {
  return new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
}

test('a squatter answering the health marker does not become "guard up"', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const squatted = await squatter(port);
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot }));
    const { pi, handlers } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    const log = readLog(port);
    assert.equal(notes.filter(n => n.level === 'error').length > 0, true, 'squatter must be reported as an error');
    assert.match(log, /foreign process on :\d+ \(health without a valid authProof\)/);
    assert.doesNotMatch(log, /guard up/);
    assert.match(log, /session_start: guard unverified \(foreign or token missing\)/);
  } finally {
    await closeServer(squatted);
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('startIfNeeded leaves a foreign process alone and does not spawn a second one', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const squatted = await squatter(port);
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot, manage: true }));
    const { pi, handlers } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await handlers.get('agent_start')({}, ctx);

    const log = readLog(port);
    assert.match(log, /foreign process on :\d+/);
    assert.doesNotMatch(log, /starting /, 'the extension must not try to take the port from a foreign process');
    assert.equal(notes.some(n => n.level === 'error'), true);
    assert.ok(squatted.listening, 'the foreign process must keep running');
  } finally {
    await closeServer(squatted);
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('a real guard holding the configured token verifies', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const auditFile = path.join(tmpDir('llm-guard-pi-audit-'), 'audit.jsonl');
  const guard = await startServer({
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:1' }, openai: { baseURL: 'http://127.0.0.1:1' } },
    auditFile,
  }, { tokenFile: testTokenFile });
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot }));
    const { pi, handlers, commands } = fakePi();
    const { ctx, notes, statuses } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    const log = readLog(port);
    assert.match(log, /session_start: guard up \(verified\)/);
    assert.equal(notes.length, 0, 'a verified guard produces no notifications');
    assert.deepEqual(statuses.at(-1), { key: 'llm-guard', text: 'llm-guard :' + port + ' up' });

    await commands.get('guard').handler('', ctx);
    assert.match(notes.at(-1).text, /verified=yes/);
  } finally {
    await guard.close();
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('an unreadable token file leaves the instance unverified', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const squatted = await squatter(port);
  const previousToken = process.env.LLM_GUARD_TOKEN_FILE;
  process.env.LLM_GUARD_TOKEN_FILE = path.join(tmpDir('llm-guard-pi-missing-token-'), '.guard-token');
  try {
    // No token at the configured path: the extension cannot authenticate anything on the port.
    const extension = await loadExtension(extensionDir({ port, dir: tmpDir('llm-guard-pi-nodir-') }));
    const { pi, handlers } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    const log = readLog(port);
    assert.match(log, /cannot verify guard on :\d+: unreadable or malformed/);
    assert.doesNotMatch(log, /guard up/);
    assert.equal(notes.some(n => n.level === 'error'), true);
  } finally {
    process.env.LLM_GUARD_TOKEN_FILE = previousToken;
    await closeServer(squatted);
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('the runtime log is user-only, including a log left 0644 by an older run', async (t) => {
  const port = await freePort();
  const dir = runtimeDir(port);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = path.join(dir, 'guard.log');
  fs.writeFileSync(stale, 'stale line\n', { mode: 0o644 });
  fs.chmodSync(stale, 0o644);
  const squatted = await squatter(port);
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot }));
    const { pi, handlers } = fakePi();
    const { ctx } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    assertMode(t, stale, 0o600);
    assert.match(fs.readFileSync(stale, 'utf8'), /stale line/);
  } finally {
    await closeServer(squatted);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Stage 1: the port that pi-routes writes into models.json must be the port this extension starts on.
test('the port follows the guard config when the extension config does not pin one', async () => {
  const port = await freePort();
  const guardDir = tmpDir('llm-guard-pi-guardcfg-');
  fs.writeFileSync(path.join(guardDir, 'config.json'), JSON.stringify({ port, mode: 'mask' }));
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  try {
    const extension = await loadExtension(extensionDir({ port, dir: guardDir, omitPort: true }));
    const { pi, handlers } = fakePi();
    const { ctx } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    const log = readLog(port);
    assert.doesNotMatch(log, /routing disabled/, 'the guard-config port must keep the routing gate open');
    assert.match(log, new RegExp('session_start: guard down on :' + port));
  } finally {
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('routes pointing at another port are reported instead of silently not starting', async () => {
  const port = await freePort();
  const otherPort = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot, modelsPort: otherPort }));
    const { pi, handlers } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    const log = readLog(port);
    assert.match(log, new RegExp('routes point at :' + otherPort));
    assert.equal(notes.some(n => n.level === 'error' && /models\.json указывает|models.json/.test(n.text)), true);
  } finally {
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

// Stage 2: /guard actions must work without leaving Pi.
test('/guard setup reports config, routes and guard state', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const guardConfig = path.join(tmpDir('llm-guard-pi-setup-cfg-'), 'config.json');
  fs.writeFileSync(guardConfig, JSON.stringify({
    port,
    mode: 'mask',
    routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com', piProvider: 'deepseek' } },
  }));
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot, config: { guardConfig } }));
    const { pi, commands } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await commands.get('guard').handler('setup', ctx);

    const text = notes.at(-1).text;
    assert.equal(notes.at(-1).level, 'warning');
    assert.match(text, /dir=/);
    assert.match(text, new RegExp('port=' + port));
    assert.match(text, /config=ok/);
    assert.match(text, /guard=down/);
  } finally {
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('/guard on binds Pi providers to the guard port and /guard off restores them', async () => {
  const port = await freePort();
  const guardDir = tmpDir('llm-guard-pi-guardcfg-');
  const guardConfig = path.join(guardDir, 'config.json');
  fs.writeFileSync(guardConfig, JSON.stringify({
    port,
    mode: 'mask',
    routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com', piProvider: 'deepseek' } },
  }));
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  try {
    const ext = extensionDir({ port, dir: repoRoot, config: { guardConfig } });
    const models = path.join(ext, 'models.json');
    fs.writeFileSync(models, JSON.stringify({ providers: { deepseek: { baseUrl: 'https://api.deepseek.com' } } }));
    const extension = await loadExtension(ext);
    const { pi, commands } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);

    await commands.get('guard').handler('on', ctx);
    assert.match(notes.at(-1).text, /включены/);
    assert.equal(JSON.parse(fs.readFileSync(models, 'utf8')).providers.deepseek.baseUrl, 'http://127.0.0.1:' + port + '/r/deepseek/v1');

    await commands.get('guard').handler('off', ctx);
    assert.match(notes.at(-1).text, /выключены/);
    assert.equal(JSON.parse(fs.readFileSync(models, 'utf8')).providers.deepseek.baseUrl, 'https://api.deepseek.com');
  } finally {
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

// Pi documentation practice: a persistent footer status for state, notifications only for events.
test('session status reflects the guard state and is cleared on shutdown', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot }));
    const { pi, handlers } = fakePi();
    const { ctx, statuses } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);
    assert.deepEqual(statuses.at(-1), { key: 'llm-guard', text: 'llm-guard :' + port + ' down' });

    await handlers.get('session_shutdown')({ reason: 'quit' }, ctx);
    assert.deepEqual(statuses.at(-1), { key: 'llm-guard', text: undefined });
  } finally {
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('/guard offers TAB completion for its subcommands', async () => {
  const port = await freePort();
  const extension = await loadExtension(extensionDir({ port, dir: repoRoot }));
  const { pi, commands } = fakePi();
  extension(pi);
  const completion = commands.get('guard').getArgumentCompletions;
  assert.deepEqual(completion('re'), [{ value: 'restart', label: 'restart' }]);
  assert.deepEqual(completion('').map(item => item.value), ['status', 'setup', 'on', 'off', 'restart']);
  assert.equal(completion('zzz'), null);
});

test('/guard setup warns when the verified guard runs in audit mode', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const guardConfig = path.join(tmpDir('llm-guard-pi-audit-cfg-'), 'config.json');
  fs.writeFileSync(guardConfig, JSON.stringify({ port, mode: 'audit', routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com', piProvider: 'deepseek' } } }));
  const auditFile = path.join(tmpDir('llm-guard-pi-audit-log-'), 'audit.jsonl');
  const guard = await startServer({
    port,
    mode: 'audit',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:1' }, openai: { baseURL: 'http://127.0.0.1:1' } },
    auditFile,
  }, { tokenFile: testTokenFile });
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot, config: { guardConfig } }));
    const { pi, commands } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await commands.get('guard').handler('setup', ctx);
    assert.match(notes.at(-1).text, /guard=up verified mode=audit/);
    assert.equal(notes.at(-1).level, 'warning');
  } finally {
    await guard.close();
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('the spawned guard receives its config path and port', () => {
  assert.deepEqual(guardServerArgs('/x/config.json', 9000, '/tmp/audit.jsonl'), [
    'src/server.js', '/x/config.json', '--port', '9000', '--audit-file', '/tmp/audit.jsonl',
  ]);
});
