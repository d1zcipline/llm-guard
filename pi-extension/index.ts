// Pi extension: start llm-guard when the first Pi session opens,
// stop it when the last Pi session quits. Uses a PID-presence refcount in a
// per-user temp dir, so several Pi processes/subagents share one guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';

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
// Relative guardConfig is resolved from the guard directory, like every other path the extension hands to the server.
const guardConfigPath = config.guardConfig ? path.resolve(guardDir, config.guardConfig) : path.join(guardDir, 'config.json');

// One port for both halves of the wiring: pi-routes writes models.json with the guard config's port, so a fresh
// install must not start here on a different one — the guard would run but nobody would call it (fail-closed).
// An explicit port in this extension's config.json still wins (temporary second instance on another port).
function resolveGuardPort() {
  const explicit = Number(config.port);
  if (Number.isInteger(explicit) && explicit > 0 && explicit <= 65535) return explicit;
  try {
    const fromGuard = Number(JSON.parse(fs.readFileSync(guardConfigPath, 'utf8')).port);
    if (Number.isInteger(fromGuard) && fromGuard > 0 && fromGuard <= 65535) return fromGuard;
  } catch { /* no guard config yet: keep the historical default */ }
  return 8788;
}
const port = resolveGuardPort();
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
// The token file is the only proof of ownership: whoever cannot read it cannot answer a challenge.
// LLM_GUARD_TOKEN_FILE isolates tests/containers exactly as it does for the server and the DSH plugin.
const tokenFile = process.env.LLM_GUARD_TOKEN_FILE
  ? path.resolve(guardDir, process.env.LLM_GUARD_TOKEN_FILE)
  : path.join(guardDir, '.guard-token');
const GUARD_TOKEN_RE = /^[0-9a-f]{64}$/i;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);

// The server takes the config path positionally; without it the guard reads <guardDir>/config.json instead of guardConfig.
export function guardServerArgs(configPath: string, port: number, auditFile: string): string[] {
  return ['src/server.js', configPath, '--port', String(port), '--audit-file', auditFile];
}
let logFileSecured = false;
function log(message) {
  try {
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(logFile, new Date().toISOString() + ' [pi ' + process.pid + '] ' + message + '\n', { mode: 0o600 });
    // An older run created the log world-readable; user-only state must not stay that way.
    if (!logFileSecured) { fs.chmodSync(logFile, 0o600); logFileSecured = true; }
  } catch { /* logging must never break a session */ }
}

function notifyUI(ctx, text) {
  try { if (ctx?.hasUI) ctx.ui.notify(text, 'error'); } catch { /* a UI error must not break a session */ }
}

function readGuardToken() {
  try {
    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    return GUARD_TOKEN_RE.test(token) ? token : null;
  } catch { return null; }
}

