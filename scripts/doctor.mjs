#!/usr/bin/env node
// One human-readable diagnosis for a local install: guard config, live health (challenge-response), which DSH/Pi
// routes point at the guard, and findings with remedies. Read-only; never prints secret values or the token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, guardTokenPath, readGuardToken, configHashOf } from '../src/config.js';
import { probeGuardWithRetry } from '../src/probe.js';
import { accountFindings, doctorFindings, protectedState } from '../src/doctor.js';
import { ORCA_LABEL, accountBaseURLInPatch, profileBaseURL } from '../src/orca.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');

const opts = {
  config: path.join(repoRoot, 'config.json'),
  models: path.join(agentDir, 'models.json'),
  profiles: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles'),
  token: guardTokenPath,
  port: null,
  json: false,
  dsh: true,
};

function fail(message) {
  process.stderr.write('doctor: ' + message + '\n');
  process.exit(1);
}

function usage() {
  process.stdout.write([
    'Usage: node scripts/doctor.mjs [options]',
    '',
    'Read-only diagnosis: guard config, live health, DSH/Pi routes, findings with remedies.',
    '',
    '  --config <file>    guard config.json (default: <repo>/config.json)',
    '  --models <file>    Pi models.json (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)/models.json',
    '  --profiles <dir>   DSH profiles directory (default: ~/.dsh/profiles)',
    '  --token <file>     guard token file (default: <repo>/.guard-token)',
    '  --port <n>         port instead of config.port',
    '  --json             machine-readable output',
    '  --no-dsh           skip the DSH profile scan',
  ].join('\n') + '\n');
}

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--json') { opts.json = true; continue; }
  if (arg === '--no-dsh') { opts.dsh = false; continue; }
  if (arg === '--help' || arg === '-h') { usage(); process.exit(0); }
  const keys = { '--config': 'config', '--models': 'models', '--profiles': 'profiles', '--token': 'token' };
  if (keys[arg]) {
    const value = args[++i];
    if (!value) fail(arg + ' needs a value');
    opts[keys[arg]] = path.resolve(value);
    continue;
  }
  if (arg === '--port') {
    const value = args[++i];
    if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) fail('--port must be an integer 1..65535');
    opts.port = Number(value);
    continue;
  }
  fail('unknown option ' + arg);
}

// Pi providers carry the route in baseUrl: `http://127.0.0.1:<port>/r/<name>[/v1]`.
// A local `/r/<name>` route is a guard route whatever port it names: a second instance on its own port
// (the Pi-extension default 8788) protects traffic just as well, and matching only config.port called it
// `direct` and turned a protected setup into a false `unprotected` warning.
const GUARD_ROUTE_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/r\/[a-z][a-z0-9-]{0,31}(?:\/|$)/;

function piRoutes() {
  let models;
  try { models = JSON.parse(fs.readFileSync(opts.models, 'utf8')); } catch { return []; }
  const routes = [];
  for (const [id, provider] of Object.entries(models.providers ?? {})) {
    const baseURL = provider?.baseUrl ?? provider?.baseURL ?? null;
    if (baseURL) routes.push({ route: 'pi:' + id, baseURL, guarded: GUARD_ROUTE_RE.test(baseURL) });
  }
  return routes;
}

// DSH writes the override into the profile patch; a textual scan cannot mis-parse YAML and is enough for diagnosis.
function dshRoutes(port) {
  if (!opts.dsh) return [];
  const root = 'http://127.0.0.1:' + port;
  const routes = [];
  let profiles;
  try { profiles = fs.readdirSync(opts.profiles, { withFileTypes: true }); } catch { return routes; }
  for (const entry of profiles) {
    if (!entry.isDirectory()) continue;
    let text;
    try { text = fs.readFileSync(path.join(opts.profiles, entry.name, 'cordis.patch.yml'), 'utf8'); } catch { continue; }
    // Port 61340 must not match 613400: count only occurrences not followed by another digit.
    let count = 0;
    for (let at = text.indexOf(root); at !== -1; at = text.indexOf(root, at + 1)) {
      if (!/[0-9]/.test(text.charAt(at + root.length))) count++;
    }
    if (count > 0) { routes.push({ route: 'dsh:' + entry.name, baseURL: root, guarded: true, occurrences: count }); continue; }
    // A patch with a non-guard baseURL is still a route worth naming: it explains an otherwise silent `unprotected`.
    const direct = /^\s*baseURL:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(text);
    if (direct) routes.push({ route: 'dsh:' + entry.name, baseURL: direct[1], guarded: false });
  }
  return routes;
}

