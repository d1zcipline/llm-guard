#!/usr/bin/env node
// Orca adapter: a launchd job keeps the guard alive, and the `acp` DSH profile patch points only the `llm-deepseek`
// (DeepSeek API) row at the proxy. DEEPSEEK_BASE_URL is deliberately not used: it also moves the account route and
// breaks `deepseek-account`; the account route must stay on its own endpoints, outside the guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, guardTokenPath, readGuardToken } from '../src/config.js';
import { probeGuard, probeGuardWithRetry } from '../src/probe.js';
import {
  ORCA_LABEL,
  ORCA_PROFILE,
  accountBaseURLInPatch,
  hasOrcaPatch,
  healthState,
  launchAgentPlist,
  launchAgentPort,
  orcaCoverage,
  orcaFindings,
  profileBaseURL,
  profileRoute,
  readAuditTail,
  removeProfilePatch,
  setProfilePatch,
} from '../src/orca.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const uid = typeof process.getuid === 'function' ? process.getuid() : 0;

const opts = {
  command: null,
  config: path.join(repoRoot, 'config.json'),
  dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
  profile: ORCA_PROFILE,
  plist: path.join(os.homedir(), 'Library', 'LaunchAgents', ORCA_LABEL + '.plist'),
  log: path.join(os.homedir(), 'Library', 'Logs', 'llm-guard.log'),
  port: null,
  dryRun: false,
  json: false,
};

function usage() {
  process.stdout.write([
    'Usage: node scripts/orca-install.mjs [install|uninstall|status] [options]',
    '',
    'install    write the launchd job and point the acp profile at the guard (default)',
    'uninstall  unload the launchd job and remove the managed profile patch',
    'status     show launchd, acp profile patch, guard health, coverage and audit tail',
    'repair     same as install: re-apply the managed block and the launchd job',
    '',
    'Options:',
    '  --config <file>    guard config.json (default: <repo>/config.json)',
    '  --dsh-home <dir>   DSH home (default: $DSH_HOME or ~/.dsh)',
    '  --profile <name>   DSH profile used by Orca (default: acp)',
    '  --plist <file>     launchd plist path (default: ~/Library/LaunchAgents/' + ORCA_LABEL + '.plist)',
    '  --port <n>         guard port instead of config.port',
    '  --dry-run          print the actions without writing or calling launchctl',
    '  --json             machine-readable output',
    '',
    'macOS only. Only the DeepSeek API row (deepseek-official) is redirected; DeepSeek Account and other agents',
    'are not covered.',
  ].join('\n') + '\n');
}

function fail(message) {
  process.stderr.write('orca-install: ' + message + '\n');
  process.exit(1);
}

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--help' || arg === '-h') { usage(); process.exit(0); }
  if (arg === '--dry-run') { opts.dryRun = true; continue; }
  if (arg === '--json') { opts.json = true; continue; }
  if (['--config', '--dsh-home', '--profile', '--plist', '--port'].includes(arg)) {
    const value = process.argv[++i];
    if (!value) fail(arg + ' needs a value');
    if (arg === '--port') {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) fail('--port must be an integer 1..65535');
      opts.port = Number(value);
    } else {
      const key = { '--config': 'config', '--dsh-home': 'dshHome', '--profile': 'profile', '--plist': 'plist' }[arg];
      if (key === 'profile' && !/^[a-z][a-z0-9-]{0,31}$/.test(value)) fail('--profile must match [a-z][a-z0-9-]{0,31}');
      opts[key] = key === 'profile' ? value : path.resolve(value);
    }
    continue;
  }
  if (arg.startsWith('-')) fail('unknown option ' + arg);
  if (opts.command) fail('unexpected argument ' + arg);
  opts.command = arg;
}
if (!opts.command) opts.command = 'install';
if (!['install', 'uninstall', 'status', 'repair'].includes(opts.command)) {
  usage();
  process.exit(1);
}

