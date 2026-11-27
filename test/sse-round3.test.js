import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { SseRewriter } from '../src/sse.js';
import { maskAnthropicRequest, restoreAnthropicResponse } from '../src/mask.js';

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const BS = String.fromCharCode(92);
const DQ = String.fromCharCode(34);
const BOM = String.fromCharCode(0xFEFF);
const AWS = 'AKIA' + 'ROUND3CANARY' + 'X0X0X0X0';
const QUOTED = 'quote' + DQ + 'secret' + BS;

function feedAll(v, protocol, chunks) {
  const rw = new SseRewriter(v, protocol);
  const out = [];
  for (const c of chunks) out.push(...rw.feed(c));
  out.push(...rw.end());
  return out.join('');
}
function sse(list) { return list.map(e => 'data: ' + JSON.stringify(e) + LF + LF).join(''); }
function blocks(raw) { return raw.split(LF + LF).filter(Boolean); }
function dataOf(block) {
  const out = [];
  for (const line of block.split(LF)) {
    if (!line.startsWith('data:')) continue;
    let t = line.slice(5);
    if (t.startsWith(' ')) t = t.slice(1);
    out.push(t);
  }
  return out.join(LF);
}
function events(raw) {
  return blocks(raw).map(dataOf).filter(d => d && d !== '[DONE]').map(d => JSON.parse(d));
}
function lastData(raw) { const b = blocks(raw); return dataOf(b[b.length - 1]); }

test('SSE2-1: data-less JSON body under text/event-stream is restored (round-1 E3)', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'openai', ['{"note":"echo ' + ph + '","usage":{"total_tokens":1}}']);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked: ' + raw);
  assert.equal(JSON.parse(raw.trim()).note, 'echo ' + AWS);
});

test('SSE2-1: comment-only and event:/id: prefix lines are restored', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const comment = feedAll(v, 'openai', [': keepalive ' + ph + LF + LF]);
  assert.ok(!comment.includes('[[GUARD_') && comment.includes(AWS), 'comment leaked: ' + comment);
  const stream = 'event: message' + LF + 'id: ' + ph + LF + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'c ' + ph }, finish_reason: null }] }) + LF + LF;
  const raw = feedAll(v, 'openai', [stream]);
  assert.ok(!raw.includes('[[GUARD_'), 'prefix/event leaked: ' + raw);
  assert.ok(raw.includes('id: ' + AWS), 'id: not restored: ' + raw);
  assert.equal(events(raw)[0].choices[0].delta.content, 'c ' + AWS);
});

test('SSE2-2: openai chunk fields outside choice.delta are restored', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'openai', [sse([{ id: 'x', model: 'm ' + ph, system_fingerprint: 'fp ' + ph, choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] }])]);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked: ' + raw);
  const ev = events(raw)[0];
  assert.equal(ev.model, 'm ' + AWS);
  assert.equal(ev.system_fingerprint, 'fp ' + AWS);
});

test('SSE2-2: non-choices event, error.param and unknown delta fields are restored (RT2-03)', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'openai', [sse([
    { choices: [], meta: 'x ' + ph },
    { error: { message: 'msg ' + ph, param: 'p ' + ph } },
    { choices: [{ index: 0, delta: { provider_meta: 'pm ' + ph, audio: { transcript: 't ' + ph } }, finish_reason: null }] },
  ])]);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked: ' + raw);
  const evs = events(raw);
  assert.equal(evs[0].meta, 'x ' + AWS);
  assert.equal(evs[1].error.param, 'p ' + AWS);
  assert.equal(evs[2].choices[0].delta.provider_meta, 'pm ' + AWS);
  assert.equal(evs[2].choices[0].delta.audio.transcript, 't ' + AWS);
});

