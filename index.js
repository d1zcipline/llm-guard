import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { startServer } from './src/server.js';

const packageDir = path.dirname(fileURLToPath(import.meta.url));
const ownVersion = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;

// A relative configPath must not silently follow the DSH process cwd.
function resolveConfigPath(configPath) {
  return configPath ? path.resolve(packageDir, configPath) : undefined;
}

async function probeGuard(port) {
  try {
    // redirect:'error' keeps the guard-wide invariant: a local 302 must not become an external health fetch.
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000), redirect: 'error' });
    const body = await res.json();
    if (!res.ok || body?.ok !== true) return null;
    return { guard: body.guard === 'llm-guard', mode: body.mode, version: body.version };
  } catch {
    return null;
  }
}

export async function apply(ctx, config = {}) {
  const logger = ctx.logger('llm-guard');
  await ctx.effect(async () => {
    const cfg = loadConfig(resolveConfigPath(config.configPath));
    // A manually started proxy (make start, e.g. in Rex) must outlive DSH: reuse it instead of fighting for the port.
    const health = await probeGuard(cfg.port);
    if (health && !health.guard) {
      // An unrelated local service is not a guard; starting ours then fails closed on EADDRINUSE.
      logger.warn('port %d answers {ok:true} without the llm-guard marker', cfg.port);
    } else if (health) {
      if (health.mode !== 'mask') {
        throw new Error(`llm-guard on 127.0.0.1:${cfg.port} runs mode=${health.mode}; restart it with mode=mask`);
      }
      if (health.version !== ownVersion) {
        logger.warn('llm-guard on 127.0.0.1:%d runs version %s, this bundle is %s; reusing the older build', cfg.port, health.version, ownVersion);
      }
      logger.info('reusing external llm-guard on 127.0.0.1:%d', cfg.port);
      return () => {};
    }
    const { port, vault, close } = await startServer(cfg);
    // Unreadable secret files leave the vault smaller than the operator expects; surface them instead of failing open silently.
    for (const w of vault.loadWarnings) logger.warn('secret file %s not loaded: %s', w.file, w.reason);
    logger.info('llm-guard listening on 127.0.0.1:%d mode=%s', port, cfg.mode);
    return () => close();
  });
}
