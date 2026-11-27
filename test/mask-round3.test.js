// Round-3 regression tests for mask.js: RT2-01, RT2-04, RT2-05, R2-CORE-09/10/11 and the cross-module
// contract (binary fields untouched, generic unknown fields, high-confidence JSON keys, __proto__ preserved).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault, PLACEHOLDER_RE } from '../src/vault.js';
import { startServer } from '../src/server.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse, restoreAnthropicResponse, mapLeaves } from '../src/mask.js';

const cfg = { allowlist: [] };
// fabricated canaries, assembled by concatenation so no credential-shaped literal sits in the source
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const EMAIL = 'canary.cite' + '@example.invalid';
const PWD = 'sup3rs' + '3cretPass';

const placeholders = s => s.match(/\[\[GUARD_[A-Z_]+_[0-9a-f]+\]\]/g) || [];

// ---- RT2-01: sibling fields of known blocks must be masked too ----

test('RT2-01 anthropic citations.cited_text masked in text blocks and inside tool_result', () => {
  const v = new Vault(); const det = [];
  const cit = text => [{ type: 'char_location', cited_text: text, document_index: 0, start_char_index: 0, end_char_index: 5 }];
  const body = { model: 'm', max_tokens: 5, messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'plain', citations: cit(EMAIL) }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'out', citations: cit(AWS) }] }] },
  ] };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(EMAIL), 'cited_text canary must not reach upstream');
  assert.ok(!raw.includes(AWS), 'nested tool_result citation canary must not reach upstream');
  assert.equal(placeholders(raw).length, 2, 'both citation fields masked');
  assert.ok(v.restore(placeholders(masked.messages[0].content[0].citations[0].cited_text)[0]) === EMAIL, 'roundtrip');
});

test('RT2-01 openai text-part and message-level annotations masked', () => {
  const v = new Vault(); const det = [];
  const body = { model: 'm', messages: [
    { role: 'assistant', content: [{ type: 'text', text: 'see', annotations: [{ type: 'url_citation', url: 'https://x.invalid/?k=' + AWS }] }] },
    { role: 'assistant', content: 'see', annotations: [{ type: 'url_citation', url: 'https://x.invalid/?k=' + EMAIL }] },
  ] };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS) && !raw.includes(EMAIL), 'annotations must not leak');
  assert.ok(placeholders(raw).length >= 2, 'annotations masked in both placements');
});

test('RT2-01 restore side: citations and annotations placeholders restored', () => {
  const v = new Vault(); v.register(EMAIL, 'EMAIL'); const ph = v.byValue.get(EMAIL);
  const out = restoreAnthropicResponse({ content: [{ type: 'text', text: 'ok', citations: [{ type: 'char_location', cited_text: ph }] }] }, v);
  assert.equal(out.content[0].citations[0].cited_text, EMAIL);
  const oa = restoreOpenAIResponse({ choices: [{ message: { content: [{ type: 'text', text: 'ok', annotations: [{ url: 'https://x/?k=' + ph }] }] } }] }, v);
  assert.equal(oa.choices[0].message.content[0].annotations[0].url, 'https://x/?k=' + EMAIL);
});

// ---- RT2-04: generic restore of unknown/extension string fields ----

test('RT2-04 openai unknown top-level and message fields restored', () => {
  const v = new Vault(); v.register(AWS, 'AWS'); const ph = v.byValue.get(AWS);
  const body = { id: 'r', extension: { nested: ['x ' + ph, { deep: ph }] }, choices: [{ message: { content: 'ok', custom_note: 'n ' + ph }, choice_extra: ph }] };
  const out = restoreOpenAIResponse(body, v);
  assert.equal(out.extension.nested[0], 'x ' + AWS);
  assert.equal(out.extension.nested[1].deep, AWS);
  assert.equal(out.choices[0].message.custom_note, 'n ' + AWS);
  assert.equal(out.choices[0].choice_extra, AWS);
});

test('RT2-04 anthropic unknown fields and citations restored, unknown placeholder kept', () => {
  const v = new Vault(); v.register(EMAIL, 'EMAIL'); const ph = v.byValue.get(EMAIL);
  const body = { type: 'message', content: [{ type: 'text', text: 'ok', citations: [{ cited_text: ph }] }], extension: { note: ph }, unknown_ph: '[[GUARD_SECRET_00000000]]' };
  const out = restoreAnthropicResponse(body, v);
  assert.equal(out.content[0].citations[0].cited_text, EMAIL);
  assert.equal(out.extension.note, EMAIL);
  assert.equal(out.unknown_ph, '[[GUARD_SECRET_00000000]]', 'unknown placeholder passes through');
});

