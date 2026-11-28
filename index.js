import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import z from '@deepseek-ai/schemastery';
import { loadConfig, guardTokenPath, readGuardToken, guardAuthProof } from './src/config.js';
import { routeSummary, applyOverrides, removeOverrides } from './src/overrides.js';
export { routeSummary, overridePlan } from './src/overrides.js';
import { startServer } from './src/server.js';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const ownVersion = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;

// configPath is volatile so the DSH settings form edits it in place; the proxy picks the new value up on next activation.
export const Config = z.object({ configPath: z.string().volatile() });

const PROBE_ATTEMPTS = 3;
const PROBE_BACKOFF_MS = 40;
const WATCHDOG_INTERVAL_MS = 30000;

// A relative configPath must not silently follow the DSH process cwd.
function resolveConfigPath(configPath) {
  return configPath ? path.resolve(packageDir, configPath) : undefined;
}

// Volatile Config fields arrive as references (.get()); plain row configs (tests, older loaders) stay plain values.
export function configPathOf(config) {
  const v = config?.configPath;
  return v && typeof v.get === 'function' ? v.get() : v;
}

// JSON.parse quotes the first bytes of its input in the error message; on a mistyped configPath that is a secret
// fragment, and an activation log must never carry file contents (P2-6).
function loadPluginConfig(configPath) {
  try {
    return loadConfig(configPath);
  } catch (e) {
    if (e?.code === 'ENOENT') {
      throw new Error('llm-guard: config file not found: ' + (configPath ?? path.join(packageDir, 'config.json')) + '; copy config.example.json to config.json in ' + packageDir + ', or set configPath in the plugin row');
    }
    if (e instanceof SyntaxError || /JSON/i.test(String(e?.message))) {
      throw new Error('config ' + (configPath ?? '(default config.json)') + ': invalid JSON (file contents are not logged)');
    }
    throw e;
  }
}