test('SSE2-3: truncated stream does not flush a half placeholder', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'openai', [sse([{ choices: [{ index: 0, delta: { content: 'tail ' + ph.slice(0, 12) }, finish_reason: null }] }])]);
  assert.ok(!raw.includes('[[GUARD_'), 'partial placeholder leaked: ' + raw);
  // plain '['/'[[' at a stream end is real content, not placeholder debris
  const plain = feedAll(v, 'openai', [sse([{ choices: [{ index: 0, delta: { content: 'tail [[' }, finish_reason: null }] }])]);
  const text = events(plain).map(e => e.choices[0].delta.content || '').join('');
  assert.equal(text, 'tail [[');
});

test('SSE2-4: missing choices[].index keeps choice streams apart', () => {
  const v = new Vault();
  const list = [
    { choices: [{ delta: { content: 'A[' }, finish_reason: null }, { delta: { content: 'B[' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'a' }, finish_reason: null }, { delta: { content: 'b' }, finish_reason: null }] },
  ];
  const evs = events(feedAll(v, 'openai', [sse(list)]));
  const perIndex = [0, 1].map(i => evs.flatMap(e => e.choices.filter(c => c.index === i).map(c => c.delta.content || '')).join(''));
  assert.deepEqual(perIndex, ['A[a', 'B[b']);
});

test('SSE2-4: missing tool_calls[].index does not merge different calls', () => {
  const v = new Vault();
  const rw = new SseRewriter(v, 'openai');
  const out = [];
  out.push(...rw.feed(sse([{ choices: [{ index: 0, delta: { tool_calls: [{ id: 't0', type: 'function', function: { name: 'n0', arguments: '' } }, { id: 't1', type: 'function', function: { name: 'n1', arguments: '' } }] }, finish_reason: null }] }])));
  for (const ch of '{"a":1}') out.push(...rw.feed(sse([{ choices: [{ index: 0, delta: { tool_calls: [{ id: 't0', function: { arguments: ch } }] }, finish_reason: null }] }])));
  for (const ch of '{"b":2}') out.push(...rw.feed(sse([{ choices: [{ index: 0, delta: { tool_calls: [{ id: 't1', function: { arguments: ch } }] }, finish_reason: null }] }])));
  assert.equal([...rw.channels.keys()].filter(k => k.includes(':args')).length, 2);
  out.push(...rw.feed(sse([{ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }]) + 'data: [DONE]' + LF + LF));
  out.push(...rw.end());
  const argFrames = events(out.join('')).flatMap(e => (e.choices?.[0]?.delta?.tool_calls) || []).filter(t => typeof t.function?.arguments === 'string' && t.function.arguments.length);
  assert.ok(argFrames.length > 0);
  assert.ok(argFrames.every(t => Number.isInteger(t.index)), 'argument frames without numeric index');
});

test('SSE2-5: channel count is capped with SSE_LIMIT', () => {
  const rw = new SseRewriter(new Vault(), 'openai');
  let thrown;
  let fed = 0;
  for (; fed < 100000; fed++) {
    const ev = 'data: ' + JSON.stringify({ choices: [{ index: fed, delta: { content: '[' }, finish_reason: null }] }) + LF + LF;
    try { rw.feed(ev); } catch (e) { thrown = e; break; }
  }
  assert.ok(thrown && thrown.code === 'SSE_LIMIT', 'cap not enforced');
  assert.ok(fed <= 5000, 'cap too high: ' + fed);
  assert.equal(rw.channels.size, 0, 'channels not released');
});

test('SSE2-6: plain-text raw payload is not JSON-escaped, CR does not break framing', () => {
  const v = new Vault(); const ph = v.register(QUOTED, 'SECRET');
  const raw = feedAll(v, 'openai', ['data: [info] ' + ph + LF + LF]);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked: ' + raw);
  assert.ok(raw.includes(QUOTED), 'plain-text value escaped: ' + raw);
  const crV = new Vault(); const crPh = crV.register('line1' + CR + LF + 'line2', 'SECRET');
  const crRaw = feedAll(crV, 'openai', ['data: note ' + crPh + LF + LF]);
  assert.ok(!crRaw.includes(CR), 'bare CR in SSE output: ' + crRaw);
  assert.equal(blocks(crRaw).length, 1);
  assert.equal(dataOf(blocks(crRaw)[0]), 'note line1' + LF + 'line2');
});