// ---- double restore: a secret value that itself contains a live placeholder literal ----

test('double restore: value containing a live placeholder literal survives exactly once', () => {
  const v = new Vault();
  const inner = 'Inner' + 'SecretValue42';
  v.register(inner, 'AWS');
  const phInner = v.byValue.get(inner);
  const tricky = 'canary ' + phInner + ' tail';
  v.register(tricky, 'EMAIL');
  const phTricky = v.byValue.get(tricky);
  assert.ok(phInner && phTricky && phInner !== phTricky);

  const args = JSON.stringify({ cmd: phTricky, nested: { v: phTricky } });
  const oa = restoreOpenAIResponse({ choices: [{ message: { role: 'assistant', content: 'x ' + phTricky, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: args } }] } }] }, v);
  const parsed = JSON.parse(oa.choices[0].message.tool_calls[0].function.arguments);
  assert.equal(parsed.cmd, tricky, 'arguments restored exactly once');
  assert.equal(parsed.nested.v, tricky, 'nested argument restored exactly once');
  assert.equal(oa.choices[0].message.content, 'x ' + tricky, 'content restored exactly once');

  const an = restoreAnthropicResponse({ content: [{ type: 'tool_use', id: 'tu', name: 'f', input: { cmd: phTricky } }, { type: 'text', text: phTricky }] }, v);
  assert.equal(an.content[0].input.cmd, tricky, 'tool_use.input restored exactly once');
  assert.equal(an.content[1].text, tricky, 'text block restored exactly once');

  const ext = restoreOpenAIResponse({ choices: [{ message: { content: 'ok' } }], extension: { note: phTricky } }, v);
  assert.equal(ext.extension.note, tricky, 'generic leaf is single-pass too');
});

// ---- RT2-05: binary payloads stay byte-identical in both directions ----

test('RT2-05 openai file.file_data and input_audio.data untouched', () => {
  const v = new Vault(); const det = [];
  const fileData = 'QUJD+' + AWS + '+REVG';
  const body = { model: 'm', messages: [{ role: 'user', content: [
    { type: 'text', text: 'key ' + AWS },
    { type: 'file', file: { filename: 'a.bin', file_data: fileData } },
    { type: 'input_audio', input_audio: { data: 'QUJDREVG' + AWS, format: 'wav' } },
    { type: 'input_audio', data: 'QUJDREVG' + AWS },
  ] }] };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  assert.equal(masked.messages[0].content[1].file.file_data, fileData, 'file payload not corrupted');
  assert.equal(masked.messages[0].content[2].input_audio.data, 'QUJDREVG' + AWS, 'audio payload not corrupted');
  assert.equal(masked.messages[0].content[3].data, 'QUJDREVG' + AWS, 'flat audio payload not corrupted');
  assert.ok(masked.messages[0].content[0].text.includes(placeholders(masked.messages[0].content[0].text)[0]), 'text part still masked');
  assert.ok(!masked.messages[0].content[0].text.includes(AWS));
});

test('RT2-05 thinking signature untouched while thinking text is masked', () => {
  const v = new Vault(); const det = [];
  const sig = 'QUJD+' + AWS + '+REVG';
  const body = { model: 'm', max_tokens: 5, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'key ' + AWS, signature: sig }] }] };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const block = masked.messages[0].content[0];
  assert.equal(block.signature, sig, 'opaque signature is not a text field');
  assert.ok(!block.thinking.includes(AWS), 'thinking text still masked');
});

test('RT2-05 anthropic redacted_thinking.data and source.data untouched', () => {
  const v = new Vault(); const det = [];
  const blob = 'QUJD+' + AWS + '+REVG';
  const body = { model: 'm', max_tokens: 5, messages: [{ role: 'assistant', content: [
    { type: 'redacted_thinking', data: blob },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: blob } },
  ] }] };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(raw.includes(blob), 'binary payloads not corrupted');
  assert.ok(!raw.includes('[[GUARD_'), 'no placeholder inside binary-only body');
  const restored = restoreAnthropicResponse(masked, v);
  assert.equal(restored.messages[0].content[0].data, blob);
});

// ---- R2-CORE-09: JSON keys (high-confidence only) and Anthropic model/stop_sequences ----

