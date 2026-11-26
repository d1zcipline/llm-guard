import { loadConfig } from './src/config.js';
import { startServer } from './src/server.js';

async function isGuardHealthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
    const body = await res.json();
    return res.ok && body.ok === true;
  } catch {
    return false;
  }
}

export async function apply(ctx, config = {}) {
  const logger = ctx.logger('llm-guard');
  await ctx.effect(async () => {
    const cfg = loadConfig(config.configPath);
    // A manually started proxy (make start, e.g. in Rex) must outlive DSH: reuse it instead of fighting for the port.
    if (await isGuardHealthy(cfg.port)) {
      logger.info('reusing external llm-guard on 127.0.0.1:%d', cfg.port);
      return () => {};
    }
    const { port, close } = await startServer(cfg);
    logger.info('llm-guard listening on 127.0.0.1:%d mode=%s', port, cfg.mode);
    return () => close();
  });
}