test('SSE2-6: CR in a restored value cannot open a new SSE event', () => {
  const v = new Vault(); const ph = v.register('x' + CR + LF + CR + LF + 'event: error', 'SECRET');
  const raw = feedAll(v, 'openai', ['data: note ' + ph + LF + LF]);
  assert.equal(blocks(raw).length, 1, 'event boundary injected: ' + raw);
  assert.ok(!raw.split(LF).some(l => l.startsWith('event:')), 'event field injected: ' + raw);
});

test('SSE2-7: flush frame carries the current event metadata', () => {
  const v = new Vault();
  const raw = feedAll(v, 'openai', [sse([{ id: 'A', model: 'mA', choices: [{ index: 0, delta: { content: 'x[' }, finish_reason: null }] }, { id: 'B', model: 'mB', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) + 'data: [DONE]' + LF + LF]);
  const flush = events(raw).find(e => e.choices?.[0]?.delta?.content === '[');
  assert.ok(flush);
  assert.equal(flush.id, 'B');
  assert.equal(flush.model, 'mB');
});

test('SSE2-8: whitespace variants of [DONE] are normalised; done flag is set', () => {
  const rw = new SseRewriter(new Vault(), 'openai');
  const raw = rw.feed('data: [DONE] ' + LF + LF).join('') + rw.end().join('');
  assert.equal(lastData(raw), '[DONE]');
  assert.equal(rw.done, true);
});

test('SSE2-12: leading BOM does not swallow the first event', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'openai', [BOM + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: ph }, finish_reason: null }] }) + LF + LF]);
  assert.ok(!raw.includes('[[GUARD_') && raw.includes(AWS), 'first event lost: ' + raw);
});

test('contract 4: binary leaves are not restored as text', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'anthropic', [sse([
    { type: 'content_block_start', index: 0, content_block: { type: 'input_audio', data: ph } },
    { type: 'content_block_start', index: 1, content_block: { type: 'image', source: { type: 'base64', data: ph } } },
    { type: 'content_block_start', index: 2, content_block: { type: 'document', file: { file_data: ph } } },
    { type: 'content_block_start', index: 3, content_block: { type: 'redacted_thinking', data: ph } },
  ])]);
  assert.equal(raw.split(ph).length - 1, 4, 'binary leaf was text-restored: ' + raw);
});

test('invariant: tool-call arguments stay JSON-escaped and parse exactly', () => {
  const v = new Vault();
  const tricky = 'a' + DQ + 'b' + BS + 'c' + LF + 'd' + CR + 'e';
  const ph = v.register(tricky, 'SECRET');
  const list = [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'bash', arguments: '' } }] }, finish_reason: null }] }];
  for (const ch of JSON.stringify({ command: ph })) list.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ch } }] }, finish_reason: null }] });
  list.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  const raw = feedAll(v, 'openai', [sse(list) + 'data: [DONE]' + LF + LF]);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked');
  const acc = events(raw).flatMap(e => (e.choices?.[0]?.delta?.tool_calls) || []).map(t => t.function?.arguments || '').join('');
  assert.equal(JSON.parse(acc).command, tricky);
});

test('invariant: held-back tail is flushed before the finish frame', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const list = [{ choices: [{ index: 0, delta: { content: 'x' + ph.slice(0, 10) }, finish_reason: null }] }, { choices: [{ index: 0, delta: { content: ph.slice(10) + 'y' }, finish_reason: 'stop' }] }];
  const frames = feedAll(v, 'openai', [sse(list)]).split(LF + LF).filter(Boolean);
  const tailIdx = frames.findIndex(f => f.includes(AWS + 'y'));
  const finIdx = frames.findIndex(f => f.includes('"finish_reason":"stop"'));
  assert.ok(tailIdx !== -1 && finIdx !== -1 && tailIdx < finIdx, 'tail not flushed before finish');
});