test('R2-CORE-09 anthropic model, stop_sequences and schema keys masked', () => {
  const v = new Vault(); const det = [];
  const body = { model: AWS, max_tokens: 5, stop_sequences: [EMAIL], messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'f', input_schema: { type: 'object', properties: { [AWS]: { type: 'string', description: 'password=' + PWD } } } }] };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS) && !raw.includes(EMAIL) && !raw.includes(PWD), 'values and keys masked');
  const key = Object.keys(masked.tools[0].input_schema.properties)[0];
  assert.match(key, /^\[\[GUARD_[A-Z_]+_[0-9a-f]+\]\]$/);
  assert.equal(v.restore(key), AWS, 'property key roundtrips');
});

test('R2-CORE-09 openai tools parameters keys and tool_use.input keys masked', () => {
  const v = new Vault(); const det = [];
  const oa = { model: 'm', messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { [AWS]: { type: 'string' } }, required: [AWS] } } }] };
  const maskedOa = maskOpenAIRequest(oa, v, cfg, det);
  assert.ok(!JSON.stringify(maskedOa).includes(AWS), 'schema key masked');
  const an = { model: 'm', max_tokens: 5, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu', name: 'f', input: { [AWS]: PWD } }] }] };
  const maskedAn = maskAnthropicRequest(an, v, cfg, det);
  assert.ok(!JSON.stringify(maskedAn).includes(AWS), 'tool_use input key masked');
  const restored = restoreAnthropicResponse({ content: [{ type: 'tool_use', id: 'tu', name: 'f', input: maskedAn.messages[0].content[0].input }] }, v);
  assert.deepEqual(Object.keys(restored.content[0].input), [AWS], 'input key restored');
});

test('R2-CORE-09 low-confidence guesses do not rename JSON keys', () => {
  const v = new Vault(); const det = [];
  const key = 'user' + '@example.invalid';
  const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { [key]: { type: 'string' } } } } }] };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  assert.ok(Object.hasOwn(masked.tools[0].function.parameters.properties, key), 'email-shaped key is not a secret field name');
});

test('R2-CORE-09 schema property key restored inside provider tool-call arguments (B-4)', () => {
  const v = new Vault();
  const req = { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { [AWS]: { type: 'string' } } } } }] };
  const masked = maskOpenAIRequest(req, v, cfg, []);
  const ph = Object.keys(masked.tools[0].function.parameters.properties)[0];
  assert.notEqual(ph, AWS);
  const args = JSON.stringify({ [ph]: 'v', note: 'keep' });
  const resp = restoreOpenAIResponse({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: args } }] } }] }, v);
  assert.deepEqual(JSON.parse(resp.choices[0].message.tool_calls[0].function.arguments), { [AWS]: 'v', note: 'keep' });
});

// ---- R2-CORE-10: non-object messages elements ----

test('R2-CORE-10 non-object message elements do not throw and are preserved', () => {
  const v = new Vault();
  const oa = maskOpenAIRequest({ model: 'm', messages: [null, 5, 'x', { role: 'user', content: 'key ' + AWS }] }, v, cfg, []);
  assert.deepEqual(oa.messages.slice(0, 3), [null, 5, 'x']);
  assert.ok(!JSON.stringify(oa.messages[3]).includes(AWS), 'valid element still masked');
  const an = maskAnthropicRequest({ model: 'm', messages: [null, 5, 'x'] }, v, cfg, []);
  assert.deepEqual(an.messages, [null, 5, 'x']);
});

// ---- R2-CORE-11: __proto__ is a real JSON key ----

test('R2-CORE-11 __proto__ key survives masking in tool_use.input and mapLeaves', () => {
  const v = new Vault();
  const input = JSON.parse('{"__proto__":{"k":"v"},"z":2}');
  const body = { model: 'm', max_tokens: 5, messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu', name: 'f', input }] }] };
  const masked = maskAnthropicRequest(body, v, cfg, []);
  const out = masked.messages[0].content[0].input;
  assert.ok(Object.hasOwn(out, '__proto__'), '__proto__ kept as an own key');
  assert.deepEqual(out.__proto__, { k: 'v' });
  assert.equal(JSON.stringify(out), '{"__proto__":{"k":"v"},"z":2}', 'byte-identical JSON');
  const direct = mapLeaves(JSON.parse('{"__proto__":{"a":1}}'), s => s);
  assert.ok(Object.hasOwn(direct, '__proto__'));
});

// ---- end-to-end roundtrip across request/response for the fixed fields ----

test('citations/annotations roundtrip through request mask and response restore', () => {
  const v = new Vault();
  const req = { model: 'm', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'plain', citations: [{ cited_text: EMAIL }] }] }] };
  const masked = maskAnthropicRequest(req, v, cfg, []);
  const ph = masked.messages[0].content[0].citations[0].cited_text;
  assert.match(ph, /^\[\[GUARD_[A-Z_]+_[0-9a-f]+\]\]$/);
  const resp = restoreAnthropicResponse({ content: [{ type: 'text', text: 'answer', citations: [{ cited_text: ph }] }] }, v);
  assert.equal(resp.content[0].citations[0].cited_text, EMAIL);
});

