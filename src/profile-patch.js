// Minimal block-YAML reader for DSH cordis.patch.yml. DSH stores provider baseURLs in a few stable shapes;
// a real YAML dependency is not worth it just to read scalar baseURL values, but comments and quotes must be
// honoured so a URL in a comment can never look like a guarded route.
import { isAccountRoute, isPiAiProviderRow, routeGuardInfo } from './overrides.js';

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") { if (line[i + 1] === "'") i++; else quote = null; }
    } else if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function parseScalar(raw) {
  const s = String(raw).trim();
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try { return JSON.parse(s); } catch { return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'); }
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  return s;
}

// A quote starts a quoted scalar only at the beginning of a node; apostrophes and mid-scalar quotes are plain text.
function isQuoteOpen(text, index) {
  let j = index - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  return j < 0 || ',:{['.includes(text[j]);
}

function splitTopLevel(text) {
  const parts = [];
  let start = 0;
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") { if (text[i + 1] === "'") i++; else quote = null; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if ((ch === "'" || ch === '"') && isQuoteOpen(text, i)) { quote = ch; continue; }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function splitKey(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") { if (text[i + 1] === "'") i++; else quote = null; }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if ((ch === "'" || ch === '"') && isQuoteOpen(text, i)) { quote = ch; continue; }
    if (ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1]))) {
      return { key: parseScalar(text.slice(0, i)), rest: text.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseInlineValue(raw) {
  const s = raw.trim();
  if (s === '{}') return {};
  if (s === '[]') return [];
  if (s.startsWith('{')) {
    if (!s.endsWith('}')) unsupported();
    const flow = {};
    for (const part of splitTopLevel(s.slice(1, -1))) {
      const kv = splitKey(part);
      if (!kv) unsupported();
      flow[kv.key] = kv.rest === '' ? null : parseInlineValue(kv.rest);
    }
    return flow;
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) unsupported();
    return splitTopLevel(s.slice(1, -1)).map(parseInlineValue);
  }
  if (s === '') unsupported();
  return parseScalar(s);
}

function assignValue(tokens, i, indent, rest) {
  if (rest !== '') return [parseInlineValue(rest), i];
  if (i < tokens.length && tokens[i].indent > indent) return parseBlock(tokens, i, tokens[i].indent);
  if (i < tokens.length && tokens[i].indent === indent && (tokens[i].text === '-' || tokens[i].text.startsWith('- '))) return parseSeq(tokens, i, indent);
  return [null, i];
}

function parseMap(tokens, i, indent, obj = {}) {
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.indent !== indent || token.text === '-' || token.text.startsWith('- ')) break;
    const kv = splitKey(token.text);
    if (!kv) unsupported();
    i++;
    const [value, next] = assignValue(tokens, i, indent, kv.rest);
    obj[kv.key] = value;
    i = next;
  }
  return [obj, i];
}

function parseSeq(tokens, i, indent) {
  const arr = [];
  while (i < tokens.length) {
    const token = tokens[i];
    if (token.indent !== indent || !(token.text === '-' || token.text.startsWith('- '))) break;
    const rest = token.text.slice(1).trim();
    i++;
    if (rest === '') {
      if (i < tokens.length && tokens[i].indent > indent) {
        const [value, next] = parseBlock(tokens, i, tokens[i].indent);
        arr.push(value); i = next;
      } else arr.push(null);
      continue;
    }
    const kv = splitKey(rest);
    if (!kv) { arr.push(parseInlineValue(rest)); continue; }
    const keyIndent = indent + (token.text.length - rest.length);
    const item = {};
    const [value, next] = assignValue(tokens, i, keyIndent, kv.rest);
    item[kv.key] = value;
    i = next;
    const [obj, after] = parseMap(tokens, i, keyIndent, item);
    arr.push(obj); i = after;
  }
  return [arr, i];
}

function parseBlock(tokens, i, indent) {
  const token = tokens[i];
  if (!token) return [null, i];
  if (token.text === '-' || token.text.startsWith('- ')) return parseSeq(tokens, i, indent);
  if (token.text.startsWith('{') || token.text.startsWith('[')) return [parseInlineValue(token.text), i + 1];
  if (!splitKey(token.text)) return [parseInlineValue(token.text), i + 1];
  return parseMap(tokens, i, indent, {});
}

// Anchors/aliases, tags, merge keys and multi-line flow cannot be resolved by this minimal reader. Treating
// them as plain strings could turn a guarded route into a false direct or hide one, so the whole patch is unknown.
function unsupported() {
  throw new Error('unsupported yaml');
}