const profileDir = path.join(opts.dshHome, 'profiles', opts.profile);
const patchFile = path.join(profileDir, 'cordis.patch.yml');
const logFile = opts.log;

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function writeAtomic(file, text, mode) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

function fileMode(file, fallback) {
  try { return fs.statSync(file).mode & 0o777; } catch { return fallback; }
}

function launchctl(args) {
  return spawnSync('launchctl', args, { encoding: 'utf8' });
}

function isLoaded() {
  return launchctl(['print', 'gui/' + uid + '/' + ORCA_LABEL]).status === 0;
}

function requireDarwin() {
  if (process.platform !== 'darwin') fail('launchd autostart is macOS-only; run `make start` (or a systemd unit) on this OS');
}

function readConfig() {
  try { return loadConfig(opts.config); } catch (error) { fail('cannot load ' + opts.config + ': ' + (error?.message ?? error)); }
}

function readPort(cfg = readConfig()) {
  if (opts.port) return opts.port;
  if (cfg.port === 0) fail('config.json port 0 is not supported by orca-install; set a fixed port');
  if (cfg.port) return cfg.port;
  return 8787;
}

function guardUrl(port) {
  return 'http://127.0.0.1:' + port;
}

function plistContent(port) {
  return launchAgentPlist({ label: ORCA_LABEL, nodePath: process.execPath, repoRoot, logPath: logFile, port });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A launchd job that loses the bind race would restart forever (KeepAlive every 5 s); check before bootstrap.
function portListening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(400);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitUnloaded(timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end && isLoaded()) await sleep(100);
  return !isLoaded();
}

async function waitPortFree(port, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!(await portListening(port))) return true;
    await sleep(100);
  }
  return !(await portListening(port));
}

async function waitForHealth(port, attempts = 20) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    // Re-read on every attempt: on a first install the token file is created by the guard we just started.
    const token = readGuardToken(process.env.LLM_GUARD_TOKEN_FILE || guardTokenPath);
    const found = await probeGuard(port, token);
    if (found?.guard) return found;
    await sleep(250);
  }
  return null;
}