// ---- R3-REV-01: protocol enum values must never be masked (poisoned vault invariant) ----

test('R3-REV-01 poisoned vault does not mask OpenAI roles, types or structural keys', () => {
  const v = new Vault();
  maskOpenAIRequest({ messages: [{ role: 'user', content: 'config example: password=assistant' }] }, v, cfg, []);
  assert.ok(v.byValue.has('assistant'), 'ordinary traffic poisoned the global vault');
  const masked = maskOpenAIRequest({
    model: 'gpt-4o', stream: true,
    messages: [{ role: 'assistant', content: 'hi' }, { role: 'system', content: 'rules' }, { role: 'user', content: 'q' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } } }],
    tool_choice: 'auto',
    response_format: { type: 'json_schema', json_schema: { name: 'out', schema: { type: 'object' } } },
  }, v, cfg, []);
  assert.deepEqual(masked.messages.map(m => m.role), ['assistant', 'system', 'user']);
  assert.equal(masked.stream, true);
  assert.equal(masked.tools[0].type, 'function');
  assert.ok(masked.tools[0].function, 'structural function key kept');
  assert.equal(masked.tools[0].function.parameters.type, 'object');
  assert.deepEqual(masked.tools[0].function.parameters.required, ['a']);
  assert.equal(masked.tool_choice, 'auto');
  assert.equal(masked.response_format.type, 'json_schema');
  assert.equal(masked.response_format.json_schema.name, 'out');
});

test('R3-REV-01 enum-valued fields skip real tokens but still mask canaries', () => {
  const v = new Vault();
  v.register('priority', 'SECRET');
  v.register('shimmer', 'SECRET');
  const masked = maskOpenAIRequest({ model: 'm', messages: [], service_tier: 'priority', audio: { voice: 'shimmer' } }, v, cfg, []);
  assert.equal(masked.service_tier, 'priority');
  assert.equal(masked.audio.voice, 'shimmer');
  const canary = maskOpenAIRequest({ model: 'm', messages: [], service_tier: AWS, audio: { voice: AWS } }, v, cfg, []);
  assert.ok(!JSON.stringify(canary).includes(AWS), 'invalid enum slots still mask canaries (C-8 regression)');
});

test('R3-REV-01 anthropic roles and block types survive a poisoned vault', () => {
  const v = new Vault();
  maskAnthropicRequest({ messages: [{ role: 'user', content: 'x: password=assistant' }] }, v, cfg, []);
  const masked = maskAnthropicRequest({
    model: 'claude-x', max_tokens: 5,
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't', name: 'f', input: { q: 1 } }] }],
    tools: [{ name: 'f', input_schema: { type: 'object', properties: { a: { type: 'string' } } } }],
  }, v, cfg, []);
  assert.equal(masked.messages[0].role, 'assistant');
  assert.equal(masked.messages[0].content[0].type, 'text');
  assert.equal(masked.messages[0].content[1].type, 'tool_use');
  assert.equal(masked.tools[0].name, 'f');
  assert.equal(masked.tools[0].input_schema.type, 'object');
});

