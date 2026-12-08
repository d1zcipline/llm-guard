#!/usr/bin/env node
// Toggle Pi's native providers between their real endpoints and llm-guard named routes.
// Zero-dep on purpose: it runs next to the guard, not inside Pi.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
const defaults = {
  config: path.resolve(here, '..', 'config.json'),
  models: path.join(agentDir, 'models.json'),
  state: path.join(agentDir, 'models.guard-state.json'),
};

function usage() {
  process.stdout.write([
    'Usage: node scripts/pi-routes.mjs <apply|off|status> [options]',
    '',
    '  apply   point every route.piProvider at http://127.0.0.1:<port>/r/<name>',
    '  off     restore the baseUrl values saved by the last apply',
    '  status  show the current provider endpoints and guard health',
    '',
    'Options:',
    '  --config <file>  guard config.json (default: next to scripts/)',
    '  --models <file>  Pi models.json (default: ~/.pi/agent/models.json)',
    '  --state <file>   saved originals (default: ~/.pi/agent/models.guard-state.json)',
    '  --port <n>       guard port to use instead of config.port (temporary second instance)',
    '  --dry-run        print changes without writing',
  ].join('\n') + '\n');
}

function fail(message) {
  process.stderr.write('pi-routes: ' + message + '\n');
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { ...defaults, dryRun: false, command: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--config' || arg === '--models' || arg === '--state' || arg === '--port') {
      const value = argv[++i];
      if (!value) fail(arg + ' needs a value');
      if (arg === '--port') {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) fail('--port must be an integer 1..65535');
        opts.port = Number(value);
      } else {
        opts[arg.slice(2)] = path.resolve(value);
      }
      continue;
    }
    if (arg.startsWith('-')) fail('unknown option ' + arg);
    if (opts.command) fail('unexpected argument ' + arg);
    opts.command = arg;
  }
  if (!opts.command || !['apply', 'off', 'status'].includes(opts.command)) {
    usage();
    process.exit(opts.command ? 1 : 0);
  }
  return opts;
}

function readJson(file, label) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { fail('cannot read ' + label + ': ' + file); }
  try { return JSON.parse(text); } catch (e) { fail(label + ' is not valid JSON (' + e.message + '): ' + file); }
}

function writeJson(file, value, mode) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, mode);
}

function proxyBase(config, opts) {
  return 'http://127.0.0.1:' + (opts?.port ?? config.port ?? 8787);
}

function routeBaseUrl(config, name, route, opts) {
  const base = proxyBase(config, opts) + '/r/' + name;
  return route.protocol === 'openai' ? base + '/v1' : base;
}

function guardedProviders(config, opts) {
  const routes = config.routes ?? {};
  return Object.entries(routes)
    .filter(([, route]) => typeof route.piProvider === 'string' && route.piProvider)
    .map(([name, route]) => ({ name, route, id: route.piProvider, url: routeBaseUrl(config, name, route, opts) }));
}

function backupOnce(modelsPath) {
  const backup = modelsPath + '.guard-backup';
  if (!fs.existsSync(backup)) fs.copyFileSync(modelsPath, backup);
  // copyFileSync keeps the source mode: a 0644 models.json with an apiKey must not leave a readable copy.
  fs.chmodSync(backup, 0o600);
  return backup;
}

