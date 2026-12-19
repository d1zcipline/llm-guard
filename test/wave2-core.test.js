import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { SseRewriter } from '../src/sse.js';
import { restoreText } from '../src/detect.js';
import { maskAnthropicRequest } from '../src/mask.js';

const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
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

test('F-09: Anthropic unknown delta with multiple string fields restores split placeholder', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const half = Math.ceil(ph.length / 2);
  const events = [
    { type: 'message_start' },
    { type: 'content_block_delta', index: 0, delta: { type: 'reasoning_delta', reasoning: 'plan ' + ph.slice(0, half), id: 'r1' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'reasoning_delta', reasoning: ph.slice(half) + ' done', id: 'r1' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_stop' },
  ];
  const frames = feedAll(new SseRewriter(v, 'anthropic'), sse(events));
  const evs = dataEvents(frames);
  const text = evs.filter(e => e.delta?.type === 'reasoning_delta').map(e => e.delta.reasoning).join('');
  assert.equal(text, 'plan ' + AWS + ' done');
  assert.ok(!frames.join('').includes(ph), 'placeholder must not leak');
});

test('structured credential larger than 512 KiB is masked in chunks and restores', () => {
  const v = new Vault();
  const cfg = { allowlist: [] };
  const long = 'X'.repeat(600 * 1024);
  const body = { model: 'm', messages: [{ role: 'user', content: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: { token: long } }] }] };
  const det = [];
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const text = JSON.stringify(masked);
  assert.equal(text.includes(long), false, 'the oversized credential must not leave in clear');
  assert.ok(text.includes('[[GUARD_GENERIC_ASSIGN_'), 'must be replaced by placeholders');
  const restored = JSON.parse(restoreText(text, v));
  assert.equal(restored.messages[0].content[0].input.token, long);
});
