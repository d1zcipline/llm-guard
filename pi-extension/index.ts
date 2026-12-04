// Pi extension: start llm-guard when the first Pi session opens,
// stop it when the last Pi session quits. Uses a PID-presence refcount in a
// per-user temp dir, so several Pi processes/subagents share one guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
let config = {};
try { config = JSON.parse(fs.readFileSync(path.join(extensionDir, 'config.json'), 'utf8')); } catch { /* defaults below */ }

// Prefer the real path: the extension is normally a symlink from ~/.pi/agent/extensions.
function resolveGuardDir() {
  if (config.dir) return config.dir;
  try {
    const real = fs.realpathSync(extensionDir);
    const parent = path.resolve(real, '..');
    if (fs.existsSync(path.join(parent, 'src', 'server.js'))) return parent;
  } catch { /* fall through */ }
  return path.resolve(extensionDir, '..');
}
const guardDir = resolveGuardDir();
const port = Number(config.port) || 8788;
const manage = config.manage !== false;
const startTimeoutMs = Number(config.startTimeoutMs) || 8000;
const stopTimeoutMs = Number(config.stopTimeoutMs) || 2500;
const modelsPath = config.models || path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'models.json');

const base = 'http://127.0.0.1:' + port;
const runtimeDir = path.join(os.tmpdir(), 'llm-guard-pi-' + (process.getuid?.() ?? 'u') + '-' + port);
const presenceFile = path.join(runtimeDir, process.pid + '.json');
const ownerFile = path.join(runtimeDir, 'owner.json');
const lockFile = path.join(runtimeDir, 'start.lock');
const stopLockFile = path.join(runtimeDir, 'stop.lock');
const logFile = path.join(runtimeDir, 'guard.log');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function log(message) {
  try {
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(logFile, new Date().toISOString() + ' [pi ' + process.pid + '] ' + message + '\n');
  } catch { /* logging must never break a session */ }
}

async function healthy() {
  try {
    const response = await fetch(base + '/', { signal: AbortSignal.timeout(800) });
    const body = await response.json();
    return body?.ok === true && body?.guard === 'llm-guard';
  } catch { return false; }
}

// Disabled proxy (make pi-off) leaves no /r/ baseUrl in models.json: do not start a guard nobody uses.
function routingEnabled() {
  try {
    const text = fs.readFileSync(modelsPath, 'utf8');
    return text.includes('127.0.0.1:' + port + '/r/') || text.includes('localhost:' + port + '/r/');
  } catch { return false; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function listenerPid() {
  try {
    const result = spawnSync('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
    const first = (result.stdout || '').trim().split('\n')[0];
    return Number(first) || 0;
  } catch { return 0; }
}

function psCommand(pid) {
  try {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : '';
  } catch { return ''; }
}

function writePresence() {
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runtimeDir, 0o700);
  fs.writeFileSync(presenceFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
}

function removePresence() { try { fs.rmSync(presenceFile, { force: true }); } catch { /* ignore */ } }

function activeSessions() {
  let names = [];
  try { names = fs.readdirSync(runtimeDir); } catch { return []; }
  const active = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = path.join(runtimeDir, name);
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fs.rmSync(file, { force: true }); continue; }
    const pid = Number(data?.pid) || Number(name.slice(0, -5));
    if (pid === process.pid) { active.push(pid); continue; }
    if (alive(pid)) active.push(pid);
    else fs.rmSync(file, { force: true });
  }
  return active;
}

async function waitHealthy(timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await healthy()) return true;
    await sleep(150);
  }
  return false;
}

async function startIfNeeded() {
  if (!manage) return;
  if (await healthy()) return;
  if (fs.existsSync(lockFile)) {
    if (await waitHealthy(Math.min(startTimeoutMs, 3000))) return;
    try {
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs > 15000) fs.rmdirSync(lockFile);
    } catch { /* another starter is working */ }
  }
  try { fs.mkdirSync(lockFile); } catch { await waitHealthy(startTimeoutMs); return; }
  try {
    if (await healthy()) return;
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(logFile, 'a');
    log('starting ' + guardDir + ' on ' + port);
    // Separate audit file from DSH's guard: two writers and a 10MB rotation race otherwise corrupt the log.
    const auditFile = config.auditFile ? path.resolve(guardDir, config.auditFile) : path.join(guardDir, 'audit-pi-' + port + '.jsonl');
    const child = spawn(config.node || process.execPath, ['src/server.js', '--port', String(port), '--audit-file', auditFile], {
      cwd: guardDir,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: process.env,
    });
    child.unref();
    fs.closeSync(fd);
    // Provisional ownership: if this Pi process dies mid-start, the last session can still stop the guard it spawned.
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: child.pid, port, startedAt: Date.now() }), { mode: 0o600 });
    const started = await waitHealthy(startTimeoutMs);
    if (!started) {
      log('guard did not become healthy');
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
      fs.rmSync(ownerFile, { force: true });
      return;
    }
    await sleep(150);
    const ownerPid = listenerPid();
    if (ownerPid && ownerPid !== child.pid && alive(ownerPid)) {
      log('another instance owns :' + port + ' (pid ' + ownerPid + ')');
      fs.rmSync(ownerFile, { force: true });
      return;
    }
    if (!alive(child.pid)) { log('guard exited during startup'); fs.rmSync(ownerFile, { force: true }); return; }
    log('started pid=' + child.pid);
  } finally {
    try { fs.rmdirSync(lockFile); } catch { /* already gone */ }
  }
}