test('R3-REV-01 e2e (p15): a poisoned vault never 400s a legitimate request', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-r3rev-mask-'));
  const seen = [];
  const mock = http.createServer((req, res) => {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => {
      let body = null; try { body = JSON.parse(b); } catch {}
      seen.push(body);
      // emulate Anthropic: role must be user/assistant, signature/data never contain valid API keys
      const badRole = body && Array.isArray(body.messages) && body.messages.some(m => !['user', 'assistant'].includes(m.role));
      if (badRole) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'invalid role' } })); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + mock.address().port;
  const proxy = await startServer({ port: 0, mode: 'mask', upstreams: { anthropic: { baseURL: base }, openai: { baseURL: base }, tools: { baseURL: base } }, secretFiles: [], auditFile: path.join(tmp, 'a.jsonl') });
  const post = body => fetch('http://127.0.0.1:' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ messages: [{ role: 'user', content: 'config example: password=assistant' }] })).status, 200);
    assert.equal((await post({ messages: [{ role: 'assistant', content: 'hello' }, { role: 'user', content: 'hi' }] })).status, 200, 'legit request must not be broken by masking');
    assert.deepEqual(seen[1].messages.map(m => m.role), ['assistant', 'user'], 'upstream sees real roles');
    assert.equal((await post({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'sign', input: { signature: AWS } }] }] })).status, 200);
    assert.ok(!JSON.stringify(seen[2]).includes(AWS), 'tool_use.input.signature masked');
    assert.equal((await post({ messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'pw ' + AWS } }] }] })).status, 200);
    assert.ok(!JSON.stringify(seen[3]).includes(AWS), 'plain-text document source masked');
  } finally {
    proxy.server.closeAllConnections?.();
    await proxy.close();
    await new Promise(r => mock.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- R3-REV-02: binary exceptions only in real binary context ----

test('R3-REV-02 signature/source/file names outside binary context are masked', () => {
  const v = new Vault(); const det = [];
  const opaque = 'QUJD' + 'OPAQUEBASE64'; // payload without a canary: binary context must stay byte-identical
  const body = { model: 'm', max_tokens: 5, messages: [{ role: 'assistant', content: [
    { type: 'tool_use', id: 'tu', name: 'sign_document', input: { document: 'doc', signature: AWS, nested: { signature: AWS } } },
    { type: 'thinking', thinking: 'plan', signature: 'sigsig' },
    { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'pw ' + AWS } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: opaque } },
    { type: 'custom', payload: { source: { data: AWS }, file_data: AWS, url: 'data:image/png;base64,' + AWS, file: { file_data: opaque } } },
  ] }] };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS), 'no secret reaches the provider');
  assert.match(masked.messages[0].content[0].input.signature, /^\[\[GUARD_AWS_/);
  assert.match(masked.messages[0].content[0].input.nested.signature, /^\[\[GUARD_AWS_/);
  assert.equal(masked.messages[0].content[1].signature, 'sigsig', 'thinking signature stays opaque');
  assert.match(masked.messages[0].content[2].source.data, /^pw \[\[GUARD_AWS_/);
  assert.equal(masked.messages[0].content[3].source.data, opaque, 'base64 source data untouched');
  const payload = masked.messages[0].content[4].payload;
  assert.match(payload.source.data, /^\[\[GUARD_AWS_/, 'source.data without binary type is text');
  assert.match(payload.file_data, /^\[\[GUARD_AWS_/, 'file_data outside a file block is text');
  assert.match(payload.url, /^data:image\/png;base64,\[\[GUARD_AWS_/, 'data URL outside image_url/source.url is text');
  assert.equal(payload.file.file_data, opaque, 'file_data in a file block stays opaque');
});

// ---- R3-REV-08: restore mirrors the mask exceptions ----

test('R3-REV-08 restore keeps opaque-context placeholders and restores text ones', () => {
  const v = new Vault(); v.register(AWS, 'AWS'); const ph = v.byValue.get(AWS);
  const restored = restoreAnthropicResponse({ content: [
    { type: 'thinking', thinking: 't', signature: ph },
    { type: 'tool_use', id: 'tu', name: 'f', input: { signature: ph } },
    { type: 'document', source: { type: 'text', data: ph } },
    { type: 'image', source: { type: 'base64', data: ph } },
  ], note: { url: 'data:image/png;base64,' + ph } }, v);
  assert.equal(restored.content[0].signature, ph, 'thinking signature is opaque in both directions');
  assert.equal(restored.content[1].input.signature, AWS, 'tool_use.input signature restores');
  assert.equal(restored.content[2].source.data, AWS, 'plain-text source data restores');
  assert.equal(restored.content[3].source.data, ph, 'base64 source data is opaque in both directions');
  assert.equal(restored.note.url, 'data:image/png;base64,' + AWS, 'data URL outside the opaque fields restores');
  const img = restoreOpenAIResponse({ choices: [{ message: { content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + ph } }] } }] }, v);
  assert.equal(img.choices[0].message.content[0].image_url.url, 'data:image/png;base64,' + ph, 'image_url data URL is opaque');
});

// ---- R3-REV-12: maskKey registration failure is fail-closed ----

test('R3-REV-12 maskKey throws instead of failing open when the id ladder is exhausted', () => {
  const v = new Vault();
  v._newId = () => 'deadbeef'; // forced collisions reproduce the exhausted id ladder
  v.register('a'.repeat(24), 'AWS');
  assert.equal(v.register('b'.repeat(24), 'AWS'), null, 'seam exhausts the ladder');
  assert.throws(() => maskOpenAIRequest({ model: 'm', messages: [], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { [AWS]: { type: 'string' } } } } }] }, v, cfg, []), /secret placeholder registration failed/);
});