// Orca keeps its DSH chat on the shared harness home; the managed `acp` patch is the route. The account row is
// deliberately untouched, but an old or hand-edited patch may still carry a baseURL on it, so scan for that.
function dshAccountRoutes() {
  if (!opts.dsh) return [];
  const routes = [];
  let profiles;
  try { profiles = fs.readdirSync(opts.profiles, { withFileTypes: true }); } catch { return routes; }
  for (const entry of profiles) {
    if (!entry.isDirectory()) continue;
    let text;
    try { text = fs.readFileSync(path.join(opts.profiles, entry.name, 'cordis.patch.yml'), 'utf8'); } catch { continue; }
    if (accountBaseURLInPatch(text)) routes.push({ route: 'dsh:' + entry.name + ':account' });
  }
  return routes;
}

function orcaAutostartFinding(hasRoute) {
  if (!opts.dsh || !hasRoute || process.platform !== 'darwin') return null;
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', ORCA_LABEL + '.plist');
  if (!fs.existsSync(plist)) {
    return { severity: 'warn', code: 'orca-autostart-missing', message: 'Orca route is configured but no launchd job starts the guard with Orca', remedy: 'make orca-install' };
  }
  const loaded = spawnSync('launchctl', ['print', 'gui/' + (process.getuid?.() ?? 0) + '/' + ORCA_LABEL], { encoding: 'utf8' }).status === 0;
  if (loaded) return null;
  return { severity: 'warn', code: 'orca-autostart-missing', message: 'Orca launchd job is installed but not loaded; the guard will not start with Orca', remedy: 'make orca-install (or launchctl bootstrap the job)' };
}

let cfg = null;
let configError = null;
try { cfg = loadConfig(opts.config); } catch (error) { configError = error?.message ?? String(error); }

function managedAcpPort(profiles) {
  try {
    const text = fs.readFileSync(path.join(profiles, 'acp', 'cordis.patch.yml'), 'utf8');
    const base = profileBaseURL(text);
    if (!base) return null;
    const url = new URL(base);
    if (!/^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname)) return null;
    const p = Number(url.port);
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null;
  } catch { return null; }
}

const port = opts.port ?? (opts.dsh ? managedAcpPort(opts.profiles) : null) ?? cfg?.port ?? 8787;
const token = readGuardToken(opts.token);
const health = token ? await probeGuardWithRetry(port, token) : null;
const findings = [];

// Without a readable token the instance cannot be verified: say that instead of silently calling it "down".
let unverified = false;
if (!token) {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(1000), redirect: 'error' });
    const body = await res.json();
    if (body?.ok === true && body.guard === 'llm-guard') unverified = true;
  } catch { /* nothing answers */ }
}

const routes = [...piRoutes(), ...dshRoutes(port)];
const accountRoutes = dshAccountRoutes();
const deepseekBaseUrl = Boolean(process.env.DEEPSEEK_BASE_URL);
const autostart = orcaAutostartFinding(routes.some(route => route.route === 'dsh:acp' && route.guarded));
if (unverified) {
  if (configError) findings.push({ severity: 'error', code: 'config', message: String(configError) });
  findings.push({ severity: 'warn', code: 'unverified', message: 'guard answers but ' + opts.token + ' is not readable, so this check cannot verify it', remedy: 'restart the guard to recreate the token file, or pass --token <file>' });
  findings.push(...accountFindings({ accountRoutes, deepseekBaseUrl }));
} else {
  findings.push(...doctorFindings({
    health,
    cfg: cfg ? { ...cfg, port } : null,
    routes,
    configError,
    configHash: cfg ? configHashOf(cfg) : null,
    accountRoutes,
    deepseekBaseUrl,
  }));
}
if (autostart) findings.push(autostart);

const summary = {
  configPath: opts.config,
  configError,
  port,
  health: unverified ? { guard: 'unverified' } : health,
  routes,
  accountRoutes,
  deepseekBaseUrl,
  protected: protectedState(health, routes),
  findings,
};
const hasError = findings.some(f => f.severity === 'error');

if (opts.json) {
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} else {
  const lines = ['llm-guard doctor', '  config: ' + (configError ? 'ERROR ' + configError : 'ok ' + opts.config), '  port: ' + port];
  lines.push('  guard: ' + (unverified ? 'up unverified' : health?.guard ? 'up verified mode=' + health.mode + ' version=' + health.version : health?.foreign ? 'up foreign (' + health.foreign + ')' : 'not running'));
  if (!routes.length) lines.push('  routes: none point at the guard');
  for (const route of routes) lines.push('  route: ' + route.route + ' ' + (route.guarded ? 'guarded' : 'direct') + ' ' + (route.baseURL ?? ''));
  lines.push('  account: ' + (accountRoutes.length || deepseekBaseUrl ? 'OVERRIDE - account traffic must go direct' : 'direct (not proxied)'));
  lines.push('  protected: ' + (summary.protected ? 'yes' : 'no'));
  if (!findings.length) lines.push('  findings: none');
  for (const finding of findings) {
    lines.push('  [' + finding.severity + '] ' + finding.code + ': ' + finding.message);
    if (finding.remedy) lines.push('      remedy: ' + finding.remedy);
  }
  process.stdout.write(lines.join('\n') + '\n');
}
process.exit(hasError ? 1 : 0);
