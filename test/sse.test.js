import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { SseRewriter } from '../src/sse.js';
import { maskText, restoreText } from '../src/detect.js';

const AWS = 'AKIACANARY0000000000';
function feedAll(rewriter, stream) {
  const out = [];
  for (const ch of stream) out.push(...rewriter.feed(ch));
  out.push(...rewriter.end());
  return out;
}
function dataEvents(frames) {
  return frames.map(f => f.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'))
    .filter(d => d && d !== '[DONE]').map(d => JSON.parse(d));
}
const sse = events => events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('');

test('openai content placeholder split across 1-char chunks restores', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const source = 'key ' + ph + ' end';
  const masked = 'key ' + ph + ' end';
  const events = [];
  for (const ch of masked) events.push({ choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] });
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  const frames = feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n');
  const evs = dataEvents(frames);
  const text = evs.map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'key ' + AWS + ' end');
  assert.ok(!frames.join('').includes(ph));
});

test('openai tool_call arguments split restores with JSON escaping', () => {
  const v = new Vault();
  const tricky = 'quote"and\\slash';
  v.register(tricky, 'SECRET');
  const ph = v.byValue.get(tricky);
  const args = JSON.stringify({ command: ph });
  const events = [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'bash', arguments: '' } }] }, finish_reason: null }] }];
  for (const ch of args) events.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ch } }] }, finish_reason: null }] });
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  const frames = feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n');
  const evs = dataEvents(frames);
  const acc = evs.map(e => e.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '').join('');
  assert.equal(JSON.parse(acc).command, tricky);
});

test('anthropic text_delta and input_json_delta split restore', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const text = 'got ' + ph + '!';
  const json = JSON.stringify({ command: ph });
  const events = [{ type: 'message_start' }];
  for (const ch of text) events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ch } });
  for (const ch of json) events.push({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ch } });
  events.push({ type: 'message_stop' });
  const frames = feedAll(new SseRewriter(v, 'anthropic'), sse(events));
  const evs = dataEvents(frames);
  const txt = evs.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
  const acc = evs.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join('');
  assert.equal(txt, 'got ' + AWS + '!');
  assert.equal(JSON.parse(acc).command, AWS);
  assert.ok(evs.some(e => e.type === 'message_start'));
  assert.ok(evs.some(e => e.type === 'message_stop'));
});

test('anthropic thinking_delta restores and event prefix preserved', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const stream = 'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think ' + ph } }) + '\n\nevent: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n';
  const frames = feedAll(new SseRewriter(v, 'anthropic'), stream);
  assert.ok(frames.some(f => f.startsWith('event: content_block_delta\n')));
  const evs = dataEvents(frames);
  const think = evs.filter(e => e.delta?.type === 'thinking_delta').map(e => e.delta.thinking).join('');
  assert.equal(think, 'think ' + AWS);
});

test('unknown placeholder passes through stream unchanged', () => {
  const v = new Vault();
  const stream = sse([{ choices: [{ index: 0, delta: { content: '[[GUARD_SECRET_00000000]]' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) + 'data: [DONE]\n\n';
  const frames = feedAll(new SseRewriter(v, 'openai'), stream);
  const text = dataEvents(frames).map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, '[[GUARD_SECRET_00000000]]');
});
test('finish_reason in same delta does not reorder tail (CRITICAL regression)', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const args = JSON.stringify({ command: ph });
  const events = [];
  for (const ch of args.slice(0, -1)) events.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ch } }] }, finish_reason: null }] });
  events.push({ choices: [{ index: 0, delta: { content: 'FINAL', tool_calls: [{ index: 0, function: { arguments: args.slice(-1) } }] }, finish_reason: 'tool_calls' }] });
  const frames = feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n');
  const evs = dataEvents(frames);
  const acc = evs.map(e => e.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? '').join('');
  assert.equal(JSON.parse(acc).command, AWS);
  const text = evs.map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'FINAL');
});

test('short connstring password is masked (leak regression)', () => {
  const v = new Vault();
  const masked = maskText('postgres://admin:abc@host/db', v, { allowlist: [] });
  assert.ok(!masked.includes(':abc@'));
  assert.equal(restoreText(masked, v), 'postgres://admin:abc@host/db');
});

test('anthropic tail flushed before content_block_stop, no delta after stop', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const text = 'end ' + ph;
  const events = [{ type: 'content_block_start', index: 0 }];
  for (const ch of text) events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ch } });
  events.push({ type: 'content_block_stop', index: 0 });
  events.push({ type: 'message_stop' });
  const frames = feedAll(new SseRewriter(v, 'anthropic'), sse(events));
  const evs = dataEvents(frames);
  const txt = evs.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join('');
  assert.equal(txt, 'end ' + AWS);
  const stopIdx = evs.findIndex(e => e.type === 'content_block_stop');
  assert.ok(!evs.slice(stopIdx + 1).some(e => e.type === 'content_block_delta'));
});

test('openai finish frame after content+tail, valid order', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const text = 'x ' + ph;
  const events = [];
  for (const ch of text) events.push({ choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] });
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  const frames = feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n');
  const evs = dataEvents(frames);
  const txt = evs.map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(txt, 'x ' + AWS);
  const finIdx = evs.findIndex(e => e.choices?.[0]?.finish_reason === 'stop');
  assert.ok(finIdx >= 0);
  assert.ok(!evs.slice(finIdx + 1).some(e => e.choices?.[0]?.delta?.content));
});