async function status(cfg) {
  const text = readText(patchFile);
  const plistExists = fs.existsSync(opts.plist);
  const plistText = readText(opts.plist);
  // A loaded label under another path is not this plist: status must not report "missing, loaded".
  const loaded = plistExists && process.platform === 'darwin' ? isLoaded() : false;
  const port = opts.port ?? launchAgentPort(plistText) ?? readPort(cfg);
  const route = text === null ? null : profileRoute(text, port);
  const program = plistText ? (/<string>([^<]*src\/server\.js)<\/string>/.exec(plistText)?.[1] ?? null) : null;
  const expectedProgram = path.join(repoRoot, 'src', 'server.js');
  const stale = plistExists && program !== expectedProgram;
  const token = readGuardToken(process.env.LLM_GUARD_TOKEN_FILE || guardTokenPath);
  const health = await probeGuardWithRetry(port, token);
  const healthBody = health?.guard
    ? { up: true, verified: true, mode: health.mode, version: health.version, configHash: health.configHash }
    : health?.foreign
      ? { up: true, verified: false, foreign: health.foreign }
      : { up: false, verified: false };
  const state = healthState(healthBody);
  const plistState = { path: opts.plist, exists: plistExists, loaded, program, stale };
  const accountRoutes = text && accountBaseURLInPatch(text) ? [{ route: 'dsh:' + opts.profile }] : [];
  const findings = orcaFindings({ route, profileExists: text !== null, plist: plistState, health: healthBody, accountRoutes });
  const result = {
    port,
    state,
    plist: plistState,
    profile: {
      name: opts.profile,
      path: patchFile,
      exists: text !== null,
      managed: text !== null && hasOrcaPatch(text),
      route,
    },
    health: healthBody,
    coverage: orcaCoverage(route),
    autostart: { path: opts.plist, exists: plistExists, loaded, stale },
    audit: { path: cfg.auditFile, recent: readAuditTail(cfg.auditFile) },
    findings,
    checkedAt: new Date().toISOString(),
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  const lines = ['llm-guard orca'];
  lines.push('  port:    ' + port);
  lines.push('  plist:   ' + opts.plist + ' (' + (plistExists ? 'present' : 'missing') + ', ' + (loaded ? 'loaded' : 'not loaded') + (stale ? ', STALE: ' + program : '') + ')');
  lines.push('  profile: ' + patchFile + ' ' + (route ? 'guarded' + (route.guarded ? '' : ' (direct)') + ' ' + route.baseURL : 'no managed patch'));
  lines.push('  guard:   ' + (health?.guard ? 'up verified mode=' + health.mode : health?.foreign ? 'up foreign (' + health.foreign + ')' : 'not running'));
  const masked = result.audit.recent.reduce((sum, entry) => sum + entry.detections, 0);
  lines.push('  audit:   ' + result.audit.recent.length + ' recent request(s), ' + masked + ' masked');
  lines.push('  findings:' + (findings.length ? '' : ' none'));
  for (const finding of findings) lines.push('    ' + finding.severity + ' ' + finding.code + ': ' + finding.message + (finding.remedy ? ' — ' + finding.remedy : ''));
  process.stdout.write(lines.join('\n') + '\n');
}

async function install(port) {
  requireDarwin();
  loadConfig(opts.config);
  if (!fs.existsSync(profileDir)) fail('DSH profile not found: ' + profileDir + ' (is Orca installed and has it run once?)');
  const existingPlist = readText(opts.plist);
  const plist = plistContent(port);
  const loaded = isLoaded();
  const existingPatch = readText(patchFile);
  if (existingPatch === null) fail('profile patch not found: ' + patchFile);
  if (accountBaseURLInPatch(existingPatch)) fail('the acp profile sets baseURL on the DeepSeek Account row; remove it first: account traffic must stay direct');
  const patch = setProfilePatch(existingPatch, guardUrl(port));
  if (patch.conflict) fail(patchFile + ' already has an llm-deepseek row; merge it manually instead of appending a second one');

  const actions = [];
  actions.push((patch.changed ? 'write' : 'keep') + ' ' + patchFile + ' (llm-deepseek.baseURL=' + guardUrl(port) + ')');
  actions.push((existingPlist === plist ? 'keep' : 'write') + ' ' + opts.plist);
  if (loaded && existingPlist !== plist) actions.push('reload launchd job ' + ORCA_LABEL);
  else if (!loaded) actions.push('bootstrap launchd job ' + ORCA_LABEL);

  if (opts.dryRun) {
    if (opts.json) process.stdout.write(JSON.stringify({ dryRun: true, port, actions, plist: opts.plist, profile: patchFile }, null, 2) + '\n');
    else process.stdout.write(actions.map(a => '  ' + a).join('\n') + '\n');
    return;
  }

  fs.mkdirSync(path.dirname(opts.plist), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  // Refuse to bootstrap into a port that somebody else already holds: KeepAlive would restart on EADDRINUSE forever.
  if (!loaded && await portListening(port)) {
    fail('127.0.0.1:' + port + ' is already in use; stop the running guard/process, or pass --port');
  }
  fs.writeFileSync(logFile, '', { mode: 0o600, flag: 'a' });
  fs.chmodSync(logFile, 0o600);
  if (existingPlist !== plist) writeAtomic(opts.plist, plist, 0o644);

  const reload = !loaded || existingPlist !== plist;
  // Bootstrap/health can fail after we changed the plist: put the previous job back instead of leaving Orca's
  // autostart on a plist we already know is bad.
  const rollback = () => {
    try { launchctl(['bootout', 'gui/' + uid + '/' + ORCA_LABEL]); } catch { /* best effort */ }
    if (existingPlist === null) fs.rmSync(opts.plist, { force: true });
    else writeAtomic(opts.plist, existingPlist, 0o644);
    if (loaded && existingPlist !== null) {
      launchctl(['bootstrap', 'gui/' + uid, opts.plist]);
      launchctl(['kickstart', '-k', 'gui/' + uid + '/' + ORCA_LABEL]);
    }
  };
  if (loaded && reload) launchctl(['bootout', 'gui/' + uid + '/' + ORCA_LABEL]);
  if (reload && !(await waitUnloaded())) {
    rollback();
    fail('launchd job ' + ORCA_LABEL + ' did not unload; the previous plist was restored; ' + patchFile + ' was left unchanged');
  }
  if (reload && !(await waitPortFree(port))) {
    rollback();
    fail('127.0.0.1:' + port + ' is still in use after bootout; the previous plist was restored, or pass --port');
  }
  if (!isLoaded()) {
    const boot = launchctl(['bootstrap', 'gui/' + uid, opts.plist]);
    if (boot.status !== 0 && !isLoaded()) {
      rollback();
      fail('launchctl bootstrap failed: ' + (boot.stderr || boot.stdout || 'exit ' + boot.status).trim());
    }
  }
  if (reload) launchctl(['kickstart', '-k', 'gui/' + uid + '/' + ORCA_LABEL]);

  const health = await waitForHealth(port);
  if (!health?.guard) {
    // Do not point Orca at a guard that never became healthy: fail closed on the profile, not on every request.
    if (reload) rollback();
    fail('guard did not become healthy on 127.0.0.1:' + port + '; ' + patchFile + ' was left unchanged (log: ' + logFile + ')');
  }
  if (health.mode !== 'mask') {
    process.stderr.write('orca-install: warning: guard mode=' + health.mode + '; traffic is logged but NOT masked\n');
  }
  // Point Orca at the guard only after it proved healthy; a failed bootstrap must not leave fail-closed routes behind.
  if (patch.changed) writeAtomic(patchFile, patch.text, fileMode(patchFile, 0o644));
  const result = { port, plist: opts.plist, profile: patchFile, route: guardUrl(port), health: { up: true, mode: health.mode } };
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else {
    process.stdout.write('llm-guard orca: installed\n');
    process.stdout.write('  plist:   ' + opts.plist + '\n');
    process.stdout.write('  profile: ' + patchFile + ' llm-deepseek.baseURL=' + guardUrl(port) + '\n');
    process.stdout.write('  guard:   up verified mode=' + health.mode + '\n');
  }
}

async function uninstall() {
  requireDarwin();
  const loaded = isLoaded();
  const plistExists = fs.existsSync(opts.plist);
  const existingPatch = readText(patchFile);
  const patch = existingPatch === null ? { text: null, removed: false } : removeProfilePatch(existingPatch);
  const actions = [];
  if (loaded) actions.push('bootout ' + ORCA_LABEL);
  if (plistExists) actions.push('remove ' + opts.plist);
  if (patch.removed) actions.push('remove managed block from ' + patchFile);
  if (existingPatch !== null && !patch.removed) actions.push('leave ' + patchFile + ' (no managed block)');

  if (opts.dryRun) {
    process.stdout.write(actions.map(a => '  ' + a).join('\n') + '\n');
    return;
  }
  if (loaded) launchctl(['bootout', 'gui/' + uid + '/' + ORCA_LABEL]);
  if (plistExists) fs.rmSync(opts.plist);
  if (patch.removed) writeAtomic(patchFile, patch.text, fileMode(patchFile, 0o644));

  const result = { unloaded: true, plist: opts.plist, profile: patchFile, actions };
  if (opts.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else process.stdout.write('llm-guard orca: uninstalled\n' + actions.map(a => '  ' + a).join('\n') + '\n');
}

try {
  if (opts.command === 'status') {
    const cfg = readConfig();
    await status(cfg);
  } else if (opts.command === 'install' || opts.command === 'repair') await install(readPort());
  else await uninstall();
} catch (error) {
  fail(error?.message ?? String(error));
}