function unquotedText(text) {
  const out = text.split('');
  const n = text.length;
  let i = 0;
  const space = ch => ch !== undefined && /\s/.test(ch);
  const skipSpaces = () => { while (i < n && space(text[i])) i++; };
  const maskQuoted = () => {
    const quote = text[i];
    out[i] = ' ';
    i++;
    let closed = false;
    while (i < n) {
      const ch = text[i];
      out[i] = ' ';
      if (quote === "'") {
        if (ch === "'") {
          if (text[i + 1] === "'") { out[i + 1] = ' '; i += 2; continue; }
          i++; closed = true; break;
        }
        i++;
      } else if (ch === '\\') {
        if (i + 1 < n) { out[i + 1] = ' '; i += 2; } else i++;
      } else if (ch === '"') {
        i++; closed = true; break;
      } else i++;
    }
    if (!closed) unsupported();
  };
  const scanFlow = () => {
    const stack = [text[i] === '{' ? '}' : ']'];
    i++;
    let expectNode = true;
    const close = ch => {
      if (!stack.length || stack[stack.length - 1] !== ch) unsupported();
      stack.pop();
      i++;
      return stack.length === 0;
    };
    while (i < n) {
      const ch = text[i];
      if (space(ch)) { i++; continue; }
      if (expectNode) {
        if (ch === "'" || ch === '"') { maskQuoted(); expectNode = false; continue; }
        if (ch === '{') { stack.push('}'); i++; expectNode = true; continue; }
        if (ch === '[') { stack.push(']'); i++; expectNode = true; continue; }
        if (ch === '}' || ch === ']') { if (close(ch)) return; expectNode = false; continue; }
        // Plain flow scalar; anchors/tags are detected on the masked line. Quotes and brackets inside it are text.
        i++;
        while (i < n) {
          const c = text[i];
          if (c === ',' || c === '}' || c === ']') break;
          if (c === ':' && (i + 1 === n || space(text[i + 1]))) break;
          i++;
        }
        expectNode = false;
        continue;
      }
      if (ch === ',') { i++; expectNode = true; continue; }
      if (ch === ':') { i++; expectNode = true; continue; }
      if (ch === '}' || ch === ']') { if (close(ch)) return; expectNode = false; continue; }
      i++;
    }
    unsupported();
  };
  const scanBlockNode = isKeyCandidate => {
    if (i >= n) return;
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      maskQuoted();
      skipSpaces();
      if (isKeyCandidate && text[i] === ':') {
        i++;
        skipSpaces();
        scanBlockNode(false);
      } else if (i < n) unsupported();
      return;
    }
    if (ch === '{' || ch === '[') {
      scanFlow();
      skipSpaces();
      if (isKeyCandidate && text[i] === ':') {
        i++;
        skipSpaces();
        scanBlockNode(false);
      } else if (i < n) unsupported();
      return;
    }
    if (!isKeyCandidate) {
      i = n;
      return;
    }
    let j = i;
    while (j < n) {
      if (text[j] === ':' && (j + 1 === n || space(text[j + 1]))) break;
      j++;
    }
    if (j >= n) { i = n; return; }
    i = j + 1;
    skipSpaces();
    scanBlockNode(false);
  };
  while (text[i] === '-' && (i + 1 === n || space(text[i + 1]))) {
    i++;
    skipSpaces();
  }
  scanBlockNode(true);
  return out.join('');
}

const ROUTE_BLOCK_SCALAR_KEYS = new Set(['id', 'name', 'config', 'provider', 'providers', 'baseURL', 'api', 'insert', 'llm-deepseek', 'llm-pi-ai']);

