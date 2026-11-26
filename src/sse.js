import { PLACEHOLDER_RE, MAX_PLACEHOLDER_LEN } from './vault.js';
import { restoreText } from './detect.js';

// Suffixes that may still grow into a [[GUARD_...]] placeholder (partial header, type, hex or closing brackets).
const PLACEHOLDER_PREFIX_RE = /^\[\[GUARD_[A-Z_]*_?[0-9a-f]{0,16}\]{0,2}$/;
const mayBePlaceholder = cand =>
  cand.length <= MAX_PLACEHOLDER_LEN &&
  ('[[GUARD_'.startsWith(cand) || PLACEHOLDER_PREFIX_RE.test(cand));

export class SseRewriter {
  constructor(vault, protocol) {
    this.vault = vault;
    this.protocol = protocol;
    this.lineBuf = '';
    this.prefixLines = [];
    this.dataLines = [];
    this.channels = new Map();
  }

  feed(chunk) {
    this.lineBuf += chunk;
    const out = [];
    let nl;
    while ((nl = this.lineBuf.indexOf('\n')) !== -1) {
      const line = this.lineBuf.slice(0, nl).replace(/\r$/, '');
      this.lineBuf = this.lineBuf.slice(nl + 1);
      this.consumeLine(line, out);
    }
    return out;
  }

  consumeLine(line, out) {
    if (line === '') this.flushEvent(out);
    else if (line.startsWith('data:')) this.dataLines.push(line.slice(5).replace(/^ /, ''));
    else this.prefixLines.push(line);
  }

  end() {
    const out = [];
    if (this.lineBuf) { const line = this.lineBuf.replace(/\r$/, ''); this.lineBuf = ''; this.consumeLine(line, out); }
    if (this.dataLines.length || this.prefixLines.length) this.flushEvent(out);
    this.flushChannels(out);
    return out;
  }

  frame(prefix, data) {
    return (prefix.length ? prefix.join('\n') + '\n' : '') + 'data: ' + data + '\n\n';
  }

  restoreErr(ev) {
    if (ev && ev.error && typeof ev.error.message === 'string') return { ...ev, error: { ...ev.error, message: restoreText(ev.error.message, this.vault) } };
    return ev;
  }

  flushEvent(out) {
    const prefix = this.prefixLines;
    const data = this.dataLines.join('\n');
    this.prefixLines = [];
    this.dataLines = [];
    if (!data && !prefix.length) return;
    if (data === '[DONE]') { this.flushChannels(out); out.push(this.frame(prefix, '[DONE]')); return; }
    let ev;
    try { ev = JSON.parse(data); } catch { out.push(this.frame(prefix, data)); return; }
    const frames = this.protocol === 'openai' ? this.openaiEvent(ev, prefix) : this.anthropicEvent(ev, prefix);
    out.push(...frames);
  }

  pushChannel(key, text, escape, build) {
    let ch = this.channels.get(key);
    if (!ch) { ch = { buf: '', escape, build }; this.channels.set(key, ch); }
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
      if (ch.buf) { out.push(ch.build(restoreText(ch.buf, this.vault, { jsonEscape: ch.escape }))); ch.buf = ''; }
      if (keyPrefix) this.channels.delete(key);
    }
    if (!keyPrefix) this.channels.clear();
  }

  openaiEvent(ev, prefix) {
    if (!Array.isArray(ev.choices) || !ev.choices.length) return [this.frame(prefix, JSON.stringify(this.restoreErr(ev)))];
    const mainChoices = [];
    const finishCis = [];
    // usage must survive in exactly one frame per event: the last one, not in every spread of ev
    let stripUsage = false;
    const ser = choices => JSON.stringify({ ...ev, choices, ...(stripUsage ? { usage: undefined } : {}) });
    for (const choice of ev.choices) {
      const ci = choice.index ?? 0;
      // gateways send the final chunk without delta; its finish_reason must still reach the client
      if (!choice.delta && choice.finish_reason == null) { mainChoices.push(choice); continue; }
      const d = choice.delta || {};
      const nd = {};
      let any = false;
      const emit = delta => this.frame(prefix, ser([{ index: ci, delta, finish_reason: null }]));
      for (const field of ['content', 'reasoning_content', 'refusal']) {
        if (typeof d[field] === 'string') {
          const t = this.pushChannel(`c${ci}:${field}`, d[field], false, text => emit({ [field]: text }));
          if (t) { nd[field] = t; any = true; }
        }
      }
      if (Array.isArray(d.tool_calls)) {
        const tcs = [];
        for (const tc of d.tool_calls) {
          const ti = tc.index ?? 0;
          if (typeof tc.function?.arguments === 'string') {
            const t = this.pushChannel(`c${ci}:args${ti}`, tc.function.arguments, true, text => emit({ tool_calls: [{ index: ti, function: { arguments: text } }] }));
            if (t || tc.id || tc.function?.name) tcs.push({ ...tc, function: { ...tc.function, arguments: t } });
          } else tcs.push(tc);
        }
        if (tcs.length) { nd.tool_calls = tcs; any = true; }
      }
      for (const [k, v] of Object.entries(d)) {
        if (['content', 'reasoning_content', 'refusal', 'tool_calls'].includes(k)) continue;
        nd[k] = v; any = true;
      }
      if (any || choice.finish_reason != null) mainChoices.push({ ...choice, delta: nd });
      if (choice.finish_reason != null) finishCis.push(ci);
    }
    const frames = [];
    if (finishCis.length) stripUsage = true;
    if (mainChoices.length) frames.push(this.frame(prefix, ser(mainChoices.map(c => ({ ...c, finish_reason: null })))));
    for (const [n, ci] of finishCis.entries()) {
      this.flushChannels(frames, `c${ci}:`);
      if (n === finishCis.length - 1) stripUsage = false;
      const orig = ev.choices.find(c => (c.index ?? 0) === ci);
      const fin = ser([{ index: ci, delta: {}, finish_reason: orig.finish_reason }]);
      frames.push(this.frame(prefix, fin));
    }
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
      return [this.frame(prefix, JSON.stringify(ev))];
    }
    if (ev.type === 'content_block_stop') {
      const frames = [];
      this.flushChannels(frames, `b${ev.index ?? 0}:`);
      frames.push(this.frame(prefix, JSON.stringify(ev)));
      return frames;
    }
    if (ev.type === 'message_stop') {
      const frames = [];
      this.flushChannels(frames);
      frames.push(this.frame(prefix, JSON.stringify(ev)));
      return frames;
    }
    return [this.frame(prefix, JSON.stringify(this.restoreErr(ev)))];
  }
}