function proofMatches(expected, presented) {
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// Health marker alone proves nothing: a squatter on the port can copy it and would then receive the Pi key and every
// prompt. So a fresh nonce is answered only by the process that reads the same .guard-token (A2 challenge-response).
async function probe() {
  const challenge = randomBytes(16).toString('hex');
  const token = readGuardToken();
  try {
    const response = await fetch(base + '/', {
      headers: { 'x-guard-challenge': challenge },
      signal: AbortSignal.timeout(800),
    });
    const body = await response.json();
    if (body?.ok !== true || body?.guard !== 'llm-guard') return { up: false, verified: false };
    if (!token) return { up: true, verified: false, reason: 'token', mode: body.mode };
    const expected = createHmac('sha256', token).update(challenge).digest('hex');
    return { up: true, verified: proofMatches(expected, body.authProof), mode: body.mode };
  } catch { return { up: false, verified: false }; }
}

function reportUnverified(ctx, state) {
  if (state.reason === 'token') {
    log('cannot verify guard on :' + port + ': unreadable or malformed ' + tokenFile);
    notifyUI(ctx, 'llm-guard на :' + port + ' неверифицирован: нет читаемого ' + tokenFile + '; лог: ' + logFile);
    return;
  }
  log('foreign process on :' + port + ' (health without a valid authProof)');
  notifyUI(ctx, 'llm-guard на :' + port + ' неверифицирован: порт занят чужим процессом (нет authProof); лог: ' + logFile);
}

// Ports of the guard routes present in models.json. Empty = routes are off (make pi-off / /guard off).
function routePorts() {
  let text;
  try { text = fs.readFileSync(modelsPath, 'utf8'); } catch { return []; }
  const ports = new Set();
  for (const match of text.matchAll(/(?:127\.0\.0\.1|localhost):(\d+)\/r\//g)) ports.add(Number(match[1]));
  return [...ports];
}

// Disabled proxy (make pi-off) leaves no /r/ baseUrl in models.json: do not start a guard nobody uses.
function routingEnabled() {
  return routePorts().includes(port);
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

async function waitVerified(timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if ((await probe()).verified) return true;
    await sleep(150);
  }
  return false;
}

async function startIfNeeded(ctx) {
  if (!manage) return;
  let state = await probe();
  if (state.verified) return;
  // A process that answers the health marker but cannot prove the token is somebody else's: never treat it as ours
  // and never kill it (ownership stays: only a guard this extension started is stopped).
  if (state.up) { reportUnverified(ctx, state); return; }
  if (fs.existsSync(lockFile)) {
    if (await waitVerified(Math.min(startTimeoutMs, 3000))) return;
    try {
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs > 15000) fs.rmdirSync(lockFile);
    } catch { /* another starter is working */ }
  }
  try { fs.mkdirSync(lockFile); } catch { await waitVerified(startTimeoutMs); return; }
  try {
    state = await probe();
    if (state.verified) return;
    if (state.up) { reportUnverified(ctx, state); return; }
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(logFile, 'a', 0o600);
    log('starting ' + guardDir + ' on ' + port);
    // Separate audit file from DSH's guard: two writers and a 10MB rotation race otherwise corrupt the log.
    const auditFile = config.auditFile ? path.resolve(guardDir, config.auditFile) : path.join(guardDir, 'audit-pi-' + port + '.jsonl');
    const child = spawn(config.node || process.execPath, guardServerArgs(guardConfigPath, port, auditFile), {
      cwd: guardDir,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: process.env,
    });
    child.unref();
    fs.closeSync(fd);
    // Provisional ownership: if this Pi process dies mid-start, the last session can still stop the guard it spawned.
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: child.pid, port, startedAt: Date.now() }), { mode: 0o600 });
    const started = await waitVerified(startTimeoutMs);
    if (!started) {
      log('guard did not become verified healthy');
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
    // Our own child must prove it holds the same token file before anything is reported as usable.
    const proof = await probe();
    if (!proof.verified) {
      log('guard on :' + port + ' failed the challenge-response proof');
      // This is our own child on the port but it cannot prove the token: do not leave an unowned process behind.
      try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ }
      fs.rmSync(ownerFile, { force: true });
      notifyUI(ctx, 'llm-guard на :' + port + ' не прошёл проверку authProof; лог: ' + logFile);
      return;
    }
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

// Ownership is proven by the owner file plus a matching listener and command line: a manual instance or a port
// squatter is never killed. Returns true only when this extension stopped the process it started.
async function stopOwnedGuard() {
  let owner;
  try { owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { return false; }
  const pid = Number(owner?.pid);
  if (!pid || !alive(pid)) { fs.rmSync(ownerFile, { force: true }); return false; }
  const listener = listenerPid();
  if (listener && listener !== pid) { log('port owned by ' + listener + ', leaving pid ' + pid); fs.rmSync(ownerFile, { force: true }); return false; }
  const command = psCommand(pid);
  if (!command.includes('src/server.js') || !command.includes(String(port))) { log('pid ' + pid + ' is not the guard, leaving it'); fs.rmSync(ownerFile, { force: true }); return false; }
  log('stopping pid=' + pid);
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  const end = Date.now() + stopTimeoutMs;
  while (Date.now() < end && alive(pid)) await sleep(100);
  if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  fs.rmSync(ownerFile, { force: true });
  return true;
}

async function stopIfIdle() {
  removePresence();
  if (!manage) return;
  if (!acquireStopLock()) return;
  try {
    const active = activeSessions();
    if (active.length) { log('sessions still active: ' + active.join(',')); return; }
    await stopOwnedGuard();
  } finally {
    try { fs.rmdirSync(stopLockFile); } catch { /* already gone */ }
  }
}

function notify(ctx: ExtensionContext, text: string, level: 'info' | 'warning' | 'error' = 'info') {
  try { if (ctx?.hasUI) ctx.ui.notify(text, level); } catch { /* a UI error must not break a session */ }
}

// Persistent footer state (status-line.ts pattern) instead of repeated notifications: `notify` is for events,
// `setStatus` is for "what is true now". Both are fire-and-forget and must be guarded by ctx.hasUI.
function setGuardStatus(ctx: ExtensionContext, text: string | undefined) {
  try { if (ctx?.hasUI) ctx.ui.setStatus('llm-guard', text); } catch { /* a UI error must not break a session */ }
}

function guardStateText(state: { verified?: boolean; up?: boolean } | null) {
  return 'llm-guard :' + port + ' ' + (state?.verified ? 'up' : state?.up ? 'unverified' : 'down');
}

// /guard on|off reuses the helper that owns the models.json wiring, so backup/state/original-endpoint rules stay in one place.
async function toggleRoutes(sub, ctx: ExtensionCommandContext) {
  const script = path.join(guardDir, 'scripts', 'pi-routes.mjs');
  if (!fs.existsSync(script)) return notify(ctx, 'llm-guard: не найден ' + script + '; переключите маршруты вручную (make pi-' + sub + ')', 'error');
  const args = [script, sub === 'on' ? 'apply' : 'off', '--config', guardConfigPath, '--models', modelsPath, '--state', path.join(path.dirname(modelsPath), 'models.guard-state.json'), '--port', String(port)];
  // Async exec keeps Pi's UI responsive; a sync spawn would freeze the TUI for the helper's lifetime.
  let out = '';
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, { timeout: 15000 });
    out = (stdout + stderr).trim();
  } catch (error) {
    out = String(error?.stdout ?? '') + String(error?.stderr ?? '');
    return notify(ctx, 'llm-guard: /guard ' + sub + ' не удался: ' + (out.trim().split('\n').slice(-3).join('; ') || error?.message || 'error'), 'error');
  }
  const tail = out.split('\n').filter(Boolean).slice(-3).join('; ');
  log('/guard ' + sub + ' port=' + port);
  if (sub === 'off') {
    if (manage) await stopOwnedGuard();
  } else {
    await startIfNeeded(ctx);
  }
  setGuardStatus(ctx, guardStateText(await probe()));
  notify(ctx, 'llm-guard: маршруты Pi ' + (sub === 'on' ? 'включены' : 'выключены') + (tail ? ' — ' + tail : ''));
}

