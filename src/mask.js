import { findSpans, maskText, restoreText, isCodeLikeAssign, isAllowlisted, MAX_SPAN_CHUNK } from './detect.js';
import { MIN_GLOBAL_SECRET_LEN, PLACEHOLDER_RE, MAX_VAULT_VALUE_LEN } from './vault.js';
import { GENERIC_ASSIGN_KEY_RE } from './rules.js';

// A JSON key is a protocol identifier the provider must echo back (schema property names, tool_use.input
// parameter names), so only secret-shaped detections may rename it: EMAIL/PHONE/CARD/ENTROPY are
// guesses over free text and would silently rename fields (contract #5).
const WEAK_KEY_TYPES = new Set(['EMAIL', 'PHONE', 'CARD', 'ENTROPY']);

// JSON.parse keeps __proto__ as an own key; a plain assignment would mutate the prototype and drop the field (R2-CORE-11).
function defineOwn(o, key, value) {
  // only __proto__ needs a descriptor: plain assignment would set the prototype instead of an own key
  if (key === '__proto__') Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
  else o[key] = value;
}

export function mapLeaves(node, fn, keys = false, assignKey = null) {
  if (typeof node === 'string') return fn(node);
  if (Array.isArray(node)) return node.map(n => mapLeaves(n, fn, keys, assignKey));
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) {
      let mapped;
      if (assignKey && typeof v === 'string') {
        const assigned = assignKey(k, v);
        mapped = assigned === null ? mapLeaves(v, fn, keys, assignKey) : assigned;
      } else mapped = mapLeaves(v, fn, keys, assignKey);
      defineOwn(o, keys ? fn(k) : k, mapped);
    }
    return o;
  }
  return node;
}

// Binary payloads are opaque only in their real protocol context (contract #4, R3-REV-02): a leaf merely
// named data/signature is ordinary tool data and must be masked (tool_use.input.* on any depth).
const BINARY_SOURCE_TYPES = new Set(['base64', 'image']);
const BINARY_PART_TYPES = new Set(['input_audio', 'redacted_thinking']);
const SIGNATURE_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking']);
// A pasted .env or key file travels as a text attachment; forwarding it verbatim defeated every rule (audit G2).
const TEXTUAL_MEDIA_RE = /^(?:text\/[^;]*|application\/(?:json|x-ndjson|xml|yaml|x-yaml|javascript|typescript|x-sh|x-python|sql))$/i;
// 8 MiB of base64 (~6 MiB decoded) is far above a pasted file. A bigger textual payload would otherwise be
// forwarded unscanned, so it fails closed (ATTACHMENT_LIMIT -> request rejected) instead of staying opaque.
const MAX_TEXT_ATTACHMENT_B64 = 8 * 1024 * 1024;

// Decode only when the declared type is text and the bytes really are UTF-8: a binary body declared text/plain
// must keep its bytes instead of being re-encoded. Returns null when the payload cannot be handled safely.
function decodeTextAttachment(value, mediaType) {
  if (typeof value !== 'string' || !value || typeof mediaType !== 'string') return null;
  // MIME parameters (`text/plain; charset=utf-8`) are not part of the type itself (F-10a).
  if (!TEXTUAL_MEDIA_RE.test(mediaType.split(';', 1)[0].trim().toLowerCase())) return null;
  if (value.length > MAX_TEXT_ATTACHMENT_B64) {
    const e = new Error('text attachment exceeds base64 limit');
    e.code = 'ATTACHMENT_LIMIT';
    throw e;
  }
  let buf;
  try { buf = Buffer.from(value, 'base64'); } catch { return null; }
  if (!buf.length) return null;
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : null;
}

function maskTextAttachment(value, mediaType, mask) {
  const text = decodeTextAttachment(value, mediaType);
  if (text === null) return value;
  const masked = mask(text);
  return masked === text ? value : Buffer.from(masked, 'utf8').toString('base64');
}

function dataUrlParts(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma === -1) return null;
  const meta = url.slice(5, comma).split(';');
  if (!meta.some(p => p.toLowerCase() === 'base64')) return null;
  return { mediaType: meta[0] || '', prefix: url.slice(0, comma + 1), payload: url.slice(comma + 1) };
}

// A "data:text/plain;base64," part is an attachment with a text body, not an image: mask it before the walker
// treats the data URL as an opaque binary leaf.
function maskTextualDataUrlPart(part, mask) {
  if (!part || typeof part !== 'object') return part;
  const url = part.image_url?.url;
  const p = dataUrlParts(url);
  if (!p) return part;
  const masked = maskTextAttachment(p.payload, p.mediaType, mask);
  return masked === p.payload ? part : { ...part, image_url: { ...part.image_url, url: p.prefix + masked } };
}