test('invariant: usage is emitted exactly once per event', () => {
  const v = new Vault();
  const raw = feedAll(v, 'openai', [sse([{ id: 'x', model: 'm', usage: { total_tokens: 1 }, choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }] }, { id: 'x', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) + 'data: [DONE]' + LF + LF]);
  assert.equal(events(raw).filter(e => e.usage != null).length, 1);
});

test('R3-REV-05: input after a terminal frame in the same chunk is ignored', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const rw = new SseRewriter(v, 'openai');
  const trailing = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'AFTER-DONE' }, finish_reason: null }] }) + LF + LF;
  const chunk = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi ' + ph }, finish_reason: null }] }) + LF + LF
    + 'data: [DONE]' + LF + LF + trailing;
  const out = rw.feed(chunk).join('');
  assert.ok(!out.includes('AFTER-DONE'), 'trailing event relayed after [DONE]: ' + out);
  assert.ok(out.includes(AWS) && out.includes('[DONE]'));
  assert.equal(rw.done, true);
  assert.deepEqual(rw.feed(trailing), [], 'feed after done must emit nothing');
  const w = new SseRewriter(v, 'anthropic');
  const out2 = w.feed('data: ' + JSON.stringify({ type: 'message_stop' }) + LF + LF + 'data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'AFTER-STOP' } }) + LF + LF).join('');
  assert.ok(!out2.includes('AFTER-STOP'), 'trailing event relayed after message_stop: ' + out2);
  assert.equal(w.done, true);
});

test('R3-REV-07: an own __proto__ key is preserved and its placeholder restored', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const rw = new SseRewriter(v, 'openai');
  const raw = 'data: {"id":"1","choices":[{"index":0,"delta":{"content":"x"}}],"__proto__":{"note":"' + ph + '"}}' + LF + LF;
  const out = rw.feed(raw).join('') + rw.end().join('');
  assert.ok(out.includes('"__proto__"'), 'own __proto__ key dropped: ' + out);
  assert.ok(out.includes(AWS), 'value under __proto__ not restored: ' + out);
  assert.equal({}.note, undefined, 'prototype polluted');
  assert.equal(Object.prototype.note, undefined, 'prototype polluted');
  const ev = JSON.parse(dataOf(blocks(out)[0]));
  assert.ok(Object.prototype.hasOwnProperty.call(ev, '__proto__'), 'own __proto__ key lost after parse');
  assert.equal(ev.__proto__.note, AWS);
});

test('R3-REV-08: opaque exceptions are contextual, everything else is restored generically', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const opaque = [
    { type: 'input_audio', data: ph },
    { type: 'redacted_thinking', data: ph },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: ph } },
    { type: 'document', file: { file_data: ph } },
    { type: 'thinking', thinking: 'plan', signature: ph },
    { type: 'image', source: { type: 'url', url: 'data:image/png;base64,' + ph } },
  ];
  const restored = [
    { type: 'document', source: { type: 'text', media_type: 'text/plain', data: ph } },
    { type: 'tool_use', id: 'tu1', name: 'sign_document', input: { document: 'doc', signature: ph, nested: { note: ph } } },
    { type: 'mystery', payload: { signature: ph } },
    { type: 'image_url', image_url: { url: 'https://example.test/i.png?token=' + ph } },
    { type: 'image', source: { type: 'url', url: 'https://example.test/i.png?token=' + ph } },
  ];
  const all = [...opaque, ...restored];
  const out = feedAll(v, 'anthropic', [sse(all.map((b, i) => ({ type: 'content_block_start', index: i, content_block: b })))]);
  const evs = events(out);
  assert.equal(evs.length, all.length);
  all.forEach((b, i) => {
    const json = JSON.stringify(evs[i].content_block);
    if (i < opaque.length) {
      assert.ok(json.includes(ph), 'opaque leaf was text-restored: ' + json);
      assert.ok(!json.includes(AWS), 'value restored in binary context: ' + json);
    } else {
      assert.ok(!json.includes('[[GUARD_'), 'generic leaf left masked: ' + json);
      assert.ok(json.includes(AWS), 'generic leaf not restored: ' + json);
    }
  });
});

