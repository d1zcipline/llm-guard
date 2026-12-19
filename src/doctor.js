import { configHashOf } from './config.js';
import { isAccountRoute } from './overrides.js';
import { parsePatchDocument } from './profile-patch.js';

export { configHashOf };

// Doctor output is shared with terminals/logs; credentials or query tokens in a provider baseURL must not be echoed.
export function displayBaseURL(value) {
  if (typeof value !== 'string' || !value) return value ?? null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[non-http baseURL]';
    const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
    return url.origin + pathname;
  } catch { return '[invalid baseURL]'; }
}

// One diagnosis shared by the agent tool, the CLI and the UI; pure so every case is testable without DSH.
// health: probeGuard result (null = nothing answers, {foreign} = unauthenticated, {guard,mode,version} = verified).
// configHash: configHashOf(the file on disk) — differs from health.configHash when the file was edited after start.
// accountRoutes/deepseekBaseUrl are the DeepSeek Account hazards: it must stay direct, so any override is an error.
export function doctorFindings({ health, cfg, routes, configError, configHash, accountRoutes = [], deepseekBaseUrl = false, port = null }) {
  const findings = [];
  const knownRoutes = Array.isArray(routes) ? routes : null;
  // Only the effective declaration of a provider route describes live traffic; shadowed duplicates are ignored.
  const activeRoutes = (knownRoutes ?? []).filter(r => r && !r.shadowed);
  const guardedHere = activeRoutes.filter(r => r.guarded && (port == null || r.guardPort == null || r.guardPort === port));
  const guardedElsewhere = activeRoutes.filter(r => r.guarded && port != null && r.guardPort != null && r.guardPort !== port);
  const wrongPath = activeRoutes.filter(r => r.wrongPath);
  if (configError) findings.push({ severity: 'error', code: 'config', message: String(configError) });
  if (!knownRoutes) findings.push({ severity: 'info', code: 'routes-unknown', message: 'configEditor unavailable; routes were not inspected' });
  if (health?.foreign) {
    findings.push({ severity: 'error', code: 'foreign-port', message: `port ${cfg?.port} answers but is not an authenticated llm-guard`, remedy: 'stop the foreign process or change port in config.json' });
  } else if (!health?.guard) {
    if (knownRoutes) {
      if (guardedHere.length) findings.push({ severity: 'error', code: 'fail-closed', message: `${guardedHere.length} route(s) point at the guard but it is not running; protected requests fail`, remedy: 'enable the plugin or run make start, or remove the baseURL overrides' });
      else if (!wrongPath.length && guardedElsewhere.length) findings.push({ severity: 'warn', code: 'guard-port-mismatch', message: `guarded route(s) point at another guard port (${guardedElsewhere.map(r => r.guardPort).filter((v, i, a) => a.indexOf(v) === i).join(', ')}), while this check probed :${port}`, remedy: 'run doctor for the other guard port or point the route at this instance' });
      else if (!wrongPath.length) findings.push({ severity: 'info', code: 'stopped', message: 'guard is not running and no route points at it', remedy: 'enable the plugin to start protecting traffic' });
    }
  } else {
    if (knownRoutes && !guardedHere.length && !wrongPath.length) {
      if (guardedElsewhere.length) findings.push({ severity: 'warn', code: 'guard-port-mismatch', message: `guarded route(s) point at another guard port (${guardedElsewhere.map(r => r.guardPort).filter((v, i, a) => a.indexOf(v) === i).join(', ')}), not at this verified instance on :${port}`, remedy: 'run doctor for the other guard port or point the route at this instance' });
      else findings.push({ severity: 'warn', code: 'unprotected', message: 'guard is running but no provider route points at it; traffic is NOT masked', remedy: 'Settings → Models → provider → Edit → Advanced settings → Base URL → the guard URL' });
    }
    if (health.mode === 'audit') findings.push({ severity: 'warn', code: 'audit-mode', message: 'guard runs in audit mode: traffic is logged but NOT masked', remedy: 'set mode=mask in config.json and restart the proxy' });
    if (cfg && health.mode !== cfg.mode) findings.push({ severity: 'error', code: 'mode-mismatch', message: `guard runs mode=${health.mode} but config asks mode=${cfg.mode}`, remedy: 'restart the guard with the configured mode' });
    // config.json is read once at startup: an edit that is not a mode change otherwise applies silently never.
    if (configHash && health.configHash && health.configHash !== configHash) {
      findings.push({ severity: 'warn', code: 'config-drift', message: 'config.json changed after the guard started; the running proxy still uses the previous settings', remedy: 'restart the proxy to apply (toggle the plugin or make start); the vault is cleared' });
    }
  }
  for (const route of wrongPath) {
    findings.push({
      severity: 'error',
      code: 'wrong-proxy-path',
      message: `route ${route.route} points at the guard with the wrong path for ${route.protocol ?? 'its API'}; the guard rejects such requests`,
      remedy: route.protocol === 'openai'
        ? 'use http://127.0.0.1:<port>/v1 or http://127.0.0.1:<port>/r/<name>/v1 (OpenAI-compatible routes need /v1)'
        : route.protocol === 'anthropic'
          ? 'use http://127.0.0.1:<port>/ or http://127.0.0.1:<port>/r/<name> (Anthropic routes have no /v1 prefix)'
          : 'use the guard URL with the endpoint path expected by the provider API',
    });
  }
  findings.push(...accountFindings({ accountRoutes, deepseekBaseUrl }));
  return findings;
}

