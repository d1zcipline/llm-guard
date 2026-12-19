// Optional, best-effort protocol lookup for DSH pi-ai catalog routes that omit `api`.
// The catalog belongs to the installed DSH runtime, not to llm-guard; failure returns an empty map and
// callers keep the previous safe skip.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let cached = null;
const API_PROTOCOL = { 'anthropic-messages': 'anthropic', 'openai-completions': 'openai' };

export async function loadPiAiCatalog() {
  if (cached) return cached;
  const install = process.env.DSH_INSTALL_DIR;
  if (!install) return cached = {};
  const candidates = [
    path.resolve(install, '..', '..', '@earendil-works', 'pi-ai', 'dist', 'providers', 'all.js'),
    path.resolve(install, '..', 'dsh-llm-pi-ai', 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'all.js'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const mod = await import(pathToFileURL(file).href);
      const rawProviders = typeof mod.builtinProviders === 'function' ? mod.builtinProviders() : mod.builtinProviders;
      const providers = Array.isArray(rawProviders) ? rawProviders : [];
      if (!providers.length || typeof mod.getBuiltinModels !== 'function') continue;
      const out = {};
      for (const p of providers) {
        if (!p?.id) continue;
        let models = [];
        try { models = mod.getBuiltinModels(p.id); } catch { /* catalog entry unavailable */ }
        const apis = [...new Set((Array.isArray(models) ? models : []).map(m => m?.api).filter(Boolean))];
        out[p.id] = apis.length === 1 ? (API_PROTOCOL[apis[0]] ?? 'unsupported') : apis.length > 1 ? 'mixed' : null;
      }
      cached = out;
      return out;
    } catch { /* try next candidate; leave safe-skips intact */ }
  }
  return cached = {};
}
