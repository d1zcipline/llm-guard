import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { editorEdit, editorEntries } from './dsh-compat.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// A named route is a guard route on any port (a second instance is still a guard); the root form is this instance.
const NAMED_PATH_RE = /^\/r\/([a-z][a-z0-9-]{0,31})(\/v1)?$/;
// pi-ai provider rows carry the route fields at the top level of the row config.
export const PROVIDER_ROW_NAME = '@deepseek-ai/dsh-llm-pi-ai/provider';
const UNSUPPORTED_APIS = new Set(['openai-responses']);

function parseGuardUrl(baseURL) {
  if (typeof baseURL !== 'string' || !baseURL.trim()) return null;
  let url;
  try { url = new URL(baseURL.trim()); } catch { return null; }
  if (url.protocol !== 'http:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.endsWith('.') ? url.hostname.slice(0, -1) : url.hostname;
  if (!LOOPBACK_HOSTS.has(host)) return null;
  return { port: url.port ? Number(url.port) : 80, path: url.pathname.replace(/\/+$/, '') || '/' };
}

// `anthropic` routes are served at the root, `openai` routes under /v1; a named /r/<name> route follows the same rule.
// protocol=null (unknown api) accepts either shape so legacy catalog routes are still recognised.
export function guardedUrl(baseURL, port, protocol = null) {
  if (UNSUPPORTED_APIS.has(protocol)) return false;
  const parsed = parseGuardUrl(baseURL);
  if (!parsed) return false;
  if (parsed.path === '/' || parsed.path === '/v1') {
    if (parsed.port !== Number(port)) return false;
    if (parsed.path === '/v1') return protocol !== 'anthropic';
    return protocol !== 'openai';
  }
  const named = NAMED_PATH_RE.exec(parsed.path);
  if (!named) return false;
  if (named[2]) return protocol !== 'anthropic';
  return protocol !== 'openai';
}

function looksLikeGuardUrl(baseURL, port) {
  const parsed = parseGuardUrl(baseURL);
  if (!parsed) return false;
  if (parsed.port === Number(port)) return true;
  return /^\/r\/[a-z][a-z0-9-]{0,31}(?:\/|$)/.test(parsed.path);
}

// A loopback guard target (root or named /r/<name>, with or without /v1) left in the profile by an earlier apply:
// seeing it again means the saved "previous" still holds the original provider endpoint.
function isGuardTargetUrl(baseURL) {
  const parsed = parseGuardUrl(baseURL);
  if (!parsed) return false;
  return parsed.path === '/' || parsed.path === '/v1' || NAMED_PATH_RE.test(parsed.path);
}

export function apiProtocol(api) {
  if (api === 'anthropic-messages') return 'anthropic';
  if (api === 'openai-completions') return 'openai';
  return null;
}

export function isUnsupportedApi(api) {
  return UNSUPPORTED_APIS.has(api);
}

// Shared route annotation for routeSummary and the profile-patch reader (doctor CLI).
export function routeGuardInfo(baseURL, port, api, catalogProtocol = null) {
  const unsupported = isUnsupportedApi(api) || catalogProtocol === 'unsupported' || catalogProtocol === 'mixed';
  const protocol = apiProtocol(api) ?? (catalogProtocol === 'anthropic' ? 'anthropic' : catalogProtocol === 'openai' ? 'openai' : null);
  const guarded = !unsupported && guardedUrl(baseURL, port, protocol);
  const info = { protocol, guarded };
  if (guarded) info.guardPort = parseGuardUrl(baseURL).port;
  if (!guarded && !unsupported && looksLikeGuardUrl(baseURL, port)) info.wrongPath = true;
  return info;
}

function originOf(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try { return new URL(url.trim()).origin; } catch { return null; }
}

export function isPiAiProviderRow({ id, name, config } = {}) {
  if (name === PROVIDER_ROW_NAME) return true;
  // Older editor stubs may omit `name`; the row ids DSH generates are still unambiguous with a provider key.
  return typeof id === 'string' && id.startsWith('llm-pi-ai-') && typeof config?.provider === 'string';
}

// The DeepSeek Account route authenticates against its own endpoint; a baseURL override breaks it and must never be
// routed through the guard. The id is the only stable marker across DSH versions.
export function isAccountRoute(id) {
  return typeof id === 'string' && /account(?:$|[-_])/i.test(id);
}

// Rows that already carry an Account baseURL override; the caller reports them instead of silently ignoring the breakage.
export function accountRoutes(configs) {
  const routes = [];
  for (const { id, config } of configs ?? []) {
    if (!isAccountRoute(id)) continue;
    const baseURL = config?.baseURL;
    if (typeof baseURL === 'string' && baseURL !== '') routes.push({ route: id, baseURL });
  }
  return routes;
}

// Which provider routes point at the guard. configs: live row configs [{id, config, override}].
export function routeSummary(configs, port, catalog = null) {
  if (configs == null) return null;
  const routes = [];
  for (const row of configs) {
    const { id, config } = row;
    if (isAccountRoute(id)) continue;
    if (id === 'llm-deepseek') {
      const baseURL = config?.baseURL ?? null;
      routes.push({ route: id, baseURL, ...routeGuardInfo(baseURL, port, 'anthropic-messages') });
      continue;
    }
    if (id === 'llm-pi-ai') {
      for (const [name, p] of Object.entries(config?.providers ?? {})) {
        const baseURL = p?.baseURL ?? null;
        const cat = p?.api ? null : catalog?.[name] ?? null;
        routes.push({ route: `${id}:${name}`, baseURL, ...routeGuardInfo(baseURL, port, p?.api, cat) });
      }
      continue;
    }
    if (isPiAiProviderRow(row)) {
      const baseURL = config?.baseURL ?? null;
      const cat = config?.api ? null : catalog?.[config?.provider] ?? null;
      routes.push({ route: id, baseURL, ...routeGuardInfo(baseURL, port, config?.api, cat) });
    }
  }
  return routes;
}

function unsupportedReason(api) {
  return `api ${api} is not supported by the guard: the proxy does not serve /v1/responses`;
}

// Pure plan of what apply-overrides would change; guarded routes and unknown protocols are skipped, never guessed.
export function overridePlan(configs, port, routes, catalog = null) {
  const root = `http://127.0.0.1:${port}`;
  const want = routes ? new Set(routes) : null;
  const plan = [];
  for (const row of configs ?? []) {
    const { id, config, override } = row;
    // Always, even when explicitly requested: pointing Account at the guard breaks its own auth flow.
    if (isAccountRoute(id)) { plan.push({ route: id, skip: 'account route is never proxied' }); continue; }
    if (id === 'llm-deepseek') {
      if (want && !want.has(id)) continue;
      const previous = config?.baseURL ?? null;
      if (guardedUrl(previous, port, 'anthropic')) { plan.push({ route: id, skip: 'already guarded' }); continue; }
      plan.push({ route: id, entryId: id, protocol: 'anthropic', url: root, previous, own: Object.hasOwn(override ?? {}, 'baseURL') });
      continue;
    }
    if (id === 'llm-pi-ai') {
      for (const [name, p] of Object.entries(config?.providers ?? {})) {
        const route = `${id}:${name}`;
        if (want && !want.has(route)) continue;
        if (isUnsupportedApi(p?.api)) { plan.push({ route, skip: unsupportedReason(p.api) }); continue; }
        let protocol = apiProtocol(p?.api);
        const cat = p?.api ? null : catalog?.[name] ?? null;
        if (!protocol && !p?.api) {
          if (cat === 'anthropic' || cat === 'openai') protocol = cat;
          else if (cat === 'mixed') { plan.push({ route, skip: 'catalog models use multiple protocols; set api explicitly or configure routes.<name>' }); continue; }
          else if (cat === 'unsupported') { plan.push({ route, skip: 'catalog provider uses a protocol the guard does not serve' }); continue; }
        }
        if (!protocol) { plan.push({ route, skip: 'api missing or unsupported; set api explicitly' }); continue; }
        const url = protocol === 'anthropic' ? root : `${root}/v1`;
        const previous = p?.baseURL ?? null;
        if (guardedUrl(previous, port, protocol)) { plan.push({ route, skip: 'already guarded' }); continue; }
        const own = Object.hasOwn((override ?? {}).providers ?? {}, name) && Object.hasOwn((override ?? {}).providers?.[name] ?? {}, 'baseURL');
        plan.push({ route, entryId: id, provider: name, protocol, url, previous, own });
      }
      continue;
    }
    if (isPiAiProviderRow(row)) {
      if (want && !want.has(id)) continue;
      if (isUnsupportedApi(config?.api)) { plan.push({ route: id, skip: unsupportedReason(config.api) }); continue; }
      let protocol = apiProtocol(config?.api);
      const cat = config?.api ? null : catalog?.[config?.provider] ?? null;
      if (!protocol && !config?.api) {
        if (cat === 'anthropic' || cat === 'openai') protocol = cat;
        else if (cat === 'mixed') { plan.push({ route: id, skip: 'catalog models use multiple protocols; set api explicitly or configure routes.<name>' }); continue; }
        else if (cat === 'unsupported') { plan.push({ route: id, skip: 'catalog provider uses a protocol the guard does not serve' }); continue; }
      }
      if (!protocol) { plan.push({ route: id, skip: 'api missing or unsupported; set api explicitly' }); continue; }
      const url = protocol === 'anthropic' ? root : `${root}/v1`;
      const previous = config?.baseURL ?? null;
      if (guardedUrl(previous, port, protocol)) { plan.push({ route: id, skip: 'already guarded' }); continue; }
      plan.push({ route: id, entryId: id, protocol, url, previous, own: Object.hasOwn(override ?? {}, 'baseURL') });
    }
  }
  // One guard instance forwards a protocol to exactly one configured upstream: routing two different hosts through
  // it would send one provider's key to the other provider's host. Refuse instead of silently crossing providers.
  const changes = plan.filter(p => !p.skip);
  for (const protocol of new Set(changes.map(p => p.protocol))) {
    const group = changes.filter(p => p.protocol === protocol);
    const unknown = group.find(p => originOf(p.previous) === null);
    if (unknown) {
      for (const p of group) p.skip = `baseURL missing or invalid for ${unknown.route}; set baseURL explicitly or configure routes.<name> and use /r/<name> URLs`;
      continue;
    }
    const origins = new Set(group.map(p => originOf(p.previous)));
    if (origins.size > 1) {
      for (const p of group) p.skip = 'providers use different hosts; configure routes.<name> and use /r/<name> URLs';
    }
  }
  return plan;
}

function readState(file) {
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (e) { if (e?.code === 'ENOENT') return {}; throw e; }
  try { const j = JSON.parse(raw); return j && typeof j === 'object' && !Array.isArray(j) ? j : {}; }
  catch { throw new Error('llm-guard: override state is corrupt: ' + file); }
}

function writeState(file, state) {
  writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  // mode only applies on create; tighten a pre-existing 0644 state from older builds too.
  chmodSync(file, 0o600);
}

// Point the planned routes at the guard through the profile config editor, saving previous values for restore.
// State is written before the edits so a failed edit still leaves a restore path.
export async function applyOverrides({ editor, configs, port, routes, stateFile, catalog = null }) {
  const plan = overridePlan(configs, port, routes, catalog);
  const skipped = plan.filter(p => p.skip);
  const changes = plan.filter(p => !p.skip);
  if (!changes.length) return { applied: [], skipped };
  const state = readState(stateFile);
  for (const p of changes) {
    // A re-apply after a port change sees our own previous guard URL as the provider's current value; overwriting
    // the saved original here would make remove-overrides restore a dead guard URL instead of the provider.
    const saved = state[p.route];
    if (!saved || !isGuardTargetUrl(p.previous)) {
      state[p.route] = { previous: p.previous, own: p.own, entryId: p.entryId, provider: p.provider ?? null };
    } else {
      // State written by older builds has no routing metadata; enrich it without touching the saved original.
      if (!Object.hasOwn(saved, 'entryId')) saved.entryId = p.entryId;
      if (!Object.hasOwn(saved, 'provider')) saved.provider = p.provider ?? null;
    }
  }
  writeState(stateFile, state);
  const applied = [];
  for (const p of changes) {
    const entry = editorEntries(editor).find(e => e.options.id === p.entryId);
    if (!entry) throw new Error('llm-guard: config entry not found: ' + p.entryId);
    await editorEdit(editor, entry, (current, inherited) => {
      const merged = { ...inherited, ...current };
      if (p.provider) {
        const providers = { ...merged.providers };
        providers[p.provider] = { ...providers[p.provider], baseURL: p.url };
        return { ...merged, providers };
      }
      return { ...merged, baseURL: p.url };
    });
    applied.push(p.route);
  }
  return { applied, skipped };
}

// Restore the saved previous Base URLs (or drop the key when the profile did not own it); idempotent.
export async function removeOverrides({ editor, stateFile }) {
  const state = readState(stateFile);
  const restored = [];
  for (const route of Object.keys(state)) {
    const saved = state[route] ?? {};
    const { previous, own } = saved;
    const fallbackEntryId = route.split(':')[0];
    const fallbackProvider = route.includes(':') ? route.slice(fallbackEntryId.length + 1) : null;
    // Provider-row ids may contain ':'; never infer the dict provider from the route key when the state says otherwise.
    const entryId = saved.entryId ?? fallbackEntryId;
    const provider = Object.hasOwn(saved, 'provider') ? saved.provider : fallbackProvider;
    const entry = editorEntries(editor).find(e => e.options.id === entryId);
    if (!entry) throw new Error('llm-guard: config entry not found: ' + entryId);
    await editorEdit(editor, entry, (current, inherited) => {
      const merged = { ...inherited, ...current };
      const restore = obj => {
        const next = { ...obj };
        if (own && previous != null) next.baseURL = previous; else delete next.baseURL;
        return next;
      };
      if (provider) {
        const providers = { ...merged.providers };
        providers[provider] = restore(providers[provider] ?? {});
        return { ...merged, providers };
      }
      return restore(merged);
    });
    delete state[route];
    writeState(stateFile, state);
    restored.push(route);
  }
  return { restored };
}
