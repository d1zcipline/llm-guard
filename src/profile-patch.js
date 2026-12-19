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
    if (ch === "'" || ch === '"') { quote = ch; continue; }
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
    if (ch === "'" || ch === '"') { quote = ch; continue; }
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
  if (s.startsWith('{') && s.endsWith('}')) {
    const flow = {};
    for (const part of splitTopLevel(s.slice(1, -1))) {
      const kv = splitKey(part);
      if (!kv) continue;
      flow[kv.key] = kv.rest === '' ? null : parseInlineValue(kv.rest);
    }
    return flow;
  }
  if (s.startsWith('[') && s.endsWith(']')) return splitTopLevel(s.slice(1, -1)).map(parseInlineValue);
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
    if (!kv) { i++; continue; }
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
  return parseMap(tokens, i, indent, {});
}

function parseYaml(text) {
  const tokens = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = stripComment(lines[index]).replace(/\s+$/, '');
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.slice(indent);
    if (trimmed === '---' || trimmed === '...') continue;
    tokens.push({ indent, text: trimmed });
    // Block scalar contents (including blank lines) are text, not keys of the surrounding mapping. Skipping them
    // here keeps later sibling rows visible instead of leaving the parser stuck at the scalar's first line.
    if (/(?:^|:\s+|-\s+)[|>](?:[+-]?\d*|\d+[+-])$/.test(trimmed)) {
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
  return parseBlock(tokens, 0, tokens[0].indent)[0];
}

function makeRoute(label, baseURL, api, port) {
  const value = typeof baseURL === 'string' ? baseURL : null;
  return { route: label, baseURL: value, ...routeGuardInfo(value, port, api) };
}

function addProviderDict(prefix, providers, port, out) {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return;
  for (const [name, provider] of Object.entries(providers)) {
    out.push(makeRoute(prefix + ':llm-pi-ai:' + name, provider?.baseURL, provider?.api, port));
  }
}

function addRow(row, prefix, port, out) {
  if (!row || typeof row !== 'object') return;
  const { id, config } = row;
  if (typeof id !== 'string' || !config || typeof config !== 'object' || Array.isArray(config)) return;
  if (isAccountRoute(id)) return;
  if (id === 'llm-deepseek') { out.push(makeRoute(prefix + ':' + id, config.baseURL, 'anthropic-messages', port)); return; }
  if (id === 'llm-pi-ai') { addProviderDict(prefix, config.providers, port, out); return; }
  if (isPiAiProviderRow(row)) out.push(makeRoute(prefix + ':' + id, config.baseURL, config.api, port));
}

function collectEntries(node, prefix, port, out) {
  if (Array.isArray(node)) { for (const item of node) collectEntries(item, prefix, port, out); return; }
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.insert)) collectEntries(node.insert, prefix, port, out);
  if (typeof node.id === 'string' && node.config && typeof node.config === 'object') addRow(node, prefix, port, out);
}

// Parse routes only from row configurations DSH actually routes through; legacy top-level `llm-deepseek:` keeps
// the historical `dsh:<profile>` label used by the CLI and its tests.
export function dshPatchRoutes(text, profileLabel, port) {
  const doc = parseYaml(text);
  const out = [];
  if (Array.isArray(doc)) {
    collectEntries(doc, profileLabel, port, out);
  } else if (doc && typeof doc === 'object') {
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
  }
  const unique = new Map();
  for (const route of out) unique.set(route.route, route);
  return [...unique.values()];
}
