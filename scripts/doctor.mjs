#!/usr/bin/env node
// One human-readable diagnosis for a local install: guard config, live health (challenge-response), which DSH
// profile routes point at the guard, and findings with remedies. Read-only; never prints secret values or the token.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, guardTokenPath, readGuardToken, configHashOf } from '../src/config.js';
import { probeGuardWithRetry, readJsonCapped } from '../src/probe.js';
import { accountBaseURLInPatch, accountFindings, displayBaseURL, doctorFindings, protectedState } from '../src/doctor.js';
import { dshPatchRoutes } from '../src/profile-patch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const opts = {
  config: path.join(repoRoot, 'config.json'),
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
    'Read-only diagnosis: guard config, live health, DSH profile routes, findings with remedies.',
    '',
    '  --config <file>    guard config.json (default: <repo>/config.json)',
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
  const keys = { '--config': 'config', '--profiles': 'profiles', '--token': 'token' };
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

// DSH writes overrides into the profile patch. Read scalar baseURLs of actual route rows/providers, with comments
// stripped and quotes decoded, and classify them with the same protocol-aware guardedUrl as the plugin.
// One unreadable or unsupported profile makes the whole inspection unknown; a partial list is never safe.
let patchesCache;
function profilePatches() {
  if (!opts.dsh) return null;
  if (patchesCache !== undefined) return patchesCache;
  let profiles;
  try { profiles = fs.readdirSync(opts.profiles, { withFileTypes: true }); } catch { return (patchesCache = null); }
  const patches = [];
  for (const entry of profiles) {
    if (!entry.isDirectory()) continue;
    let text;
    try { text = fs.readFileSync(path.join(opts.profiles, entry.name, 'cordis.patch.yml'), 'utf8'); } catch (e) {
      if (e?.code === 'ENOENT') continue;
      return (patchesCache = null);
    }
    patches.push({ name: entry.name, text });
  }
  return (patchesCache = patches);
}

function dshRoutes(port) {
  const patches = profilePatches();
  if (patches === null) return null;
  const routes = [];
  for (const { name, text } of patches) {
    const parsed = dshPatchRoutes(text, 'dsh:' + name, port);
    if (parsed === null) return null;
    routes.push(...parsed);
  }
  return routes;
}

// The account row is deliberately untouched, but an old or hand-edited profile patch may still carry a baseURL
// on it, so inspect the parsed document (not raw text). Unknown patches make the account scan unknown too.
function dshAccountRoutes() {
  const patches = profilePatches();
  if (patches === null) return null;
  const routes = [];
  for (const { name, text } of patches) {
    const hit = accountBaseURLInPatch(text);
    if (hit === null) return null;
    if (hit) routes.push({ route: 'dsh:' + name + ':account' });
  }
  return routes;
}

let cfg = null;
let configError = null;
try { cfg = loadConfig(opts.config); } catch (error) { configError = error?.message ?? String(error); }

const port = opts.port ?? cfg?.port ?? 8787;
const token = readGuardToken(opts.token);
const health = token ? await probeGuardWithRetry(port, token) : null;
const findings = [];

// Without a readable token the instance cannot be verified: say that instead of silently calling it "down".
let unverified = false;
if (!token) {
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(1000), redirect: 'error' });
    const body = await readJsonCapped(res);
    if (body?.ok === true && body.guard === 'llm-guard') unverified = true;
  } catch { /* nothing answers */ }
}

const routes = dshRoutes(port);
// An unknown patch (unsupported YAML, unreadable profile) also makes the account scan unknown, never direct.
const accountRoutes = routes === null ? null : dshAccountRoutes();
const deepseekBaseUrl = Boolean(process.env.DEEPSEEK_BASE_URL);
if (unverified) {
  if (configError) findings.push({ severity: 'error', code: 'config', message: String(configError) });
  findings.push({ severity: 'warn', code: 'unverified', message: 'guard answers but ' + opts.token + ' is not readable, so this check cannot verify it', remedy: 'restart the guard to recreate the token file, or pass --token <file>' });
  if (routes === null) findings.push({ severity: 'info', code: 'routes-unknown', message: 'routes were not inspected' });
  findings.push(...accountFindings({ accountRoutes: accountRoutes ?? [], deepseekBaseUrl }));
} else {
  findings.push(...doctorFindings({
    health,
    cfg: cfg ? { ...cfg, port } : null,
    routes,
    configError,
    configHash: cfg ? configHashOf(cfg) : null,
    accountRoutes: accountRoutes ?? [],
    deepseekBaseUrl,
    port,
  }));
}

const safeRoutes = routes === null ? null : routes.map(route => ({ ...route, baseURL: displayBaseURL(route.baseURL) }));
const summary = {
  configPath: opts.config,
  configError,
  port,
  health: unverified ? { guard: 'unverified' } : health,
  routes: safeRoutes,
  accountRoutes,
  deepseekBaseUrl,
  protected: protectedState(health, routes, port),
  findings,
};
const hasError = findings.some(f => f.severity === 'error');

if (opts.json) {
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} else {
  const lines = ['llm-guard doctor', '  config: ' + (configError ? 'ERROR ' + configError : 'ok ' + opts.config), '  port: ' + port];
  lines.push('  guard: ' + (unverified ? 'up unverified' : health?.guard ? 'up verified mode=' + health.mode + ' version=' + health.version : health?.foreign ? 'up foreign (' + health.foreign + ')' : 'not running'));
  if (routes === null) lines.push('  routes: unknown');
  else {
    if (!routes.length) lines.push('  routes: none point at the guard');
    for (const route of safeRoutes) {
      const state = route.shadowed ? 'shadowed by ' + route.shadowedBy : route.guarded ? 'guarded' : route.wrongPath ? 'direct wrong-path' : 'direct';
      lines.push('  route: ' + route.route + ' ' + state + ' ' + (route.baseURL ?? ''));
    }
  }
  lines.push('  account: ' + (deepseekBaseUrl || (accountRoutes && accountRoutes.length) ? 'OVERRIDE - account traffic must go direct' : accountRoutes === null ? 'unknown' : 'direct (not proxied)'));
  lines.push('  protected: ' + (summary.protected === null ? 'unknown' : summary.protected ? 'yes' : 'no'));
  if (!findings.length) lines.push('  findings: none');
  for (const finding of findings) {
    lines.push('  [' + finding.severity + '] ' + finding.code + ': ' + finding.message);
    if (finding.remedy) lines.push('      remedy: ' + finding.remedy);
  }
  process.stdout.write(lines.join('\n') + '\n');
}
process.exit(hasError ? 1 : 0);
