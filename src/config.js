import { readFileSync } from 'node:fs';
import { createHmac, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { RULES } from './rules.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(here, '..');

// Runtime credential shared with the DSH plugin; never committed (see .gitignore).
export const guardTokenPath = path.join(projectRoot, '.guard-token');
const GUARD_TOKEN_RE = /^[0-9a-f]{64}$/;

// A helper for index.js: the plugin must reuse only a guard that proves it owns this token file.
export function readGuardToken(file = guardTokenPath) {
  try {
    const token = readFileSync(file, 'utf8').trim();
    return GUARD_TOKEN_RE.test(token) ? token : null;
  } catch { return null; }
}

// Challenge-response proof (A2): a process squatting on the port sees the nonce but cannot compute this without the token.
export function guardAuthProof(token, challenge) {
  return createHmac('sha256', token).update(challenge).digest('hex');
}

// Fingerprint of the normalized config: health carries it so doctor can tell "this file was edited after the proxy
// started" apart from "the proxy is configured this way". Key order must not matter (a formatter is not a change).
export function configHashOf(cfg) {
  const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
    return value;
  };
  return createHash('sha256').update(JSON.stringify(stable(cfg ?? null))).digest('hex').slice(0, 16);
}

const BLOCK_TYPES = new Set([ ...RULES.map(r => r.type), 'PRIVATE_KEY', 'ENTROPY', 'SECRET' ]);

// Defence in depth: a typo must not switch body/concurrency limits off (R2-SRV-07).
const MAX_BODY_BYTES = 256 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 512 * 1024 * 1024;
const MAX_CONCURRENT_REQUESTS = 4096;
// Aggregate in-flight request-body budget: concurrency alone does not bound memory (audit S4).
const MAX_IN_FLIGHT_BYTES = 8 * 1024 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const warnedInsecure = new Set();

// Loopback is the only place plain http is acceptable; Host/Origin checks use the same set.
// A trailing-dot FQDN is the same name ('localhost.' resolves like 'localhost'), and clients may send it.
export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(hostname.endsWith('.') ? hostname.slice(0, -1) : hostname);
}
const KNOWN_KEYS = new Set(['port', 'mode', 'secretFiles', 'allowlist', 'enableEntropy', 'blockTypes', 'maxBodyBytes', 'maxResponseBytes', 'upstreamTimeoutMs', 'bodyTimeoutMs', 'maxConcurrentRequests', 'maxInFlightBytes', 'auditFile', 'upstreams', 'routes']);

// Named upstreams are client-facing: the name becomes /r/<name>/ in the URL, so keep it path-safe and short.
export const ROUTE_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_ROUTES = 32;

function requireString(v, msg) {
  if (typeof v !== 'string' || !v) throw new Error('config: ' + msg);
}

function requireBool(v, msg) {
  if (typeof v !== 'boolean') throw new Error('config: ' + msg);
}

function requirePositiveInt(v, msg) {
  if (!Number.isInteger(v) || v <= 0) throw new Error('config: ' + msg);
}