function opaqueLeaf(path, value, parent) {
  const last = path[path.length - 1];
  const prev = path[path.length - 2];
  const parentType = parent && parent.type;
  if (last === 'data') {
    if (BINARY_PART_TYPES.has(parentType)) return true; // flat {type:'input_audio'|'redacted_thinking', data}
    if (prev === 'input_audio') return true; // {type:'input_audio', input_audio:{data}}
    return prev === 'source' && BINARY_SOURCE_TYPES.has(parentType); // plain-text source data is masked
  }
  if (last === 'file_data') return prev === 'file' || parentType === 'file';
  if (last === 'signature') return SIGNATURE_BLOCK_TYPES.has(parentType);
  return typeof value === 'string' && value.startsWith('data:') && last === 'url' && (prev === 'image_url' || prev === 'source');
}

// Protocol enum values are provider-validated identifiers, not data: a vault poisoned by ordinary traffic
// (password=assistant) must never rewrite them into placeholders and break later requests (R3-REV-01).
const PROTOCOL_VALUE_KEYS = new Set(['role', 'type', 'object', 'finish_reason', 'status', 'modality', 'modalities', 'reasoning_effort', 'truncation', 'tool_choice', 'encoding_format', 'detail']);
// enum-valued fields where an existing C-8 regression test pins canary masking: only real enum tokens are skipped,
// an invalid/canary value is still masked (it could never make a valid request anyway).
const PROTOCOL_ENUMS = new Map([
  ['service_tier', new Set(['auto', 'default', 'flex', 'priority', 'scale'])],
  ['voice', new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'])],
]);
// Protocol slots must stay protocol slots, but an invalid value can still carry a token-shaped secret.
// Only high-confidence credential shapes are forced through masking; ordinary/new enum values stay untouched.
const STRONG_PROTOCOL_TYPES = new Set(['AWS', 'OPENAI', 'ANTHROPIC', 'GITHUB', 'GITLAB', 'SLACK', 'STRIPE', 'GOOGLE', 'JWT', 'PRIVATE_KEY']);
const STRONG_PROTOCOL_PREFILTER = /(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA|sk-ant-|sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|(?:sk|rk|pk)_(?:live|test)_|AIza|eyJ|-----BEGIN )/;
function hasStrongProtocolSecret(value, vault, cfg) {
  if (typeof value !== 'string' || value.length < 8 || !STRONG_PROTOCOL_PREFILTER.test(value)) return false;
  try { return findSpans(value, vault, cfg).some(s => STRONG_PROTOCOL_TYPES.has(s.type)); }
  catch { return true; } // detector limit: fail closed rather than let the value through
}
function protocolValueFn(vault, cfg) {
  return (k, v) => {
    const enums = PROTOCOL_ENUMS.get(k);
    if (enums) return typeof v === 'string' && enums.has(v);
    if (!PROTOCOL_VALUE_KEYS.has(k)) return false;
    if (typeof v === 'string') return !hasStrongProtocolSecret(v, vault, cfg);
    if (Array.isArray(v) && v.every(x => typeof x === 'string')) return !v.some(x => hasStrongProtocolSecret(x, vault, cfg));
    return false;
  };
}

// Fixed tool/schema keywords name protocol slots; maskKey must not rename them or the provider rejects the schema.
const STRUCTURAL_KEYS = new Set([
  'type', 'properties', 'required', 'items', 'enum', 'const', 'format', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not',
  '$ref', '$defs', 'definitions', 'description', 'title', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems',
  'uniqueItems', 'multipleOf', 'minProperties', 'maxProperties', 'patternProperties', 'propertyNames', 'contains',
  'function', 'name', 'strict', 'parameters', 'input_schema', 'json_schema', 'schema', 'object', 'tools', 'functions',
  'response_format', 'output_format', 'tool_choice', 'mcp_servers', 'metadata', 'role', 'content', 'id', 'index',
]);

// Generic leaf walker for unknown/extension fields: mapLeaves stays value-only and key-configurable for stream code.
// `skip` keeps a node already handled explicitly out of the generic pass (double restore corrupts values that
// themselves contain a live placeholder literal).
function mapLeavesGuarded(node, fn, keyFn = null, path = [], parent = null, skip = null, assignKey = null) {
  if (typeof node === 'string') return opaqueLeaf(path, node, parent) ? node : fn(node);
  if (Array.isArray(node)) return node.map(n => mapLeavesGuarded(n, fn, keyFn, path, node, skip, assignKey));
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) {
      const key = keyFn ? keyFn(k) : k;
      if (skip && skip(k, v, node)) defineOwn(o, key, v);
      else if (assignKey && typeof v === 'string') {
        const assigned = assignKey(k, v);
        defineOwn(o, key, assigned === null ? mapLeavesGuarded(v, fn, keyFn, [...path, k], node, skip, assignKey) : assigned);
      } else defineOwn(o, key, mapLeavesGuarded(v, fn, keyFn, [...path, k], node, skip, assignKey));
    }
    return o;
  }
  return node;
}