function validateLine(trimmed) {
  if (/^(?:-\s*)+[{[\]]/.test(trimmed)) unsupported();
  const plain = unquotedText(trimmed);
  if (/(?:^|:\s+|- |[{,\[]\s*)[&*][^\s,\[\]{}]/.test(plain)) unsupported();
  if (/(?:^|:\s+|- |[{,\[]\s*)!(?:!|[A-Za-z0-9_:/.\-])?/.test(plain)) unsupported();
  if (/(?:^|[\s{,])<<\s*:/.test(plain)) unsupported();
}

function parseYaml(text) {
  const tokens = [];
  const lines = String(text ?? '').split(/\r?\n/);
  let seenStart = false;
  let seenContent = false;
  let ended = false;
  try {
    for (let index = 0; index < lines.length; index++) {
      const line = stripComment(lines[index]).replace(/\s+$/, '');
      if (!line.trim()) continue;
      if (line === '---') {
        if (seenStart || seenContent || ended) unsupported();
        seenStart = true;
        continue;
      }
      if (line === '...') {
        if (ended) unsupported();
        ended = true;
        continue;
      }
      if (ended) unsupported();
      seenContent = true;
      const indent = line.length - line.trimStart().length;
      if (line.slice(0, indent).includes('\t')) unsupported();
      const trimmed = line.slice(indent);
      validateLine(trimmed);
      const isBlockScalar = /(?:^|:\s+|-\s+)[|>](?:[+-]?\d*|\d+[+-])$/.test(trimmed);
      if (isBlockScalar) {
        const body = trimmed.startsWith('- ') ? trimmed.slice(2).trim() : trimmed;
        const kv = splitKey(body);
        if (kv && ROUTE_BLOCK_SCALAR_KEYS.has(String(kv.key))) unsupported();
      }
      tokens.push({ indent, text: trimmed });
      // Block scalar contents (including blank lines) are text, not keys of the surrounding mapping. Skipping them
      // here keeps later sibling rows visible instead of leaving the parser stuck at the scalar's first line.
      if (isBlockScalar) {
        while (index + 1 < lines.length) {
          const next = lines[index + 1];
          if (!next.trim()) { index++; continue; }
          const nextIndent = next.length - next.trimStart().length;
          if (nextIndent <= indent) break;
          index++;
        }
      }
    }
    if (!tokens.length) return null;
    const [value, consumed] = parseBlock(tokens, 0, tokens[0].indent);
    if (consumed !== tokens.length) unsupported();
    return value;
  } catch {
    return null;
  }
}

// Safe shared document parser for doctor/account checks: same fail-closed rules as dshPatchRoutes;
// null means the patch is empty/comments-only or uses unsupported YAML (unknown, never an empty patch).
export function parsePatchDocument(text) {
  return parseYaml(text);
}

function makeRoute(label, baseURL, api, port) {
  const value = typeof baseURL === 'string' ? baseURL : null;
  return { route: label, baseURL: value, ...routeGuardInfo(value, port, api) };
}

const DECL = Symbol('declaration');

function addProviderDict(prefix, providers, port, out) {
  if (providers === undefined || providers === null) return;
  if (typeof providers !== 'object' || Array.isArray(providers)) unsupported();
  for (const [name, provider] of Object.entries(providers)) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) unsupported();
    const route = makeRoute(prefix + ':llm-pi-ai:' + name, provider.baseURL, provider.api, port);
    route[DECL] = { kind: 'pi-ai', provider: name, declaredBy: 'dict' };
    out.push(route);
  }
}

function addRow(row, prefix, port, out) {
  if (!row || typeof row !== 'object') return;
  const { id, config } = row;
  if (typeof id !== 'string' || !config || typeof config !== 'object' || Array.isArray(config)) return;
  if (isAccountRoute(id)) return;
  if (id === 'llm-deepseek') { out.push(makeRoute(prefix + ':' + id, config.baseURL, 'anthropic-messages', port)); return; }
  if (id === 'llm-pi-ai') { addProviderDict(prefix, config.providers, port, out); return; }
  if (isPiAiProviderRow(row)) {
    const route = makeRoute(prefix + ':' + id, config.baseURL, config.api, port);
    route[DECL] = { kind: 'pi-ai', provider: typeof config.provider === 'string' && config.provider ? config.provider : null, declaredBy: 'row' };
    out.push(route);
  }
}

function collectEntries(node, prefix, port, out) {
  if (Array.isArray(node)) { for (const item of node) collectEntries(item, prefix, port, out); return; }
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.insert)) collectEntries(node.insert, prefix, port, out);
  if (typeof node.id === 'string' && node.config && typeof node.config === 'object') addRow(node, prefix, port, out);
}

// File-local duplicate annotation (same rule as live routeSummary): the last declaration of a pi-ai provider key
// wins. This cannot see other patch layers or bundles — the CLI only reads the profile patch it was given.
function annotateDuplicates(routes) {
  const groups = new Map();
  for (const route of routes) {
    const meta = route[DECL];
    if (!meta || meta.kind !== 'pi-ai' || !meta.provider) continue;
    const group = groups.get(meta.provider) ?? [];
    group.push(route);
    groups.set(meta.provider, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const effective = group[group.length - 1];
    for (const route of group) {
      const meta = route[DECL];
      route.effective = route === effective;
      route.shadowed = route !== effective;
      route.declaredBy = meta.declaredBy;
      route.provider = meta.provider;
      if (route.shadowed) route.shadowedBy = effective.route;
    }
  }
  for (const route of routes) delete route[DECL];
}

// Parse routes only from row configurations DSH actually routes through; legacy top-level `llm-deepseek:` keeps
// the historical `dsh:<profile>` label used by the CLI and its tests. null means the patch is not understood;
// [] is reserved for a valid patch that declares no routes (e.g. `[]`).
export function dshPatchRoutes(text, profileLabel, port) {
  const doc = parseYaml(text);
  if (doc === null) return null;
  const out = [];
  try {
    if (Array.isArray(doc)) {
      collectEntries(doc, profileLabel, port, out);
    } else if (typeof doc === 'object') {
      for (const [key, value] of Object.entries(doc)) {
        if (!value || typeof value !== 'object') continue;
        if (key === 'insert') { collectEntries(value, profileLabel, port, out); continue; }
        if (key === 'llm-deepseek' && Object.hasOwn(value, 'baseURL')) {
          out.push(makeRoute(profileLabel, value.baseURL, 'anthropic-messages', port));
        } else if (key === 'llm-pi-ai' && value.providers) {
          addProviderDict(profileLabel, value.providers, port, out);
        } else if (value.config && typeof value.config === 'object') {
          addRow({ id: key, name: value.name, config: value.config }, profileLabel, port, out);
        } else if (isPiAiProviderRow({ id: key, name: value.name, config: value })) {
          addRow({ id: key, name: value.name, config: value }, profileLabel, port, out);
        }
      }
    } else {
      return null;
    }
  } catch {
    return null;
  }
  const unique = new Map();
  for (const route of out) unique.set(route.route, route);
  const routes = [...unique.values()];
  annotateDuplicates(routes);
  return routes;
}