function requireUrl(v, msg) {
  requireString(v, msg);
  let u;
  try { u = new URL(v); } catch { throw new Error('config: ' + msg + ' must be a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('config: ' + msg + ' must be http/https URL');
  // fetch() refuses URL credentials, and a query token would be replayed on every request (and could reach audit)
  if (u.username || u.password) throw new Error('config: ' + msg + ' must not contain userinfo');
  if (u.search) throw new Error('config: ' + msg + ' must not contain a query string');
  // Plain http to a remote host leaks API keys and prompts; loopback stays valid for tests and local gateways.
  if (u.protocol === 'http:' && !isLoopbackHostname(u.hostname) && !warnedInsecure.has(u.origin)) {
    warnedInsecure.add(u.origin);
    process.emitWarning('config: ' + msg + ' uses plain http to non-loopback host ' + u.hostname + '; API keys and content cross the network unencrypted', 'GuardConfigWarning');
  }
}

export function normalizeConfig(cfg) {
  const c = { ...cfg };
  for (const k of Object.keys(cfg || {})) {
    // A '_' prefix marks a JSON comment (JSON has none); punctual keys are otherwise silent typos
    if (KNOWN_KEYS.has(k) || k.startsWith('_')) continue;
    process.emitWarning('config: unknown key "' + k + '" ignored');
  }
  c.port ??= 8787;
  c.mode ??= 'mask'; // fail-closed: a missing mode must not silently disable masking
  c.secretFiles ??= [];
  c.allowlist ??= [];
  c.enableEntropy ??= false;
  c.blockTypes ??= [];
  c.maxBodyBytes ??= 33554432;
  c.maxResponseBytes ??= 67108864;
  c.upstreamTimeoutMs ??= 300000;
  c.bodyTimeoutMs ??= 30000;
  c.maxConcurrentRequests ??= 128;
  c.maxInFlightBytes ??= 256 * 1024 * 1024;
  c.auditFile ??= path.join(projectRoot, 'audit.jsonl');
  if (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535) throw new Error('config: port must be an integer between 0 and 65535');
  if (!['audit', 'mask'].includes(c.mode)) throw new Error('config: mode must be audit or mask');
  requirePositiveInt(c.maxBodyBytes, 'maxBodyBytes must be a positive integer');
  requirePositiveInt(c.maxResponseBytes, 'maxResponseBytes must be a positive integer');
  requirePositiveInt(c.upstreamTimeoutMs, 'upstreamTimeoutMs must be a positive integer');
  requirePositiveInt(c.bodyTimeoutMs, 'bodyTimeoutMs must be a positive integer');
  requirePositiveInt(c.maxConcurrentRequests, 'maxConcurrentRequests must be a positive integer');
  requirePositiveInt(c.maxInFlightBytes, 'maxInFlightBytes must be a positive integer');
  if (c.maxBodyBytes > MAX_BODY_BYTES) throw new Error('config: maxBodyBytes must be <= ' + MAX_BODY_BYTES);
  if (c.maxResponseBytes > MAX_RESPONSE_BYTES) throw new Error('config: maxResponseBytes must be <= ' + MAX_RESPONSE_BYTES);
  if (c.maxConcurrentRequests > MAX_CONCURRENT_REQUESTS) throw new Error('config: maxConcurrentRequests must be <= ' + MAX_CONCURRENT_REQUESTS);
  if (c.maxInFlightBytes > MAX_IN_FLIGHT_BYTES) throw new Error('config: maxInFlightBytes must be <= ' + MAX_IN_FLIGHT_BYTES);
  requireBool(c.enableEntropy, 'enableEntropy must be a boolean');
  requireString(c.auditFile, 'auditFile must be a non-empty string');
  if (!Array.isArray(c.allowlist)) throw new Error('config: allowlist must be an array');
  for (const a of c.allowlist) {
    if (typeof a === 'string') {
      if (!a) throw new Error('config: allowlist entries must be non-empty strings');
    } else if (a && typeof a === 'object' && !Array.isArray(a)) {
      requireString(a.regex, 'allowlist regex must be a non-empty string');
      try { new RegExp(a.regex); } catch { throw new Error('config: allowlist regex does not compile'); }
    } else {
      throw new Error('config: allowlist entries must be non-empty strings or {regex}');
    }
  }
  for (const k of ['secretFiles', 'blockTypes']) {
    if (!Array.isArray(c[k]) || c[k].some(v => typeof v !== 'string')) throw new Error('config: ' + k + ' must be an array of strings');
  }
  for (const t of c.blockTypes) {
    if (!BLOCK_TYPES.has(t)) throw new Error('config: blockTypes entry "' + t + '" is not a known secret type');
  }
  if (!c.upstreams || typeof c.upstreams !== 'object') throw new Error('config: upstreams.anthropic.baseURL and upstreams.openai.baseURL are required');
  requireUrl(c.upstreams.anthropic?.baseURL, 'upstreams.anthropic.baseURL');
  requireUrl(c.upstreams.openai?.baseURL, 'upstreams.openai.baseURL');
  if (c.upstreams.tools !== undefined) {
    if (!c.upstreams.tools || typeof c.upstreams.tools !== 'object') throw new Error('config: upstreams.tools.baseURL must be a non-empty string');
    requireUrl(c.upstreams.tools.baseURL, 'upstreams.tools.baseURL');
  }
  if (c.routes !== undefined) {
    if (!c.routes || typeof c.routes !== 'object' || Array.isArray(c.routes)) throw new Error('config: routes must be an object');
    const names = Object.keys(c.routes);
    if (names.length > MAX_ROUTES) throw new Error('config: routes must contain at most ' + MAX_ROUTES + ' entries');
    const routes = {};
    for (const [name, route] of Object.entries(c.routes)) {
      if (!ROUTE_NAME_RE.test(name)) throw new Error('config: route name "' + name + '" must match ' + ROUTE_NAME_RE);
      if (!route || typeof route !== 'object' || Array.isArray(route)) throw new Error('config: routes.' + name + ' must be an object');
      if (route.protocol !== 'openai' && route.protocol !== 'anthropic') throw new Error('config: routes.' + name + '.protocol must be openai or anthropic');
      requireUrl(route.baseURL, 'routes.' + name + '.baseURL');
      if (route.piProvider !== undefined) requireString(route.piProvider, 'routes.' + name + '.piProvider must be a non-empty string');
      // Clients append /models or /chat/completions themselves; a trailing slash would produce a double slash upstream.
      routes[name] = { ...route, baseURL: route.baseURL.replace(/\/+$/, '') };
    }
    c.routes = routes;
  }
  return c;
}

export function loadConfig(file = path.join(projectRoot, 'config.json')) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  // relative paths in a config belong to the config, not to whatever cwd DSH was launched from
  const dir = path.dirname(path.resolve(file));
  if (Array.isArray(raw.secretFiles)) raw.secretFiles = raw.secretFiles.map(f => typeof f === 'string' && !path.isAbsolute(f) ? path.resolve(dir, f) : f);
  if (typeof raw.auditFile === 'string' && !path.isAbsolute(raw.auditFile)) raw.auditFile = path.resolve(dir, raw.auditFile);
  return normalizeConfig(raw);
}