// Config edits (mode, upstreams, secretFiles) are read once at proxy start: only a restart applies them.
async function restartGuard(ctx: ExtensionCommandContext) {
  if (!manage) return notify(ctx, 'llm-guard: manage=false — перезапуск не выполняется', 'warning');
  const before = await probe();
  if (before.up && !before.verified) return reportUnverified(ctx, before);
  const stopped = await stopOwnedGuard();
  if (!stopped && before.up) return notify(ctx, 'llm-guard :' + port + ' занят не нашим инстансом; перезапустите его вручную (лог: ' + logFile + ')', 'warning');
  await startIfNeeded(ctx);
  const after = await probe();
  setGuardStatus(ctx, guardStateText(after));
  notify(ctx, 'llm-guard :' + port + ' ' + (after.verified ? 'перезапущен (verified)' : 'не поднялся после рестарта') + '; лог: ' + logFile, after.verified ? 'info' : 'error');
}

async function setupReport(ctx: ExtensionCommandContext) {
  const state = await probe();
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(guardConfigPath, 'utf8')); } catch { /* missing or invalid */ }
  const routes = cfg?.routes && typeof cfg.routes === 'object'
    ? Object.entries(cfg.routes).filter(([, route]) => route && typeof route.piProvider === 'string' && route.piProvider)
    : [];
  const ports = routePorts();
  const routing = ports.includes(port) ? 'models -> guard :' + port : ports.length ? 'models -> :' + ports.join(',') + ' (не совпадает)' : 'маршруты не включены';
  const lines = [
    'dir=' + guardDir,
    'port=' + port,
    'config=' + (cfg ? 'ok' : 'НЕ НАЙДЕН: ' + guardConfigPath),
    'piProviders=' + (routes.length ? routes.map(([name, route]) => name + '->' + route.piProvider).join(',') : 'нет (make pi-on нечего привязывать)'),
    routing,
    'guard=' + (state.verified ? 'up verified mode=' + (state.mode ?? '?') : state.up ? 'up unverified' : 'down'),
  ];
  const healthy = Boolean(cfg) && state.verified && state.mode === 'mask' && routes.length > 0 && ports.includes(port);
  setGuardStatus(ctx, guardStateText(state));
  notify(ctx, 'llm-guard setup: ' + lines.join('; ') + '; log=' + logFile, healthy ? 'info' : 'warning');
}

