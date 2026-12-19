import { PLACEHOLDER_RE, PLACEHOLDER_PREFIX_RE, MAX_PLACEHOLDER_LEN } from './vault.js';
import { restoreText } from './detect.js';

// a stream without terminators must not grow unbounded; 16 MiB is above realistic single events, and over limit the buffered line/event is dropped and SSE_LIMIT is thrown so the server closes gracefully (S-7).
const MAX_EVENT_BYTES = 16 * 1024 * 1024;

// a stuck or non-conforming upstream can open one channel per choice/tool_call; the cap keeps per-stream memory bounded (SSE2-5).
const MAX_CHANNELS = 4096;

// Suffixes that may still grow into a [[GUARD_...]] placeholder (partial header, type, hex or closing brackets).
const mayBePlaceholder = cand =>
  cand.length <= MAX_PLACEHOLDER_LEN &&
  ('[[GUARD_'.startsWith(cand) || PLACEHOLDER_PREFIX_RE.test(cand));

// JSON.parse keeps __proto__ as an own key; a plain assignment would mutate the prototype and drop the field (R2-CORE-11).
function defineOwn(o, key, value) {
  if (key === '__proto__') Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
  else o[key] = value;
}
// A binary/opaque exception is valid only in its real binary context, mirroring mask.js: everything else
// (tool_use.input.* at any depth included) is text and must be restored generically (R3-REV-02/08, contract §4).
const OPAQUE_BLOCK_TYPES = new Set(['input_audio', 'redacted_thinking']);
const OPAQUE_SOURCE_TYPES = new Set(['base64', 'image']);
// signature is a provider blob inside a thinking block and in its streaming form (signature_delta).
const OPAQUE_SIGNATURE_TYPES = new Set(['thinking', 'redacted_thinking', 'signature_delta']);
function isOpaqueLeaf(container, parentKey, key, value) {
  const type = container && container.type;
  if (key === 'data') {
    if (OPAQUE_BLOCK_TYPES.has(type)) return true;
    // a source block is binary only for its base64/image forms; plain-text source data is restored
    if (parentKey === 'source') return OPAQUE_SOURCE_TYPES.has(type);
    // {type:'input_audio', input_audio:{data}} has no type on the inner object
    return parentKey === 'input_audio';
  }
  if (key === 'file_data') return parentKey === 'file' || type === 'file';
  if (key === 'signature') return OPAQUE_SIGNATURE_TYPES.has(type);
  // data:-URLs are opaque only where the protocol puts an image/data payload
  if (key === 'url' && typeof value === 'string' && value.startsWith('data:')) return parentKey === 'image_url' || parentKey === 'source';
  return false;
}
// unknown string leaves are still data and must be restored, except opaque ones (contract §5, RT2-03).
function mapStrings(node, fn, parentKey) {
  if (typeof node === 'string') return fn(node);
  if (Array.isArray(node)) return node.map(n => mapStrings(n, fn, parentKey));
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) defineOwn(o, k, isOpaqueLeaf(node, parentKey, k, v) ? v : mapStrings(v, fn, k));
    return o;
  }
  return node;
}
// A tail that is only the beginning of a placeholder is protocol debris, not content: flushing half a [[GUARD_ token must not reach the client (SSE2-3).
function partialPlaceholderStart(s) {
  const dd = s.lastIndexOf('[[');
  if (dd === -1) return -1;
  const cand = s.slice(dd);
  // a bare '['/'[[' is indistinguishable from real content; only the GUARD prefix alphabet is protocol debris (SSE2-3).
  if (cand.length < 3 || !cand.startsWith('[[G')) return -1;
  return mayBePlaceholder(cand) ? dd : -1;
}
function isJsonDocument(s) {
  try { JSON.parse(s); return true; } catch { return false; }
}

export class SseRewriter {
  constructor(vault, protocol) {
    this.vault = vault;
    this.protocol = protocol;
    this.lineBuf = '';
    this.prefixLines = [];
    this.dataLines = [];
    this.channels = new Map();
    this.toolKeys = new Map();
    this.eventBytes = 0;
    this.broken = false;
    this.done = false; // a terminal frame was seen; the server stops reading the upstream (SSE2-9)
  }

