import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(here, '..');

function requireString(v, msg) {
  if (typeof v !== 'string' || !v) throw new Error('config: ' + msg);
}

export function normalizeConfig(cfg) {
  const c = { ...cfg };
  c.port ??= 8787;
  c.mode ??= 'mask'; // fail-closed: a missing mode must not silently disable masking
  c.secretFiles ??= [];
  c.allowlist ??= [];
  c.enableEntropy ??= false;
  c.blockTypes ??= [];
  c.maxBodyBytes ??= 33554432;
  c.upstreamTimeoutMs ??= 300000;
  c.auditFile ??= path.join(projectRoot, 'audit.jsonl');
  if (!Number.isInteger(c.port) || c.port < 0) throw new Error('config: port must be an integer >= 0');
  if (!['audit', 'mask'].includes(c.mode)) throw new Error('config: mode must be audit or mask');
  if (!Number.isInteger(c.maxBodyBytes) || c.maxBodyBytes <= 0) throw new Error('config: maxBodyBytes must be a positive integer');
  if (!Number.isInteger(c.upstreamTimeoutMs) || c.upstreamTimeoutMs <= 0) throw new Error('config: upstreamTimeoutMs must be a positive integer');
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
  if (!c.upstreams || typeof c.upstreams !== 'object') throw new Error('config: upstreams.anthropic.baseURL and upstreams.openai.baseURL are required');
  requireString(c.upstreams.anthropic?.baseURL, 'upstreams.anthropic.baseURL is required');
  requireString(c.upstreams.openai?.baseURL, 'upstreams.openai.baseURL is required');
  if (c.upstreams.tools !== undefined) {
    if (!c.upstreams.tools || typeof c.upstreams.tools !== 'object') throw new Error('config: upstreams.tools.baseURL must be a non-empty string');
    requireString(c.upstreams.tools.baseURL, 'upstreams.tools.baseURL must be a non-empty string');
  }
  return c;
}

export function loadConfig(file = path.join(projectRoot, 'config.json')) {
  return normalizeConfig(JSON.parse(readFileSync(file, 'utf8')));
}