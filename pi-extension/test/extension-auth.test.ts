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
function extensionDir({ port, dir, manage = false }) {
  const target = tmpDir('llm-guard-pi-ext-');
  fs.copyFileSync(extensionSource, path.join(target, 'index.ts'));
  fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ type: 'module' }));
  const models = path.join(target, 'models.json');
  fs.writeFileSync(models, JSON.stringify({ providers: { deepseek: { baseURL: 'http://127.0.0.1:' + port + '/r/deepseek' } } }));
  fs.writeFileSync(path.join(target, 'config.json'), JSON.stringify({ dir, port, manage, models }));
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
  return { notes, ctx: { hasUI: true, ui: { notify: (text, level) => notes.push({ text, level }) } } };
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

test('a real guard holding the repo token verifies', async () => {
  const port = await freePort();
  fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  const auditFile = path.join(tmpDir('llm-guard-pi-audit-'), 'audit.jsonl');
  const guard = await startServer({
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:1' }, openai: { baseURL: 'http://127.0.0.1:1' } },
    auditFile,
  }, { tokenFile: path.join(repoRoot, '.guard-token') });
  try {
    const extension = await loadExtension(extensionDir({ port, dir: repoRoot }));
    const { pi, handlers, commands } = fakePi();
    const { ctx, notes } = fakeContext();
    extension(pi);
    await handlers.get('session_start')({}, ctx);

    const log = readLog(port);
    assert.match(log, /session_start: guard up \(verified\)/);
    assert.equal(notes.length, 0, 'a verified guard produces no notifications');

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
  try {
    // No .guard-token in the configured dir: the extension cannot authenticate anything on the port.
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
    await closeServer(squatted);
    fs.rmSync(runtimeDir(port), { recursive: true, force: true });
  }
});

test('the runtime log is user-only, including a log left 0644 by an older run', async () => {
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

    assert.equal(fs.statSync(stale).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(stale, 'utf8'), /stale line/);
  } finally {
    await closeServer(squatted);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