// maskText would also rename keys on weak guesses, so key masking is limited to secret-shaped detections (contract #5).
function maskKey(key, vault, cfg, det) {
  if (STRUCTURAL_KEYS.has(key)) return key;
  const spans = findSpans(key, vault, cfg).filter(s => !WEAK_KEY_TYPES.has(s.type));
  let out = '', last = 0;
  for (const s of spans) {
    const ph = vault.register(s.value, s.type, s.value.length < MIN_GLOBAL_SECRET_LEN || isCodeLikeAssign(s.type, s.value));
    // fail-closed like applySpans in detect.js: a lost registration must not leak the key (R3-REV-12/INFO-17)
    if (!ph) throw new Error('secret placeholder registration failed');
    out += key.slice(last, s.start) + ph;
    last = s.end;
    det?.push({ type: s.type, id: ph });
  }
  return last === 0 ? key : out + key.slice(last);
}

function hasKnownPlaceholder(value, vault) {
  if (!value.includes('[[GUARD_')) return false;
  PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_RE.exec(value))) if (vault.byPlaceholder.has(m[0])) return true;
  return false;
}

// F-04: in structured payloads the credential keyword is a property key, so the string leaf alone
// never matches the assignment regex. Register the direct value with the same inline/allowlist rules.
function registerAssignChunk(value, vault, inline, det) {
  const ph = vault.register(value, 'GENERIC_ASSIGN', inline);
  if (!ph) throw new Error('secret placeholder registration failed');
  det?.push({ type: 'GENERIC_ASSIGN', id: ph });
  return ph;
}

function maskAssignValue(value, vault, cfg, det) {
  if (typeof value !== 'string' || value.length < MIN_GLOBAL_SECRET_LEN) return null;
  if (isAllowlisted(value, cfg) || hasKnownPlaceholder(value, vault)) return null;
  const inline = value.length < MIN_GLOBAL_SECRET_LEN || isCodeLikeAssign('GENERIC_ASSIGN', value);
  if (value.length <= MAX_VAULT_VALUE_LEN) return registerAssignChunk(value, vault, inline, det);
  // register() refuses a value over MAX_VAULT_VALUE_LEN; bounded chunks under the same inline mode
  // restore by concatenation (same approach as spanPlaceholders in detect.js).
  let out = '';
  for (let pos = 0; pos < value.length; pos += MAX_SPAN_CHUNK) {
    out += registerAssignChunk(value.slice(pos, pos + MAX_SPAN_CHUNK), vault, inline, det);
  }
  return out;
}

function maskAssignKey(key, value, vault, cfg, det) {
  return GENERIC_ASSIGN_KEY_RE.test(key) ? maskAssignValue(value, vault, cfg, det) : null;
}