function acquireStopLock() {
  try { fs.mkdirSync(stopLockFile); return true; } catch {
    try {
      const stat = fs.statSync(stopLockFile);
      if (Date.now() - stat.mtimeMs > 10000) {
        fs.rmdirSync(stopLockFile);
        fs.mkdirSync(stopLockFile);
        return true;
      }
    } catch { /* another stop is working */ }
    return false;
  }
}

async function stopIfIdle() {
  removePresence();
  if (!manage) return;
  if (!acquireStopLock()) return;
  try {
    const active = activeSessions();
    if (active.length) { log('sessions still active: ' + active.join(',')); return; }
    let owner;
    try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { return; }
    const pid = Number(owner?.pid);
    if (!pid || !alive(pid)) { fs.rmSync(ownerFile, { force: true }); return; }
    const listener = listenerPid();
    if (listener && listener !== pid) { log('port owned by ' + listener + ', leaving pid ' + pid); fs.rmSync(ownerFile, { force: true }); return; }
    const command = psCommand(pid);
    if (!command.includes('src/server.js') || !command.includes(String(port))) { log('pid ' + pid + ' is not the guard, leaving it'); fs.rmSync(ownerFile, { force: true }); return; }
    log('stopping pid=' + pid);
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    const end = Date.now() + stopTimeoutMs;
    while (Date.now() < end && alive(pid)) await sleep(100);
    if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    fs.rmSync(ownerFile, { force: true });
  } finally {
    try { fs.rmdirSync(stopLockFile); } catch { /* already gone */ }
  }
}

export default function (pi) {
  let participating = false;

  // Register defensively: a future Pi that renames an event should disable one hook, not the whole extension.
  const subscribe = (event, handler) => {
    try {
      if (typeof pi.on !== 'function') throw new Error('pi.on is not available');
      pi.on(event, handler);
    } catch (error) {
      log('cannot subscribe to ' + event + ': ' + (error?.message || error));
    }
  };
  const participate = () => {
    if (participating) return;
    writePresence();
    participating = true;
  };

  subscribe('session_start', async (_event, ctx) => {
    try {
      if (!routingEnabled()) { log('routing disabled in ' + modelsPath + '; not starting'); return; }
      participate();
      // A quitting session may be stopping the shared guard; wait for it, then restart if needed.
      for (let i = 0; i < 30 && fs.existsSync(stopLockFile); i++) await sleep(100);
      await startIfNeeded();
      log('session_start: guard ' + (await healthy() ? 'up' : 'down') + ' on :' + port);
      if (!(await healthy()) && ctx.hasUI) {
        ctx.ui.notify('llm-guard не запустился; лог: ' + logFile, 'error');
      }
    } catch (error) {
      log('session_start error: ' + (error?.stack || error));
    }
  });

  // Safety net: session_start may be missed and the guard may die mid-session (config edit, crash, manual kill).
  subscribe('agent_start', async () => {
    try {
      if (!routingEnabled()) return;
      participate();
      await startIfNeeded();
    } catch (error) {
      log('agent_start error: ' + (error?.stack || error));
    }
  });

  subscribe('session_shutdown', async (event) => {
    try {
      // reload/new/resume/fork keep the process (and the next session) alive.
      if (event?.reason && event.reason !== 'quit') return;
      if (!participating) return;
      participating = false;
      await stopIfIdle();
    } catch (error) {
      log('session_shutdown error: ' + (error?.stack || error));
    }
  });

  try {
    pi.registerCommand('guard', {
      description: 'llm-guard status: health, active Pi sessions, owner',
      handler: async (_args, ctx) => {
        try {
          const up = await healthy();
          const active = activeSessions();
          let owner = 'manual/external';
          try { owner = 'managed pid=' + JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pid; } catch { /* none */ }
          const text = 'llm-guard :' + port + ' ' + (up ? 'up' : 'down') + '; sessions=' + active.length + '; ' + owner + '; log=' + logFile;
          ctx.ui.notify(text, up ? 'info' : 'warning');
        } catch (error) {
          log('command error: ' + (error?.stack || error));
        }
      },
    });
  } catch (error) {
    log('cannot register /guard: ' + (error?.message || error));
  }
}