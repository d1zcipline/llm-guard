import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault, PLACEHOLDER_RE, MAX_PLACEHOLDER_LEN } from '../src/vault.js';
import { SseRewriter } from '../src/sse.js';
import { maskOpenAIRequest, maskAnthropicRequest } from '../src/mask.js';

// Canary values are fabricated, not real credentials; assembled by concatenation on purpose.
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const PWD = 'sup3rs' + '3cretPass';
const PWD_TEXT = 'password=' + PWD;
const cfg = { allowlist: [] };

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
function findPh(s) {
  PLACEHOLDER_RE.lastIndex = 0;
  return PLACEHOLDER_RE.exec(s)?.[0];
}

// ---- H-1: coverage of tools/functions/metadata/user/name/response_format/tool_choice ----

test('openai tools/functions/metadata/user/name/response_format/tool_choice masked (H-1)', () => {
  const v = new Vault(); const det = [];
  const body = {
    model: 'gpt-canary',
    user: 'operator ' + AWS,
    metadata: { trace: 'key ' + AWS },
    response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { description: 'use ' + AWS } } },
    tool_choice: { type: 'function', function: { name: 'bash' } },
    tools: [{ type: 'function', function: { name: 'bash', description: 'run with ' + AWS, parameters: { type: 'object', properties: { cmd: { type: 'string', default: AWS } } } } }],
    functions: [{ name: 'lookup', description: PWD_TEXT }],
    messages: [
      { role: 'tool', tool_call_id: 't1', name: AWS, content: 'result' },
      { role: 'assistant', content: null, function_call: { name: AWS, arguments: '{}' } },
    ],
  };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS), 'canary must not reach upstream');
  assert.ok(det.length > 0, 'detections counted');
  assert.ok(masked.tools[0].function.description.includes('[[GUARD_'));
  assert.ok(masked.tools[0].function.parameters.properties.cmd.default.includes('[[GUARD_'));
  assert.ok(masked.functions[0].description.includes('[[GUARD_'));
  assert.ok(masked.metadata.trace.includes('[[GUARD_'));
  assert.ok(masked.user.includes('[[GUARD_'));
  assert.ok(masked.response_format.json_schema.schema.description.includes('[[GUARD_'));
  assert.ok(masked.messages[0].name.includes('[[GUARD_'));
  assert.ok(masked.messages[1].function_call.name.includes('[[GUARD_'));
  assert.equal(v.restore(findPh(masked.tools[0].function.description)), AWS, 'roundtrip');
  assert.equal(v.restore(findPh(masked.functions[0].description)), PWD, 'roundtrip');
});

test('openai content parts: non-text parts masked, image_url/input_audio data untouched (H-1)', () => {
  const v = new Vault(); const det = [];
  const body = { messages: [{ role: 'user', content: [
    { type: 'text', text: 'see ' + AWS },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJDREVG' } },
    { type: 'input_audio', input_audio: { data: 'QUJDREVGRw==', format: 'wav' } },
    { type: 'custom_payload', payload: 'secret ' + PWD_TEXT },
  ] }] };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS) && !raw.includes(PWD));
  assert.ok(det.length > 0);
  assert.ok(raw.includes('data:image/png;base64,QUJDREVG'), 'image payload untouched');
  assert.ok(raw.includes('QUJDREVGRw=='), 'audio payload untouched');
  assert.ok(masked.messages[0].content[3].payload.includes('[[GUARD_'));
  assert.equal(v.restore(findPh(masked.messages[0].content[3].payload)), PWD, 'roundtrip');
});

test('anthropic tools/metadata/tool_choice/input_schema masked, image/document data untouched (H-1)', () => {
  const v = new Vault(); const det = [];
  const body = {
    system: 'hi',
    metadata: { user_id: 'acct ' + AWS },
    tool_choice: { type: 'auto' },
    tools: [{ name: 'bash', description: 'run with ' + AWS, input_schema: { type: 'object', properties: { cmd: { type: 'string', default: PWD_TEXT } } } }],
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'ok' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJDREVG' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'REFGRw==' } },
      { type: 'custom_block', payload: 'token ' + AWS },
    ] }],
  };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS) && !raw.includes(PWD), 'canary must not reach upstream');
  assert.ok(det.length > 0, 'detections counted');
  assert.ok(raw.includes('QUJDREVG'), 'image data untouched');
  assert.ok(raw.includes('REFGRw=='), 'document data untouched');
  assert.ok(masked.metadata.user_id.includes('[[GUARD_'));
  assert.ok(masked.tools[0].description.includes('[[GUARD_'));
  assert.ok(masked.tools[0].input_schema.properties.cmd.default.includes('[[GUARD_'));
  assert.ok(masked.messages[0].content[3].payload.includes('[[GUARD_'));
  assert.equal(v.restore(findPh(masked.tools[0].description)), AWS, 'roundtrip');
  assert.equal(v.restore(findPh(masked.tools[0].input_schema.properties.cmd.default)), PWD, 'roundtrip');
});

// ---- M-1 / usage / tool_call edges in openai SSE ----