  feed(chunk) {
    if (this.broken || this.done) return [];
    // the server's TextDecoder strips a BOM; direct callers may not, and a leading BOM would become part of the first field name (SSE2-12).
    if (this.lineBuf === '' && chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    // One cursor over [pending + chunk] instead of re-slicing lineBuf per line: the old version scanned the
    // shrunk buffer from 0 for every line and cost 2x on a 190 KB chunk. Only lines are sliced now, and the
    // unparsed tail is written back once.
    const buf = this.lineBuf + chunk;
    const out = [];
    const n = buf.length;
    let start = 0;
    let pos = 0;
    while (pos < n) {
      const c = buf.charCodeAt(pos);
      if (c === 10) {
        this.consumeLine(buf.slice(start, pos), out);
        pos++;
        start = pos;
      } else if (c === 13) {
        if (pos === n - 1) break; // CRLF may be split across chunks
        const skip = buf.charCodeAt(pos + 1) === 10 ? 2 : 1;
        this.consumeLine(buf.slice(start, pos), out);
        pos += skip;
        start = pos;
      } else {
        pos++;
        continue;
      }
      // a terminal frame ends the logical response: the rest of this chunk is not relayed (R3-REV-05)
      if (this.done) { this.lineBuf = ''; return out; }
    }
    this.lineBuf = buf.slice(start);
    if (this.lineBuf.length > MAX_EVENT_BYTES) this.limitExceeded();
    return out;
  }

  consumeLine(line, out) {
    if (line === '') this.flushEvent(out);
    else if (line.startsWith('data:')) {
      const text = line.slice(5).replace(/^ /, '');
      this.eventBytes += text.length + 1;
      if (this.eventBytes > MAX_EVENT_BYTES) this.limitExceeded();
      this.dataLines.push(text);
    } else {
      this.eventBytes += line.length + 1;
      if (this.eventBytes > MAX_EVENT_BYTES) this.limitExceeded();
      this.prefixLines.push(line);
    }
  }

  end() {
    if (this.broken) return [];
    const out = [];
    if (this.lineBuf) { const line = this.lineBuf.replace(/\r$/, ''); this.lineBuf = ''; this.consumeLine(line, out); }
    if (this.dataLines.length || this.prefixLines.length) this.flushEvent(out);
    this.flushChannels(out);
    return out;
  }

  frame(prefix, data) {
    // split on every SSE line terminator: a CR inside a restored raw value must not start a field-less line or a blank-line event boundary (SSE2-6).
    const dataLines = data.split(/\r\n|\r|\n/).map(l => 'data: ' + l).join('\n');
    // event:/id:/comment prefix lines can carry placeholders too, so they are restored rather than relayed verbatim (SSE2-1).
    const head = prefix.map(l => this.restoreLine(l)).join('\n');
    return (prefix.length ? head + '\n' : '') + dataLines + '\n\n';
  }

  restoreLine(line) {
    // a data-less body line can be a whole JSON document (gateway JSON served as text/event-stream); escape only then (SSE2-1/SSE2-6).
    const restored = restoreText(line, this.vault, { jsonEscape: isJsonDocument(line) });
    if (!/[\r\n]/.test(restored)) return restored;
    // a restored secret can itself contain CR/LF (a PEM key, for example); inside a prefix line that would inject
    // new SSE lines and even an event boundary. Keep comments comments and flatten field values to one line.
    const parts = restored.split(/\r\n|\r|\n/);
    if (line.startsWith(':')) return parts.map((p, i) => (p.startsWith(':') ? p : ': ' + p)).join('\n');
    return parts.join(' ');
  }

  // a broken/truncated frame still must not leak placeholders; only payloads that are valid JSON documents get JSON-escaped secrets (B-9/S-2, SSE2-6)
  restoreRaw(data) {
    return restoreText(data, this.vault, { jsonEscape: isJsonDocument(data) });
  }

  // a data-less event is raw gateway text/NDJSON/comment traffic; restore it instead of relaying the placeholder alphabet (SSE2-1)
  restoreRawBlock(prefix) {
    const raw = prefix.join('\n');
    if (isJsonDocument(raw)) return this.restoreRaw(raw);
    return prefix.map(l => this.restoreLine(l)).join('\n');
  }

  limitExceeded(message = 'SSE line/event exceeds limit') {
    this.lineBuf = '';
    this.dataLines = [];
    this.prefixLines = [];
    this.channels.clear();
    this.toolKeys.clear();
    this.broken = true;
    const e = new Error(message);
    e.code = 'SSE_LIMIT';
    throw e;
  }

  flushEvent(out) {
    const prefix = this.prefixLines;
    const data = this.dataLines.join('\n');
    this.prefixLines = [];
    this.dataLines = [];
    this.eventBytes = 0;
    if (!data && !prefix.length) return;
    // a comment-only keep-alive must not turn into an empty data:-event (S-6)
    if (!data) { out.push(this.restoreRawBlock(prefix) + '\n\n'); return; }
    if (data.trim() === '[DONE]') { this.done = true; this.flushChannels(out); out.push(this.frame(prefix, '[DONE]')); return; }
    let ev;
    try { ev = JSON.parse(data); } catch { out.push(this.frame(prefix, this.restoreRaw(data))); return; }
    if (!ev || typeof ev !== 'object') { out.push(this.frame(prefix, this.restoreRaw(data))); return; }
    const frames = this.protocol === 'openai' ? this.openaiEvent(ev, prefix) : this.anthropicEvent(ev, prefix);
    out.push(...frames);
  }

  pushChannel(key, text, escape, build) {
    let ch = this.channels.get(key);
    if (!ch) {
      if (this.channels.size >= MAX_CHANNELS) this.limitExceeded('SSE stream channel limit exceeded');
      ch = { buf: '', escape, build };
      this.channels.set(key, ch);
    }
    ch.buf += text;
    let emitted = '';
    for (;;) {
      PLACEHOLDER_RE.lastIndex = 0;
      const m = PLACEHOLDER_RE.exec(ch.buf);
      if (!m) break;
      const v = this.vault.restore(m[0]);
      emitted += ch.buf.slice(0, m.index) + (v === undefined ? m[0] : (ch.escape ? JSON.stringify(v).slice(1, -1) : v));
      ch.buf = ch.buf.slice(m.index + m[0].length);
    }
    // Hold back only a tail that can still grow into a placeholder, so plain text streams immediately.
    let hold = 0;
    const dd = ch.buf.lastIndexOf('[[');
    if (dd !== -1 && mayBePlaceholder(ch.buf.slice(dd))) hold = ch.buf.length - dd;
    else if (ch.buf.endsWith('[')) hold = 1;
    emitted += ch.buf.slice(0, ch.buf.length - hold);
    ch.buf = ch.buf.slice(ch.buf.length - hold);
    return emitted;
  }

  flushChannels(out, keyPrefix) {
    for (const [key, ch] of [...this.channels]) {
      if (keyPrefix && !key.startsWith(keyPrefix)) continue;
      if (ch.buf) {
        // a truncated stream can leave half a placeholder in holdback; drop that tail instead of leaking it (SSE2-3)
        const cut = partialPlaceholderStart(ch.buf);
        const body = cut === -1 ? ch.buf : ch.buf.slice(0, cut);
        if (body) out.push(ch.build(restoreText(body, this.vault, { jsonEscape: ch.escape })));
        ch.buf = '';
      }
      if (keyPrefix) this.channels.delete(key);
    }
    if (!keyPrefix) this.channels.clear();
    if (!keyPrefix) this.toolKeys.clear();
    else {
      const m = /^c(\d+):$/.exec(keyPrefix);
      if (m) this.toolKeys.delete(Number(m[1]));
    }
  }

  toolState(ci) {
    let st = this.toolKeys.get(ci);
    if (!st) {
      if (this.toolKeys.size >= MAX_CHANNELS) this.limitExceeded('SSE stream channel limit exceeded');
      st = { byId: new Map(), byPos: new Map() };
      this.toolKeys.set(ci, st);
    }
    return st;
  }

  openaiEvent(ev, prefix) {
    // strings outside choices are data too: model, system_fingerprint, gateway metadata, error.message/param (SSE2-2/RT2-03)
    const base = mapStrings(ev, s => restoreText(s, this.vault));
    this.currentEv = base;
    if (!Array.isArray(ev.choices) || !ev.choices.length) return [this.frame(prefix, JSON.stringify(base))];
    const mainChoices = [];
    const finishCis = [];
    // usage must survive in exactly one frame per event: the last one, not in every spread of ev
    let stripUsage = false;
    const ser = choices => JSON.stringify({ ...base, choices, ...(stripUsage ? { usage: undefined } : {}) });
    for (const [pos, choice] of ev.choices.entries()) {
      if (!choice || typeof choice !== 'object') continue;
      // gateways may omit index; position keeps streams apart instead of colliding on 0 (SSE2-4)
      const ci = Number.isInteger(choice.index) ? choice.index : pos;
      // choice-level fields outside delta (logprobs, ...) were already restored into base; spreading the original
      // choice would drop that restoration (SSE2-2 residual). Channels are still fed from the original delta.
      const restoredChoice = base.choices[pos] && typeof base.choices[pos] === 'object' ? base.choices[pos] : choice;
      // gateways send the final chunk without delta; its finish_reason must still reach the client
      if (!choice.delta && choice.finish_reason == null) { mainChoices.push({ ...restoredChoice, index: ci }); continue; }
      const d = choice.delta || {};
      const nd = {};
      let any = false;
      // flush frames keep a valid OpenAI chunk (choices/index/delta) but drop usage so it is emitted once (S-1); metadata comes from the current event, not the one that opened the channel (SSE2-7)
      const flushEmit = delta => this.frame(prefix, JSON.stringify({ ...this.currentEv, choices: [{ index: ci, delta, finish_reason: null }], usage: undefined }));
      for (const field of ['content', 'reasoning_content', 'refusal']) {
        if (typeof d[field] === 'string') {
          const t = this.pushChannel(`c${ci}:${field}`, d[field], false, text => flushEmit({ [field]: text }));
          if (t) { nd[field] = t; any = true; }
        }
      }
      if (Array.isArray(d.tool_calls)) {
        const tcs = [];
        for (const [tpos, tc] of d.tool_calls.entries()) {
          if (!tc || typeof tc !== 'object') { tcs.push(tc); continue; }
          // index is the client's reassembly key; without it a gateway sends id only in the first delta, so
          // id/position mappings keep one call on one channel instead of splitting id and position (F-09b, SSE2-4)
          const st = this.toolState(ci);
          const idKey = typeof tc.id === 'string' ? tc.id : null;
          let ti;
          if (Number.isInteger(tc.index)) ti = tc.index;
          else if (idKey !== null && st.byId.has(idKey)) ti = st.byId.get(idKey);
          else if (idKey !== null) ti = idKey;
          else if (st.byPos.has(tpos)) ti = st.byPos.get(tpos);
          else ti = `p${tpos}`;
          if (idKey !== null && !st.byId.has(idKey) && st.byId.size >= MAX_CHANNELS) this.limitExceeded('SSE stream channel limit exceeded');
          if (!st.byPos.has(tpos) && st.byPos.size >= MAX_CHANNELS) this.limitExceeded('SSE stream channel limit exceeded');
          if (idKey !== null) st.byId.set(idKey, ti);
          st.byPos.set(tpos, ti);
          const tiOut = Number.isInteger(tc.index) ? tc.index : tpos;
          const id = typeof tc.id === 'string' ? restoreText(tc.id, this.vault) : tc.id;
          const name = typeof tc.function?.name === 'string' ? restoreText(tc.function.name, this.vault) : tc.function?.name;
          if (typeof tc.function?.arguments === 'string') {
            const t = this.pushChannel(`c${ci}:args${ti}`, tc.function.arguments, true, text => flushEmit({ tool_calls: [{ index: tiOut, function: { arguments: text } }] }));
            if (t || id !== undefined || name !== undefined) tcs.push({ ...tc, index: tiOut, id, function: { ...tc.function, name, arguments: t ?? '' } });
          } else if (id !== tc.id || name !== tc.function?.name) {
            const copy = { ...tc, index: tiOut, id };
            if (tc.function !== undefined) copy.function = { ...tc.function, name };
            tcs.push(copy);
          } else tcs.push({ ...tc, index: tiOut });
        }
        if (tcs.length) { nd.tool_calls = tcs; any = true; }
      }
      if (d.function_call && typeof d.function_call === 'object') {
        const fc = d.function_call;
        const name = typeof fc.name === 'string' ? restoreText(fc.name, this.vault) : fc.name;
        let args = fc.arguments;
        if (typeof args === 'string') args = this.pushChannel(`c${ci}:fcargs`, args, true, text => flushEmit({ function_call: { arguments: text } }));
        nd.function_call = { ...fc, name, arguments: args };
        any = true;
      }
      for (const [k, v] of Object.entries(d)) {
        if (k === 'tool_calls' || k === 'function_call') continue;
        if (['content', 'reasoning_content', 'refusal'].includes(k)) {
          if (v !== null && typeof v === 'object') { nd[k] = mapStrings(v, s => restoreText(s, this.vault), k); any = true; }
          continue;
        }
        if (typeof v === 'string') {
          // every unknown string delta field (`reasoning`, provider extras) needs the same holdback as content (F-09a)
          const t = this.pushChannel(`c${ci}:${k}`, v, false, text => flushEmit({ [k]: text }));
          if (t) { nd[k] = t; any = true; }
          continue;
        }
        // unknown/extra delta fields are text too: restore generically, leaving binary leaves alone (RT2-03, contract §4/§5)
        nd[k] = mapStrings(v, s => restoreText(s, this.vault), k);
        any = true;
      }
      if (any || choice.finish_reason != null) mainChoices.push({ ...restoredChoice, index: ci, delta: nd });
      if (choice.finish_reason != null) finishCis.push({ ci, reason: choice.finish_reason });
    }
    const frames = [];
    if (finishCis.length) stripUsage = true;
    if (mainChoices.length) frames.push(this.frame(prefix, ser(mainChoices.map(c => ({ ...c, finish_reason: null })))));
    for (const [n, f] of finishCis.entries()) {
      this.flushChannels(frames, `c${f.ci}:`);
      if (n === finishCis.length - 1) stripUsage = false;
      frames.push(this.frame(prefix, ser([{ index: f.ci, delta: {}, finish_reason: f.reason }])));
    }
    // a held-back-only event still must report its usage exactly once, and without stale id/model (S-1)
    if (!finishCis.length && !mainChoices.length && ev.usage != null) frames.push(this.frame(prefix, ser([])));
    return frames;
  }

  anthropicEvent(ev, prefix) {
    if (ev.type === 'content_block_delta') {
      const d = ev.delta || {};
      const i = ev.index ?? 0;
      const field = d.type === 'text_delta' ? 'text' : d.type === 'thinking_delta' ? 'thinking' : d.type === 'input_json_delta' ? 'partial_json' : null;
      if (field && typeof d[field] === 'string') {
        const escape = field === 'partial_json';
        const t = this.pushChannel(`b${i}:${field}`, d[field], escape, text => this.frame(prefix, JSON.stringify({ ...ev, delta: { type: d.type, [field]: text } })));
        return t ? [this.frame(prefix, JSON.stringify({ ...ev, delta: { type: d.type, [field]: t } }))] : [];
      }
      if (!field) {
        const strKeys = Object.keys(d).filter(k => k !== 'type' && typeof d[k] === 'string' && !isOpaqueLeaf(d, 'delta', k, d[k]));
        if (strKeys.length) {
          const evHead = {};
          for (const [k, v] of Object.entries(ev)) if (k !== 'delta') evHead[k] = mapStrings(v, s => restoreText(s, this.vault));
          // Every unknown string field is its own holdback channel (F-09): spreading d into a frame would
          // replay another channel's half placeholder. Non-string/opaque leaves can safely ride along.
          const extra = {};
          for (const [k, v] of Object.entries(d)) {
            if (k === 'type' || strKeys.includes(k)) continue;
            extra[k] = typeof v === 'string' ? v : mapStrings(v, s => restoreText(s, this.vault));
          }
          const build = k => text => this.frame(prefix, JSON.stringify({ ...evHead, delta: { type: d.type, ...extra, [k]: text } }));
          const emitted = {};
          for (const k of strKeys) {
            const t = this.pushChannel(`b${i}:${k}`, d[k], false, build(k));
            if (t) emitted[k] = t;
          }
          if (Object.keys(emitted).length) return [this.frame(prefix, JSON.stringify({ ...evHead, delta: { type: d.type, ...extra, ...emitted } }))];
          return [];
        }
      }
      return [this.frame(prefix, JSON.stringify(mapStrings(ev, s => restoreText(s, this.vault))))];
    }
    if (ev.type === 'content_block_stop') {
      const frames = [];
      this.flushChannels(frames, `b${ev.index ?? 0}:`);
      frames.push(this.frame(prefix, JSON.stringify(ev)));
      return frames;
    }
    if (ev.type === 'message_stop') {
      this.done = true;
      const frames = [];
      this.flushChannels(frames);
      frames.push(this.frame(prefix, JSON.stringify(ev)));
      return frames;
    }
    return [this.frame(prefix, JSON.stringify(mapStrings(ev, s => restoreText(s, this.vault))))];
  }
}