// The Account row must stay direct. A baseURL on it (from an older profile or a manual edit) breaks its auth flow,
// so it is reported as a hazard. Determine it from parsed YAML: only the row's own config level counts, and text
// inside block scalars or nested maps (providers.gw.baseURL) is not a config field. null means unknown/unparseable.
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectAccountBaseURLs(node, out) {
  if (Array.isArray(node)) { for (const item of node) collectAccountBaseURLs(item, out); return; }
  if (!isPlainObject(node)) return;
  if (Array.isArray(node.insert)) collectAccountBaseURLs(node.insert, out);
  if (typeof node.id === 'string' && isAccountRoute(node.id)) {
    const config = isPlainObject(node.config) ? node.config : null;
    if ((config && Object.hasOwn(config, 'baseURL')) || Object.hasOwn(node, 'baseURL')) out.push(node.id);
  }
}

// IDs of Account rows that carry a baseURL at their own config level; null when the patch is unknown.
export function accountBaseURLsInPatch(text) {
  const doc = parsePatchDocument(text);
  if (doc === null || (typeof doc !== 'object')) return null;
  const out = [];
  if (Array.isArray(doc)) {
    collectAccountBaseURLs(doc, out);
  } else {
    for (const [key, value] of Object.entries(doc)) {
      if (!isPlainObject(value)) continue;
      if (key === 'insert') { collectAccountBaseURLs(value, out); continue; }
      if (!isAccountRoute(key)) continue;
      const config = isPlainObject(value.config) ? value.config : null;
      if ((config && Object.hasOwn(config, 'baseURL')) || Object.hasOwn(value, 'baseURL')) out.push(key);
    }
  }
  return out;
}

export function accountBaseURLInPatch(text) {
  const ids = accountBaseURLsInPatch(text);
  if (ids === null) return null;
  return ids.length > 0;
}

// Account hazards are independent of guard health: they must surface even when the guard cannot be verified.
export function accountFindings({ accountRoutes = [], deepseekBaseUrl = false } = {}) {
  const findings = [];
  if (accountRoutes.length) {
    findings.push({
      severity: 'error',
      code: 'account-guard-override',
      message: 'the DeepSeek Account route has a baseURL override: ' + accountRoutes.map(r => r.route).join(', ') + '; account traffic must go direct',
      remedy: 'remove baseURL from the DeepSeek Account row (it is not guarded)',
    });
  }
  if (deepseekBaseUrl) {
    findings.push({
      severity: 'error',
      code: 'account-env-override',
      message: 'DEEPSEEK_BASE_URL is set; it moves both the API and the Account route and breaks DeepSeek Account',
      remedy: 'unset DEEPSEEK_BASE_URL; point only the llm-deepseek API row at the guard',
    });
  }
  return findings;
}

// The one state worth calling "protected": a verified mask-mode guard behind at least one provider route.
// When the probed port is supplied, a route to another guard instance cannot borrow this instance's health.
export function protectedState(health, routes, port = null) {
  if (routes === null || routes === undefined) return null;
  const guardedHere = routes.filter(r => r && !r.shadowed && r.guarded && (port == null || r.guardPort == null || r.guardPort === port));
  return health?.guard === true && health.mode === 'mask' && guardedHere.length > 0;
}