test('openai standalone finish chunk without delta keeps finish_reason (M-1)', () => {
  const v = new Vault();
  const frames = feedAll(new SseRewriter(v, 'openai'),
    'data: ' + JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop' }] }) + '\n\n' + 'data: [DONE]\n\n');
  const evs = dataEvents(frames);
  assert.ok(evs.some(e => e.choices?.[0]?.finish_reason === 'stop'), 'finish frame emitted');
});

test('openai final chunk without delta keeps finish_reason after content (M-1)', () => {
  const v = new Vault();
  const events = [
    { choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
    { choices: [{ index: 0, finish_reason: 'stop' }] },
  ];
  const evs = dataEvents(feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n'));
  const text = evs.map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'hi');
  assert.ok(evs.some(e => e.choices?.[0]?.finish_reason === 'stop'), 'finish frame emitted');
});

test('openai final chunk with delta:null keeps finish_reason (M-1)', () => {
  const v = new Vault();
  const events = [
    { choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: null, finish_reason: 'stop' }] },
  ];
  const evs = dataEvents(feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n'));
  assert.ok(evs.some(e => e.choices?.[0]?.finish_reason === 'stop'), 'finish frame emitted');
});

test('openai usage appears in exactly one frame of the event', () => {
  const v = new Vault();
  const events = [{ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }], usage: { total_tokens: 5 } }];
  const frames = feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n');
  assert.equal(frames.filter(f => f.includes('total_tokens')).length, 1, 'usage exactly once');
  assert.ok(frames.some(f => f.includes('total_tokens')), 'usage not lost');
});

test('openai tool_call first chunk with empty arguments keeps id and name', () => {
  const v = new Vault();
  const events = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  const evs = dataEvents(feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n'));
  const first = evs.flatMap(e => e.choices?.[0]?.delta?.tool_calls || [])[0];
  assert.ok(first, 'first tool_call frame emitted');
  assert.equal(first.id, 'call_1');
  assert.equal(first.function?.name, 'get_weather');
});

test('openai tool_call first chunk without arguments keeps id and name', () => {
  const v = new Vault();
  const events = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'lookup' } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
  const evs = dataEvents(feedAll(new SseRewriter(v, 'openai'), sse(events) + 'data: [DONE]\n\n'));
  const first = evs.flatMap(e => e.choices?.[0]?.delta?.tool_calls || [])[0];
  assert.ok(first, 'first tool_call frame emitted');
  assert.equal(first.id, 'call_2');
  assert.equal(first.function?.name, 'lookup');
});

// ---- M-7: smart holdback ----

test('openai plain text without brackets streams immediately, no holdback (M-7)', () => {
  const v = new Vault();
  const rw = new SseRewriter(v, 'openai');
  const out = rw.feed(sse([{ choices: [{ index: 0, delta: { content: '0123456789' }, finish_reason: null }] }]));
  assert.equal(out.length, 1, 'first delta emitted immediately');
  assert.ok(out[0].includes('0123456789'));
});

test('partial placeholder prefix is never emitted and completes into restore (M-7 invariant)', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const rw = new SseRewriter(v, 'openai');
  const half = ph.slice(0, Math.ceil(ph.length / 2));
  const mid = rw.feed(sse([{ choices: [{ index: 0, delta: { content: 'x ' + half }, finish_reason: null }] }]));
  const midText = dataEvents(mid).map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(midText, 'x ', 'text before placeholder streams, placeholder prefix held back');
  const rest = rw.feed(sse([{ choices: [{ index: 0, delta: { content: ph.slice(half.length) + ' end' }, finish_reason: null }] }])
    + sse([{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) + 'data: [DONE]\n\n');
  const text = dataEvents([...mid, ...rest]).map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'x ' + AWS + ' end', 'placeholder completed and restored');
});

test('placeholder-like garbage does not buffer unbounded (M-7)', () => {
  const v = new Vault();
  const rw = new SseRewriter(v, 'openai');
  const garbage = '[[GUARD_' + 'A'.repeat(1000);
  const mid = [];
  for (const ch of garbage) mid.push(...rw.feed(sse([{ choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] }])));
  const midText = dataEvents(mid).map(e => e.choices?.[0]?.delta?.content ?? '').join('');
  assert.ok(midText.includes('A'.repeat(100)), 'bulk of garbage delivered before end, buffer bounded');
  assert.ok(midText.length >= garbage.length - MAX_PLACEHOLDER_LEN - 1, 'holdback bounded by MAX_PLACEHOLDER_LEN');
  rw.feed(sse([{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]) + 'data: [DONE]\n\n');
  const all = mid.concat(rw.end());
  assert.equal(dataEvents(all).map(e => e.choices?.[0]?.delta?.content ?? '').join(''), garbage, 'nothing lost');
});

// ---- SSE error events ----

test('openai error event message restores placeholder', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const stream = sse([{ error: { message: 'upstream blew up on ' + ph, code: 'x' } }]) + 'data: [DONE]\n\n';
  const frames = feedAll(new SseRewriter(v, 'openai'), stream);
  assert.ok(frames.join('').includes(AWS), 'canary restored');
  assert.ok(!frames.join('').includes(ph), 'no placeholder leak');
});

test('anthropic error event message restores placeholder', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const stream = sse([{ type: 'error', error: { type: 'overloaded_error', message: 'failed near ' + ph } }]);
  const frames = feedAll(new SseRewriter(v, 'anthropic'), stream);
  assert.ok(frames.join('').includes(AWS), 'canary restored');
  assert.ok(!frames.join('').includes(ph), 'no placeholder leak');
});