function apply(opts) {
  const config = readJson(opts.config, 'guard config');
  const saved = fs.existsSync(opts.state) ? readJson(opts.state, 'saved state') : null;
  // Reuse the port chosen by the previous apply (state.proxy) unless --port overrides it. A config.port edit is
  // not picked up automatically (the state is there for deliberate second instances), so at least name the drift.
  if (opts.port === undefined && saved?.proxy) {
    const savedPort = Number(new URL(saved.proxy).port);
    if (Number.isInteger(savedPort) && savedPort > 0) {
      const configPort = Number(config.port);
      if (Number.isInteger(configPort) && configPort > 0 && configPort !== savedPort) {
        process.stderr.write('pi-routes: warning: saved route port :' + savedPort + ' differs from config.port :' + configPort + '; pass --port ' + configPort + ' to move the routes\n');
      }
      opts.port = savedPort;
    }
  }
  const guarded = guardedProviders(config, opts);
  if (!guarded.length) fail('no routes with piProvider in ' + opts.config);
  const models = readJson(opts.models, 'Pi models');
  models.providers = models.providers ?? {};
  const state = saved ?? { proxy: proxyBase(config, opts), providers: {}, active: true };
  // After off, the current endpoints are the new originals: re-capture them instead of trusting stale ones.
  if (saved && saved.active === false) state.providers = {};
  state.active = true;
  state.proxy = proxyBase(config, opts);
  for (const { id, url } of guarded) {
    const provider = models.providers[id] ?? {};
    if (!state.providers[id]) {
      state.providers[id] = { existed: Object.hasOwn(models.providers, id), baseUrl: provider.baseUrl ?? null };
    }
    models.providers[id] = { ...provider, baseUrl: url };
    process.stdout.write(id + ' -> ' + url + '\n');
  }
  const foreign = Object.keys(models.providers).filter(id => !guarded.some(g => g.id === id) && models.providers[id]?.baseUrl?.includes('/r/'));
  if (foreign.length) process.stderr.write('pi-routes: warning: non-route provider still points inside guard: ' + foreign.join(', ') + '\n');
  if (opts.dryRun) return process.stdout.write('dry run: nothing written\n');
  const backup = backupOnce(opts.models);
  writeJson(opts.models, models, 0o600);
  writeJson(opts.state, state, 0o600);
  process.stdout.write('saved originals to ' + opts.state + '; backup ' + backup + '\n');
}

function off(opts) {
  if (!fs.existsSync(opts.state)) fail('nothing to restore: ' + opts.state + ' does not exist');
  const state = readJson(opts.state, 'saved state');
  if (state.active === false) return process.stdout.write('already off\n');
  const models = readJson(opts.models, 'Pi models');
  models.providers = models.providers ?? {};
  for (const [id, original] of Object.entries(state.providers ?? {})) {
    const current = models.providers[id];
    if (!current) continue;
    if (!original.existed) {
      const rest = { ...current };
      delete rest.baseUrl;
      if (Object.keys(rest).length === 0) delete models.providers[id];
      else models.providers[id] = rest;
      process.stdout.write(id + ' -> removed (was created by apply)\n');
    } else if (original.baseUrl == null) {
      // An empty provider entry is invalid in Pi and would shadow its built-in defaults; drop it.
      const rest = { ...current };
      delete rest.baseUrl;
      if (Object.keys(rest).length === 0) delete models.providers[id];
      else models.providers[id] = rest;
      process.stdout.write(id + ' -> provider default\n');
    } else {
      current.baseUrl = original.baseUrl;
      process.stdout.write(id + ' -> ' + original.baseUrl + '\n');
    }
  }
  if (opts.dryRun) return process.stdout.write('dry run: nothing written\n');
  writeJson(opts.models, models, 0o600);
  state.active = false;
  writeJson(opts.state, state, 0o600);
  process.stdout.write('restored direct endpoints (state kept for the next apply)\n');
}

async function status(opts) {
  const config = readJson(opts.config, 'guard config');
  const models = readJson(opts.models, 'Pi models');
  const state = fs.existsSync(opts.state) ? readJson(opts.state, 'saved state') : null;
  if (opts.port === undefined && state?.proxy) {
    const savedPort = Number(new URL(state.proxy).port);
    if (Number.isInteger(savedPort) && savedPort > 0) opts.port = savedPort;
  }
  const guarded = guardedProviders(config, opts);
  for (const { id, url } of guarded) {
    const current = models.providers?.[id]?.baseUrl ?? '(provider default)';
    const original = state?.providers?.[id]?.baseUrl ?? null;
    const mode = current === url ? 'proxy' : (current === original || current === '(provider default)') ? 'direct' : 'custom';
    process.stdout.write(id.padEnd(30) + mode.padEnd(8) + current + '\n');
  }
  const base = proxyBase(config, opts);
  try {
    const res = await fetch(base + '/', { signal: AbortSignal.timeout(1500) });
    const body = await res.json();
    process.stdout.write('guard ' + base + ': ' + (body.ok ? 'alive mode=' + body.mode + ' version=' + body.version : 'unexpected health') + '\n');
  } catch (e) {
    const auto = fs.existsSync(path.join(os.homedir(), '.pi', 'agent', 'extensions', 'llm-guard'));
    process.stdout.write('guard ' + base + ': unreachable (' + (e.name === 'TimeoutError' ? 'timeout' : e.message) + ')' + (auto ? '; starts with the next Pi session' : '') + '\n');
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.command === 'apply') apply(opts);
else if (opts.command === 'off') off(opts);
else await status(opts);