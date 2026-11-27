import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { startServer } from './src/server.js';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const ownVersion = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;

const PROBE_ATTEMPTS = 3;
const PROBE_BACKOFF_MS = 40;
const WATCHDOG_INTERVAL_MS = 30000;

// A relative configPath must not silently follow the DSH process cwd.
function resolveConfigPath(configPath) {
  return configPath ? path.resolve(packageDir, configPath) : undefined;
}

// JSON.parse quotes the first bytes of its input in the error message; on a mistyped configPath that is a secret
// fragment, and an activation log must never carry file contents (P2-6).
function loadPluginConfig(configPath) {
  try {
    return loadConfig(configPath);
  } catch (e) {
    if (e instanceof SyntaxError || /JSON/i.test(String(e?.message))) {
      throw new Error('config ' + (configPath ?? '(default config.json)') + ': invalid JSON (file contents are not logged)');
    }
    throw e;
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// The marker and field types are a shape check, not authentication: any local process able to own the port can mimic
// them. This rejects accidental {ok:true} services; the residual forged-instance risk is documented in docs/security.md (P2-4).
function validHealth(body) {
  return body?.ok === true
    && body.guard === 'llm-guard'
    && (body.mode === 'mask' || body.mode === 'audit')
    && typeof body.version === 'string' && body.version.length > 0;
}

async function probeGuard(port) {
  try {
    // redirect:'error' keeps the guard-wide invariant: a local 302 must not become an external health fetch.
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000), redirect: 'error' });
    const body = await res.json();
    if (!res.ok || body?.ok !== true) return null;
    if (!validHealth(body)) return { foreign: true };
    return { guard: true, mode: body.mode, version: body.version };
  } catch {
    return null;
  }
}

// A manual instance may still be binding, or its health may be over the concurrency cap for a moment: a single probe
// is a race that ends in EADDRINUSE instead of reuse (P2-3).
async function probeGuardWithRetry(port) {
  for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
    const found = await probeGuard(port);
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
export function startHealthWatchdog(port, { mode, logger, intervalMs = WATCHDOG_INTERVAL_MS }) {
  let unhealthy = false;
  const timer = setInterval(async () => {
    const found = await probeGuard(port);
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

function reuseGuard(health, cfg, logger) {
  assertReusable(health, cfg);
  if (health.mode === 'audit') {
    logger.warn('reusing an audit-mode llm-guard on 127.0.0.1:%d: traffic is logged but NOT masked (the plugin config also asks for audit)', cfg.port);
  }
  if (health.version !== ownVersion) {
    // Health version is package.json semver, not build identity: stay in reuse (A-5 decision) but make the delta visible.
    logger.warn('llm-guard on 127.0.0.1:%d runs version %s, this bundle is %s; reusing it - restart the instance to run this build', cfg.port, health.version, ownVersion);
  }
  logger.info('reusing external llm-guard on 127.0.0.1:%d', cfg.port);
  return startHealthWatchdog(cfg.port, { mode: health.mode, logger });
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
  await ctx.effect(async () => {
    const row = rowConfig(config, logger);
    const cfg = loadPluginConfig(resolveConfigPath(row.configPath));
    // port:0 listens on an ephemeral port the baseURL override cannot know: the plugin would be green but bypassed (P2-14).
    if (cfg.port === 0) throw new Error('llm-guard: config port 0 is not supported by the plugin; the baseURL override needs a fixed port - set port in config.json');
    const health = await probeGuardWithRetry(cfg.port);
    if (health?.foreign) {
      // An unrelated local service is not a guard; starting ours then fails closed on EADDRINUSE.
      logger.warn('port %d answers {ok:true} without a valid llm-guard health marker', cfg.port);
    } else if (health?.guard) {
      return reuseGuard(health, cfg, logger);
    }
    let started;
    try {
      started = await startServer(cfg);
    } catch (e) {
      // Lost the bind race to a guard that appeared meanwhile: reusing it is safer than failing activation (P2-3).
      if (e?.code !== 'EADDRINUSE') throw e;
      const late = await probeGuardWithRetry(cfg.port);
      if (late?.guard) return reuseGuard(late, cfg, logger);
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
}