test('R3-REV-08: mask -> SSE restore is byte-identical to non-stream restore (symmetry)', () => {
  const cfg = { allowlist: [] };
  const v = new Vault();
  const content = [
    { type: 'text', text: 'key ' + AWS },
    { type: 'tool_use', id: 'tu1', name: 'sign_document', input: { document: 'doc', signature: AWS, nested: { note: AWS } } },
    { type: 'thinking', thinking: 'plan', signature: 'opaque-signature-blob' },
    { type: 'image', source: { type: 'url', url: 'data:image/png;base64,' + AWS } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: AWS } },
    { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'my password is ' + AWS } },
  ];
  const body = { model: 'claude-x', messages: [{ role: 'user', content }] };
  const masked = maskAnthropicRequest(body, v, cfg, []);
  for (let i = 1; i < content.length; i++) {
    const original = content[i];
    const echo = JSON.parse(JSON.stringify(masked.messages[0].content[i]));
    const nonStream = restoreAnthropicResponse({ content: [echo] }, v).content[0];
    const sseBlock = events(feedAll(v, 'anthropic', [sse([{ type: 'content_block_start', index: 0, content_block: echo }])]))[0].content_block;
    assert.equal(JSON.stringify(sseBlock), JSON.stringify(nonStream), 'SSE vs non-stream restore differ at content[' + i + ']');
    assert.equal(JSON.stringify(sseBlock), JSON.stringify(original), 'mask->restore round-trip not byte-identical at content[' + i + ']');
  }
});

test('SSE2-1: CR/LF in a restored prefix line cannot inject SSE lines or an event boundary', () => {
  const v = new Vault();
  const value = 'PEM' + LF + LF + 'event: error' + LF + 'id: evil';
  const ph = v.register(value, 'SECRET');
  // comment line: every injected physical line must stay a comment
  const comment = feedAll(v, 'openai', [': keepalive ' + ph + LF + LF]);
  assert.ok(!comment.includes('[[GUARD_'), 'placeholder leaked: ' + comment);
  assert.equal(blocks(comment).length, 1, 'event boundary injected: ' + JSON.stringify(comment));
  for (const line of blocks(comment)[0].split(LF)) assert.ok(line.startsWith(':'), 'non-comment line injected: ' + JSON.stringify(line));
  // id: field value must stay on one physical line; no injected event: field
  const stream = 'id: ' + ph + LF + 'event: message' + LF + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }) + LF + LF;
  const raw = feedAll(v, 'openai', [stream]);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked: ' + raw);
  assert.equal(blocks(raw).length, 1, 'event boundary injected: ' + JSON.stringify(raw));
  const physical = blocks(raw)[0].split(LF);
  assert.equal(physical.filter(l => l.startsWith('event:')).length, 1, 'injected event: field: ' + JSON.stringify(raw));
  assert.ok(physical.some(l => l.startsWith('id: ')), 'id: line lost');
  assert.equal(events(raw)[0].choices[0].delta.content, 'ok');
});

test('SSE2-2: choice-level fields outside delta (logprobs) are restored', () => {
  const v = new Vault(); const ph = v.register(AWS, 'AWS');
  const raw = feedAll(v, 'openai', [sse([{ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null, logprobs: { content: [{ token: 't ' + ph, bytes: [1, 2] }] } }] }])]);
  assert.ok(!raw.includes('[[GUARD_'), 'placeholder leaked: ' + raw);
  const ev = events(raw)[0];
  assert.equal(ev.choices[0].logprobs.content[0].token, 't ' + AWS);
  assert.deepEqual(ev.choices[0].logprobs.content[0].bytes, [1, 2]);
  // a delta-less choice keeps its restored choice-level fields too
  const raw2 = feedAll(v, 'openai', [sse([{ choices: [{ index: 0, logprobs: { content: [{ token: 'z ' + ph }] }, finish_reason: null }] }])]);
  assert.ok(!raw2.includes('[[GUARD_'), 'placeholder leaked: ' + raw2);
  assert.equal(events(raw2)[0].choices[0].logprobs.content[0].token, 'z ' + AWS);
});