// Creates the local config from the bundled example. 'wx' makes "never overwrite" atomic against a concurrent writer;
// 0600 matches the local config convention (it names secretFiles paths).
export function initConfig(configPath) {
  const target = resolveConfigPath(configPath) ?? path.join(packageDir, 'config.json');
  let content;
  try { content = readFileSync(path.join(packageDir, 'config.example.json'), 'utf8'); } catch { throw new Error('llm-guard: config.example.json not found in ' + packageDir); }
  try {
    writeFileSync(target, content, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    if (e?.code === 'EEXIST') return { created: false, path: target };
    throw e;
  }
  return { created: true, path: target };
}

// One diagnosis shared by the agent tool and the UI; pure so every case is testable without DSH.
// health: probeGuard result (null = nothing answers, {foreign} = unauthenticated, {guard,mode,version} = verified).
export function doctorFindings({ health, cfg, routes, configError }) {
  const findings = [];
  const guarded = (routes ?? []).filter(r => r.guarded);
  if (configError) findings.push({ severity: 'error', code: 'config', message: String(configError) });
  if (health?.foreign) {
    findings.push({ severity: 'error', code: 'foreign-port', message: `port ${cfg?.port} answers but is not an authenticated llm-guard`, remedy: 'stop the foreign process or change port in config.json' });
  } else if (!health?.guard) {
    if (guarded.length) findings.push({ severity: 'error', code: 'fail-closed', message: `${guarded.length} route(s) point at the guard but it is not running; protected requests fail`, remedy: 'enable the plugin or run make start, or remove the baseURL overrides' });
    else findings.push({ severity: 'info', code: 'stopped', message: 'guard is not running and no route points at it', remedy: 'enable the plugin to start protecting traffic' });
  } else {
    if (!guarded.length) findings.push({ severity: 'warn', code: 'unprotected', message: 'guard is running but no provider route points at it; traffic is NOT masked', remedy: 'Settings → Models → provider → Edit → Customized settings → Base URL → the guard URL' });
    if (health.mode === 'audit') findings.push({ severity: 'warn', code: 'audit-mode', message: 'guard runs in audit mode: traffic is logged but NOT masked', remedy: 'set mode=mask in config.json and restart the proxy' });
    if (cfg && health.mode !== cfg.mode) findings.push({ severity: 'error', code: 'mode-mismatch', message: `guard runs mode=${health.mode} but config asks mode=${cfg.mode}`, remedy: 'restart the guard with the configured mode' });
  }
  return findings;
}

// token null/absent -> health null (nothing can be verified); the caller resolves the token file.
export async function guardStatus({ port, token, configs }) {
  const health = await probeGuard(port, token);
  return { health, routes: routeSummary(configs, port) };
}

// Live provider-row configs for routeSummary; null when the profile has no config editor.
function readRowConfigs(ctx) {
  const editor = ctx.get('configEditor');
  if (!editor) return null;
  try {
    // configuration() separates the profile's own override from inherited layers — overridePlan needs both.
    if (typeof editor.configuration === 'function') return editor.configuration().map(c => ({ id: c.entry.options.id, config: c.entry.options.config, override: c.override }));
    return editor.entries().map(e => ({ id: e.options.id, config: e.options.config, override: e.options.config }));
  } catch { return null; }
}

// Plain ToolDefinition (raw JSON Schema, no dsh-tools import: the bundle stays zero-dep).
export function guardToolDefinition({ configPath, readConfigs, tokenFile, getEditor, stateFile }) {
  return {
    name: 'llm_guard',
    description: 'Inspect and set up the local llm-guard secret-masking proxy. action=status: running guard health and which provider routes point at it. action=doctor: the same plus findings with remedies (unprotected traffic, fail-closed overrides, mode mismatch, config problems). action=init-config: create config.json from the bundled example; never overwrites an existing file. action=apply-overrides / remove-overrides: point provider route Base URLs at the guard, or restore the saved previous values, through the profile config editor; call these only when the user explicitly asked to change routing.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'doctor', 'init-config', 'apply-overrides', 'remove-overrides'], description: 'Operation to perform.' },
        configPath: { type: 'string', description: 'Guard config.json path; relative paths resolve from the llm-guard package directory. Omit for the plugin row configPath or the package default.' },
        routes: { type: 'array', items: { type: 'string' }, description: 'Route ids for apply-overrides: llm-deepseek, llm-pi-ai:<provider>. Omit for all configurable routes; guarded routes and unknown protocols are skipped.' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const cfgPath = args.configPath ?? (typeof configPath === 'function' ? configPath() : configPath);
      if (args.action === 'init-config') {
        const res = initConfig(cfgPath);
        return { ...res, nextSteps: res.created
          ? ['set upstreams.*.baseURL if your gateway differs from the defaults', 'point provider routes at the proxy: Settings → Models → provider → Edit → Customized settings → Base URL', 'reload the plugin or restart the proxy to apply']
          : ['config already exists; edit it and restart the proxy to apply'] };
      }
      let cfg = null;
      let configError = null;
      try { cfg = loadPluginConfig(resolveConfigPath(cfgPath)); } catch (e) { configError = e.message; }
      if (args.action === 'apply-overrides' || args.action === 'remove-overrides') {
        const editor = getEditor?.();
        if (!editor) return { error: 'config editor unavailable in this profile; change Base URL in Settings → Models manually' };
        if (configError) return { error: configError };
        try {
          if (args.action === 'apply-overrides') return await applyOverrides({ editor, configs: readConfigs?.() ?? [], port: cfg.port, routes: args.routes, stateFile });
          return await removeOverrides({ editor, stateFile });
        } catch (e) { return { error: e.message }; }
      }
      const port = cfg?.port ?? 8787;
      const status = await guardStatus({ port, token: readToken(tokenFile), configs: readConfigs?.() ?? null });
      const base = { configError, port, health: status.health, routes: status.routes };
      if (args.action === 'status') return base;
      return { ...base, findings: doctorFindings({ health: status.health, cfg, routes: status.routes, configError }) };
    },
  };
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Challenge-response (round 4, contract A2): the plugin sends a fresh nonce and expects HMAC-SHA256(token, nonce). The
// token itself never crosses the socket, so a process that squats the port cannot forge a proof without reading the
// 0600 token file; a fresh nonce per probe also makes replaying a captured proof useless.
function validHealth(body) {
  return body?.ok === true
    && body.guard === 'llm-guard'
    && (body.mode === 'mask' || body.mode === 'audit')
    && typeof body.version === 'string' && body.version.length > 0;
}

const CHALLENGE_HEX_BYTES = 16;
function newChallenge() { return randomBytes(CHALLENGE_HEX_BYTES).toString('hex'); }

function proofMatches(expected, presented) {
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// The token file is runtime state: a missing/corrupt file means "cannot authenticate", never a crash.
// LLM_GUARD_TOKEN_FILE is the supported isolation seam for tests/containers: without it the plugin and the guard it
// starts share the package runtime file, and a test run could rewrite the live credential (R4-REV-03).
function resolveTokenFile() {
  return process.env.LLM_GUARD_TOKEN_FILE || guardTokenPath;
}
function readToken(file) {
  try { return readGuardToken(file); } catch { return null; }
}

async function probeGuard(port, token) {
  // Without the key nothing can be verified: treat the instance as foreign and let the caller fail closed.
  if (typeof token !== 'string' || !token) return null;
  const challenge = newChallenge();
  try {
    // redirect:'error' keeps the guard-wide invariant: a local 302 must not become an external health fetch.
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { 'x-guard-challenge': challenge },
      signal: AbortSignal.timeout(1000),
      redirect: 'error',
    });
    const body = await res.json();
    if (!res.ok || body?.ok !== true) return null;
    if (!validHealth(body)) return { foreign: 'marker' };
    // Only a process holding the token file can answer the fresh nonce; a stale manual build (<2.2.0 token protocol)
    // and any port squatter without the file fail here (fail-closed, operator restarts the manual instance).
    if (!proofMatches(guardAuthProof(token, challenge), body.authProof)) return { foreign: 'unauthenticated' };
    return { guard: true, mode: body.mode, version: body.version };
  } catch {
    return null;
  }
}

// A manual instance may still be binding, or its health may be over the concurrency cap for a moment: a single probe
// is a race that ends in EADDRINUSE instead of reuse (P2-3).
async function probeGuardWithRetry(port, token) {
  for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
    const found = await probeGuard(port, token);
    if (found) return found;
    if (attempt < PROBE_ATTEMPTS) await delay(PROBE_BACKOFF_MS * attempt);
  }
  return null;
}

