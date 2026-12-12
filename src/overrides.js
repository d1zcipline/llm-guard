import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { editorEdit, editorEntries } from './dsh-compat.js';

const LOOPBACK = '(?:127\\.0\\.0\\.1|localhost|\\[::1\\])';
// A named route is a guard route on any port (a second instance is still a guard); the root form is this instance.
const NAMED_GUARD_RE = new RegExp('^http://' + LOOPBACK + ':\\d+/r/[a-z][a-z0-9-]{0,31}(?:/v1)?/?$');
// Our own override target (with or without the /v1 path): seeing it again means the saved "previous" is the original.
const LOCAL_GUARD_ROOT_RE = new RegExp('^http://' + LOOPBACK + ':\\d+(?:/v1)?/?$');

function guardedUrl(baseURL, port) {
  if (typeof baseURL !== 'string') return false;
  return new RegExp('^http://' + LOOPBACK + ':' + Number(port) + '(?:/v1)?/?$').test(baseURL) || NAMED_GUARD_RE.test(baseURL);
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

// The DeepSeek Account route authenticates against its own endpoint; a baseURL override breaks it and must never be
// routed through the guard. The id is the only stable marker across DSH versions.
export function isAccountRoute(id) {
  return typeof id === 'string' && /account/i.test(id);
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
export function routeSummary(configs, port) {
  const routes = [];
  for (const { id, config } of configs ?? []) {
    if (id === 'llm-deepseek') routes.push({ route: id, baseURL: config?.baseURL ?? null });
    if (id === 'llm-pi-ai') {
      for (const [name, p] of Object.entries(config?.providers ?? {})) routes.push({ route: `${id}:${name}`, baseURL: p?.baseURL ?? null });
    }
  }
  return routes.map(r => ({ ...r, guarded: guardedUrl(r.baseURL, port) }));
}

const OPENAI_APIS = new Set(['openai-completions', 'openai-responses']);

// Pure plan of what apply-overrides would change; guarded routes and unknown protocols are skipped, never guessed.
export function overridePlan(configs, port, routes) {
  const root = `http://127.0.0.1:${port}`;
  const want = routes ? new Set(routes) : null;
  const plan = [];
  for (const { id, config, override } of configs ?? []) {
    // Always, even when explicitly requested: pointing Account at the guard breaks its own auth flow.
    if (isAccountRoute(id)) { plan.push({ route: id, skip: 'account route is never proxied' }); continue; }
    if (id === 'llm-deepseek') {
      if (want && !want.has(id)) continue;
      const previous = config?.baseURL ?? null;
      if (guardedUrl(previous, port)) { plan.push({ route: id, skip: 'already guarded' }); continue; }
      plan.push({ route: id, entryId: id, protocol: 'anthropic', url: root, previous, own: Object.hasOwn(override ?? {}, 'baseURL') });
    }
    if (id === 'llm-pi-ai') {
      for (const [name, p] of Object.entries(config?.providers ?? {})) {
        const route = `${id}:${name}`;
        if (want && !want.has(route)) continue;
        const protocol = p?.api === 'anthropic-messages' ? 'anthropic' : OPENAI_APIS.has(p?.api) ? 'openai' : null;
        if (!protocol) { plan.push({ route, skip: 'api missing or unsupported; set api explicitly' }); continue; }
        const url = protocol === 'anthropic' ? root : `${root}/v1`;
        const previous = p?.baseURL ?? null;
        if (guardedUrl(previous, port)) { plan.push({ route, skip: 'already guarded' }); continue; }
        const own = Object.hasOwn((override ?? {}).providers ?? {}, name) && Object.hasOwn((override ?? {}).providers?.[name] ?? {}, 'baseURL');
        plan.push({ route, entryId: id, provider: name, protocol, url, previous, own });
      }
    }
  }
  // One guard instance forwards a protocol to exactly one configured upstream: routing two different hosts through
  // it would send one provider's key to the other provider's host. Refuse instead of silently crossing providers.
  const changes = plan.filter(p => !p.skip);
  for (const protocol of new Set(changes.map(p => p.protocol))) {
    const group = changes.filter(p => p.protocol === protocol);
    const origins = new Set(group.map(p => originOf(p.previous)).filter(Boolean));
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
export async function applyOverrides({ editor, configs, port, routes, stateFile }) {
  const plan = overridePlan(configs, port, routes);
  const skipped = plan.filter(p => p.skip);
  const changes = plan.filter(p => !p.skip);
  if (!changes.length) return { applied: [], skipped };
  const state = readState(stateFile);
  for (const p of changes) {
    // A re-apply after a port change sees our own previous guard URL as the provider's current value; overwriting
    // the saved original here would make remove-overrides restore a dead guard URL instead of the provider.
    const saved = state[p.route];
    if (!saved || !LOCAL_GUARD_ROOT_RE.test(p.previous)) state[p.route] = { previous: p.previous, own: p.own };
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
    const { previous, own } = state[route];
    const entryId = route.split(':')[0];
    const provider = route.includes(':') ? route.slice(entryId.length + 1) : null;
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