// replacing string literal contents keeps numbers, key order and duplicate keys byte-identical; parse/stringify would round 19-digit ids and turn 1e400 into null
function transformJsonStrings(raw, fn, keyFn = null) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '"') { out += raw[i]; i++; continue; }
    let j = i + 1;
    while (j < raw.length && raw[j] !== '"') j += raw[j] === '\\' ? 2 : 1;
    if (j >= raw.length) { out += raw.slice(i); break; }
    const inner = raw.slice(i + 1, j);
    let value;
    try { value = JSON.parse('"' + inner + '"'); } catch { out += raw.slice(i, j + 1); i = j + 1; continue; }
    // A quote followed by ':' is an object key. Tool-argument keys are usually schema names, but a
    // secret-shaped key must not reach the provider unmasked either (audit S3).
    let after = j + 1;
    while (after < raw.length && /\s/.test(raw[after])) after++;
    const isKey = after < raw.length && raw[after] === ':';
    const next = isKey && keyFn ? keyFn(value) : fn(value);
    out += '"' + (next === value ? inner : JSON.stringify(next).slice(1, -1)) + '"';
    i = j + 1;
  }
  return out;
}
// Valid tool-call arguments are walked as JSON string literals, so a credential property key and its
// quoted value are never in one maskText call; this byte-preserving pre-pass masks those values (F-04).
const ARGS_ASSIGN_RE = /(?<![A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)"\s*:\s*"((?:\\.|[^"\\\r\n])*)"/g;
function maskArgsAssignments(raw, vault, cfg, det) {
  let out = '', last = 0, m;
  ARGS_ASSIGN_RE.lastIndex = 0;
  while ((m = ARGS_ASSIGN_RE.exec(raw))) {
    const inner = m[1];
    const innerEnd = m.index + m[0].length - 1;
    const innerStart = innerEnd - inner.length;
    let value;
    try { value = JSON.parse('"' + inner + '"'); } catch { continue; }
    const ph = maskAssignValue(value, vault, cfg, det);
    if (ph === null) continue;
    out += raw.slice(last, innerStart) + ph;
    last = innerEnd;
  }
  return last === 0 ? raw : out + raw.slice(last);
}
function maskArgs(raw, vault, cfg, det) {
  const keyMask = s => maskKey(s, vault, cfg, det);
  try {
    JSON.parse(raw);
    return transformJsonStrings(maskArgsAssignments(raw, vault, cfg, det), s => maskText(s, vault, cfg, det), keyMask);
  } catch { return maskText(raw, vault, cfg, det); }
}
function restoreArgs(raw, vault) {
  const restore = s => restoreText(s, vault);
  try { JSON.parse(raw); return transformJsonStrings(raw, restore, restore); }
  catch { return restoreText(raw, vault); }
}
const maskStr = (s, vault, cfg, det) => typeof s === 'string' ? maskText(s, vault, cfg, det) : s;

// Fields with a dedicated handler are skipped by the generic walk over message siblings.
const OPENAI_MSG_FIELDS = new Set(['content', 'reasoning_content', 'refusal', 'name', 'function_call', 'tool_calls', 'tool_call_id']);

export function maskOpenAIRequest(body, vault, cfg, det) {
  const b = structuredClone(body);
  const mask = s => maskText(s, vault, cfg, det);
  const protocolSkip = protocolValueFn(vault, cfg);
  const assignKey = (k, v) => maskAssignKey(k, v, vault, cfg, det);
  for (const msg of Array.isArray(b.messages) ? b.messages : []) {
    // client junk (null/5/'x') is server.js's 400 to reject; masking must stay total instead of throwing (R2-CORE-10)
    if (!msg || typeof msg !== 'object') continue;
    const c = msg.content;
    if (typeof c === 'string') msg.content = mask(c);
    else if (Array.isArray(c)) msg.content = c.map(part => mapLeavesGuarded(maskTextualDataUrlPart(part, mask), mask, null, [], null, protocolSkip, assignKey));
    else if (c && typeof c === 'object') msg.content = mapLeavesGuarded(maskTextualDataUrlPart(c, mask), mask, null, [], null, protocolSkip, assignKey);
    msg.reasoning_content = maskStr(msg.reasoning_content, vault, cfg, det);
    msg.refusal = maskStr(msg.refusal, vault, cfg, det);
    msg.name = maskStr(msg.name, vault, cfg, det);
    if (msg.function_call?.arguments) msg.function_call.arguments = maskArgs(msg.function_call.arguments, vault, cfg, det);
    if (typeof msg.function_call?.name === 'string') msg.function_call.name = maskText(msg.function_call.name, vault, cfg, det);
    for (const tc of msg.tool_calls || []) {
      if (typeof tc.id === 'string') tc.id = maskText(tc.id, vault, cfg, det);
      if (tc.function?.arguments) tc.function.arguments = maskArgs(tc.function.arguments, vault, cfg, det);
      if (typeof tc.function?.name === 'string') tc.function.name = maskText(tc.function.name, vault, cfg, det);
    }
    if (typeof msg.tool_call_id === 'string') msg.tool_call_id = maskText(msg.tool_call_id, vault, cfg, det);
    // unknown message-level fields (annotations, extensions) are masked generically; binary payloads are skipped by the walker
    for (const [k, v] of Object.entries(msg)) if (!OPENAI_MSG_FIELDS.has(k)) defineOwn(msg, k, protocolSkip(k, v) ? v : mapLeavesGuarded(v, mask, null, [], null, protocolSkip, assignKey));
  }
  for (const [k, v] of Object.entries(b)) {
    if (k === 'messages') continue;
    if (k === 'metadata') { defineOwn(b, k, mapLeaves(v, mask, true, assignKey)); continue; }
    // schema subtrees may carry secrets as property names; everywhere else keys stay untouched (R2-CORE-09)
    const keyFn = k === 'tools' || k === 'functions' || k === 'response_format' ? k2 => maskKey(k2, vault, cfg, det) : null;
    defineOwn(b, k, protocolSkip(k, v) ? v : mapLeavesGuarded(v, mask, keyFn, [], null, protocolSkip, assignKey));
  }
  return b;
}

export function maskAnthropicRequest(body, vault, cfg, det) {
  const b = structuredClone(body);
  const mask = s => maskText(s, vault, cfg, det);
  const protocolSkip = protocolValueFn(vault, cfg);
  const assignKey = (k, v) => maskAssignKey(k, v, vault, cfg, det);
  const maskBlock = block => {
    if (!block || typeof block !== 'object') return block;
    // document/image blocks carry their body in source.data; a text media type is content, not a binary blob
    if (block.source && typeof block.source === 'object' && typeof block.source.data === 'string') {
      const data = maskTextAttachment(block.source.data, block.source.media_type, mask);
      if (data !== block.source.data) block = { ...block, source: { ...block.source, data } };
    }
    if (block.type === 'tool_use' && block.input && typeof block.input === 'object') {
      // tool_use.input keys are parameter names echoed in the response, so they get high-confidence key masking too (R2-CORE-09)
      const { input, ...rest } = block;
      return { ...mapLeavesGuarded(rest, mask, null, [], null, protocolSkip, assignKey), input: mapLeavesGuarded(input, mask, k => maskKey(k, vault, cfg, det), [], null, null, assignKey) };
    }
    return mapLeavesGuarded(block, mask, null, [], null, protocolSkip, assignKey);
  };
  const maskContent = c => {
    if (typeof c === 'string') return mask(c);
    if (Array.isArray(c)) return c.map(maskBlock);
    return mapLeavesGuarded(c, mask, null, [], null, protocolSkip, assignKey);
  };
  if (b.system !== undefined) b.system = maskContent(b.system);
  for (const msg of Array.isArray(b.messages) ? b.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    msg.content = maskContent(msg.content);
    for (const [k, v] of Object.entries(msg)) if (k !== 'content') defineOwn(msg, k, protocolSkip(k, v) ? v : mapLeavesGuarded(v, mask, null, [], null, protocolSkip, assignKey));
  }
  for (const [k, v] of Object.entries(b)) {
    if (k === 'system' || k === 'messages') continue;
    if (k === 'metadata') { defineOwn(b, k, mapLeaves(v, mask, true, assignKey)); continue; }
    const keyFn = k === 'tools' || k === 'output_format' ? k2 => maskKey(k2, vault, cfg, det) : null;
    defineOwn(b, k, protocolSkip(k, v) ? v : mapLeavesGuarded(v, mask, keyFn, [], null, protocolSkip, assignKey));
  }
  return b;
}

// RT2-04: every string leaf (content, citations, annotations, extensions) is restored; unknown placeholders pass through.
const restoreLeaves = (b, vault, skip = null) => mapLeavesGuarded(b, s => restoreText(s, vault), null, [], null, skip);

export function restoreOpenAIResponse(body, vault) {
  const b = structuredClone(body);
  // argument JSON restores through its string literals, so restored values keep their JSON escaping
  const restoredArgs = new Set();
  for (const ch of b.choices || []) {
    const m = ch.message;
    if (!m || typeof m !== 'object') continue;
    if (m.function_call?.arguments) {
      m.function_call.arguments = restoreArgs(m.function_call.arguments, vault);
      restoredArgs.add(m.function_call.arguments);
    }
    for (const tc of m.tool_calls || []) {
      if (tc.function?.arguments) {
        tc.function.arguments = restoreArgs(tc.function.arguments, vault);
        restoredArgs.add(tc.function.arguments);
      }
    }
  }
  return restoreLeaves(b, vault, (k, v) => k === 'arguments' && restoredArgs.has(v));
}

export function restoreAnthropicResponse(body, vault) {
  const b = structuredClone(body);
  // tool_use.input keys were masked on the request side and the provider echoes them, so restore keys too (R2-CORE-09)
  const restoredInputs = new Set();
  if (Array.isArray(b.content)) b.content = b.content.map(bl => {
    if (!bl || typeof bl !== 'object' || bl.type !== 'tool_use' || !bl.input || typeof bl.input !== 'object') return bl;
    const input = mapLeavesGuarded(bl.input, s => restoreText(s, vault), s => restoreText(s, vault));
    restoredInputs.add(input);
    return { ...bl, input };
  });
  return restoreLeaves(b, vault, (k, v) => v !== null && typeof v === 'object' && restoredInputs.has(v));
}