export default function (pi: ExtensionAPI) {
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
      if (!routingEnabled()) {
        const other = routePorts().filter(p => p !== port);
        log('routing disabled in ' + modelsPath + ' for :' + port + (other.length ? ' (routes point at :' + other.join(',') + ')' : '') + '; not starting');
        setGuardStatus(ctx, 'llm-guard :' + port + ' off');
        if (other.length) notifyUI(ctx, 'llm-guard: models.json указывает на :' + other.join(',') + ', расширение на :' + port + '; guard не стартует — запустите make pi-on или /guard on');
        return;
      }
      participate();
      // A quitting session may be stopping the shared guard; wait for it, then restart if needed.
      for (let i = 0; i < 30 && fs.existsSync(stopLockFile); i++) await sleep(100);
      await startIfNeeded(ctx);
      const state = await probe();
      setGuardStatus(ctx, guardStateText(state));
      log('session_start: guard ' + (state.verified ? 'up (verified)' : state.up ? 'unverified (foreign or token missing)' : 'down') + ' on :' + port);
      if (!state.verified) {
        if (state.up) reportUnverified(ctx, state);
        else notifyUI(ctx, 'llm-guard не запустился; лог: ' + logFile);
      }
    } catch (error) {
      log('session_start error: ' + (error?.stack || error));
    }
  });

  // Safety net: session_start may be missed and the guard may die mid-session (config edit, crash, manual kill).
  subscribe('agent_start', async (_event, ctx) => {
    try {
      if (!routingEnabled()) return;
      participate();
      if ((await probe()).verified) return;
      await startIfNeeded(ctx);
      setGuardStatus(ctx, guardStateText(await probe()));
    } catch (error) {
      log('agent_start error: ' + (error?.stack || error));
    }
  });

  subscribe('session_shutdown', async (event, ctx) => {
    try {
      // The footer entry belongs to this runtime instance; the next instance sets its own.
      setGuardStatus(ctx, undefined);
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
      description: 'llm-guard: /guard [status|on|off|restart|setup] — health, routes, restart after config edits',
      // Documented command practice: TAB completion for the subcommands (pi.registerCommand getArgumentCompletions).
      getArgumentCompletions: (prefix: string) => {
        const items = ['status', 'setup', 'on', 'off', 'restart']
          .filter(value => value.startsWith(prefix))
          .map(value => ({ value, label: value }));
        return items.length ? items : null;
      },
      handler: async (args, ctx) => {
        const sub = String(args ?? '').trim().split(/\s+/)[0] || 'status';
        try {
          if (sub === 'on' || sub === 'off') return await toggleRoutes(sub, ctx);
          if (sub === 'restart') return await restartGuard(ctx);
          if (sub === 'setup') return await setupReport(ctx);
          if (sub !== 'status') return notify(ctx, 'llm-guard: /guard status|on|off|restart|setup', 'warning');
          const state = await probe();
          const active = activeSessions();
          let owner = 'manual/external';
          try { owner = 'managed pid=' + JSON.parse(fs.readFileSync(ownerFile, 'utf8')).pid; } catch { /* none */ }
          const status = state.verified ? 'up mode=' + (state.mode ?? '?') : state.up ? 'up-unverified' : 'down';
          const text = 'llm-guard :' + port + ' ' + status + '; verified=' + (state.verified ? 'yes' : 'no') + '; sessions=' + active.length + '; ' + owner + '; log=' + logFile;
          setGuardStatus(ctx, guardStateText(state));
          ctx.ui.notify(text, state.verified && state.mode === 'mask' ? 'info' : 'warning');
        } catch (error) {
          log('command error: ' + (error?.stack || error));
        }
      },
    });
  } catch (error) {
    log('cannot register /guard: ' + (error?.message || error));
  }
}