// cfg.mode is what the operator asked for, health.mode is what the running process does; a silent mismatch masks
// audit-mode traffic or leaves mask-mode traffic unmasked (P2-1).
function assertReusable(health, cfg) {
  if (cfg.mode === 'mask' && health.mode !== 'mask') {
    throw new Error(`llm-guard on 127.0.0.1:${cfg.port} runs mode=${health.mode}; restart it with mode=mask`);
  }
  if (cfg.mode === 'audit' && health.mode === 'mask') {
    throw new Error(`llm-guard on 127.0.0.1:${cfg.port} runs mode=mask but this plugin is configured for mode=audit; restart it with mode=audit, or set mode=mask to mask traffic`);
  }
}

// A reused instance is checked only at activation otherwise: a dead or re-moded guard goes unnoticed while DSH runs (P2-15).
export function startHealthWatchdog(port, { mode, logger, intervalMs = WATCHDOG_INTERVAL_MS, token = null }) {
  let unhealthy = false;
  const timer = setInterval(async () => {
    const found = await probeGuard(port, token);
    const bad = !found?.guard || found.mode !== mode;
    if (bad && !unhealthy) {
      // No auto-restart: the manual instance belongs to the operator; warn loudly and keep DSH's lifecycle intact.
      unhealthy = true;
      logger.warn('reused llm-guard on 127.0.0.1:%d is no longer healthy or changed mode (expected %s); protected traffic may fail', port, mode);
    } else if (!bad) {
      unhealthy = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function reuseGuard(health, cfg, logger, token) {
  assertReusable(health, cfg);
  if (health.mode === 'audit') {
    logger.warn('reusing an audit-mode llm-guard on 127.0.0.1:%d: traffic is logged but NOT masked (the plugin config also asks for audit)', cfg.port);
  }
  if (health.version !== ownVersion) {
    // Health version is package.json semver, not build identity: stay in reuse (A-5 decision) but make the delta visible.
    logger.warn('llm-guard on 127.0.0.1:%d runs version %s, this bundle is %s; reusing it - restart the instance to run this build', cfg.port, health.version, ownVersion);
  }
  logger.info('reusing external llm-guard on 127.0.0.1:%d (challenge-response verified with .guard-token)', cfg.port);
  return startHealthWatchdog(cfg.port, { mode: health.mode, logger, token });
}

// Row config carries only configPath; composition may pass null, and other row keys are not proxy settings (P2-10).
export function rowConfig(config, logger) {
  const row = config && typeof config === 'object' ? config : {};
  for (const key of Object.keys(row)) {
    if (key !== 'configPath') logger.warn('plugin config key "%s" is ignored: only configPath is read, proxy settings live in config.json', key);
  }
  return row;
}

export async function apply(ctx, config = {}) {
  const logger = ctx.logger('llm-guard');
  const row = rowConfig(config, logger);
  await ctx.effect(async () => {
    const cfg = loadPluginConfig(resolveConfigPath(configPathOf(row)));
    // port:0 listens on an ephemeral port the baseURL override cannot know: the plugin would be green but bypassed (P2-14).
    if (cfg.port === 0) throw new Error('llm-guard: config port 0 is not supported by the plugin; the baseURL override needs a fixed port - set port in config.json');
    const tokenFile = resolveTokenFile();
    let token = readToken(tokenFile);
    if (!token) logger.warn('no readable guard token file (%s); reuse of an already running guard is disabled because it cannot be authenticated', tokenFile);
    const health = await probeGuardWithRetry(cfg.port, token);
    if (health?.foreign === 'unauthenticated') {
      // A valid marker without a valid proof is a foreign process, a port squatter, or a manual instance older than
      // 2.2.0: reuse would be unauthenticated, so fail closed and let EADDRINUSE below surface the conflict.
      logger.warn('port %d answers a valid llm-guard health but failed the challenge-response proof (foreign process, port squatter, or a manual instance older than 2.2.0); restart the manual instance on this build', cfg.port);
    } else if (health?.foreign) {
      // An unrelated local service is not a guard; starting ours then fails closed on EADDRINUSE.
      logger.warn('port %d answers {ok:true} without a valid llm-guard health marker', cfg.port);
    } else if (health?.guard) {
      return reuseGuard(health, cfg, logger, token);
    }
    let started;
    try {
      started = await startServer(cfg, { tokenFile });
    } catch (e) {
      // Lost the bind race to a guard that appeared meanwhile: reusing it is safer than failing activation (P2-3).
      if (e?.code !== 'EADDRINUSE') throw e;
      // Our own failed start may have created the token file before listen() failed: a harmless side effect, the
      // late probe simply uses it (R4-REV-07).
      token = readToken(tokenFile);
      const late = await probeGuardWithRetry(cfg.port, token);
      if (late?.guard) return reuseGuard(late, cfg, logger, token);
      throw e;
    }
    // A throwing log exporter must not orphan the listener: close it before rethrowing (P2-8).
    try {
      // Unreadable or partially skipped secret files leave the vault smaller than the operator expects; surface both cases (P2-2).
      for (const w of started.vault.loadWarnings) {
        if (w.reason) logger.warn('secret file %s not loaded: %s', w.file, w.reason);
        else logger.warn('secret file %s loaded with skipped values: short=%d, inline-comment=%d, too-long=%d', w.file, w.skippedShort, w.skippedComment, w.skippedLong);
      }
      logger.info('llm-guard listening on 127.0.0.1:%d mode=%s', started.port, cfg.mode);
    } catch (e) {
      await started.close();
      throw e;
    }
    return () => started.close();
  });
  // Skill and tool live on the host registries when present; optional so minimal profiles keep the proxy-only plugin.
  ctx.effect(() => {
    const disposers = [];
    const skills = ctx.get('skills');
    if (skills) {
      const file = path.join(packageDir, 'docs', 'skill-setup.md');
      disposers.push(skills.register({
        name: 'llm-guard-setup',
        description: 'Установка, настройка и проверка llm-guard в DSH: config.json, baseURL-override маршрутов провайдеров, статус и диагностика инструментом llm_guard. Загружай при запросах про защиту LLM-трафика от утечки секретов.',
        // validateDefinition requires source at load time; register() only fills invocation/provider.
        source: 'runtime',
        content: readFileSync(file, 'utf8'),
        path: file,
        resourceBase: { kind: 'directory', path: packageDir },
        invocation: { modelInvocable: true, userInvocable: true },
      }));
    }
    const tools = ctx.get('tools');
    if (tools) {
      disposers.push(tools.register(guardToolDefinition({
        configPath: () => configPathOf(row),
        readConfigs: () => readRowConfigs(ctx),
        tokenFile: resolveTokenFile(),
        getEditor: () => ctx.get('configEditor'),
        stateFile: path.join(packageDir, '.guard-overrides.json'),
      })));
    }
    return () => { for (const d of disposers.reverse()) d(); };
  });
}
