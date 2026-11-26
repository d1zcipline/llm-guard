import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse, restoreAnthropicResponse } from '../src/mask.js';

const cfg = { allowlist: [] };
const AWS = 'AKIACANARY0000000000';
const PWD = 'CanaryPassw0rd!secret';

test('openai request masked in content, parts and tool_calls arguments', () => {
  const v = new Vault(); const det = [];
  const body = { messages: [
    { role: 'system', content: 'password=' + PWD },
    { role: 'user', content: [{ type: 'text', text: 'key ' + AWS }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo ' + AWS }) } }] },
    { role: 'tool', tool_call_id: 't1', content: 'result ' + AWS },
  ] };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS));
  assert.ok(!raw.includes(PWD));
  assert.ok(raw.includes('data:image/png;base64,AAAA'));
  assert.equal(det.length, 4);
  const args = JSON.parse(masked.messages[2].tool_calls[0].function.arguments);
  assert.ok(args.command.includes('[[GUARD_AWS_'));
});

test('openai response restored incl reasoning and arguments with tricky chars', () => {
  const v = new Vault();
  const tricky = 'quote"and\\slash';
  v.register(tricky, 'SECRET');
  const ph = v.byValue.get(tricky);
  const body = { choices: [{ message: { role: 'assistant', content: 'see ' + ph, reasoning_content: 'think ' + ph, tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: ph }) } }] } }] };
  const restored = restoreOpenAIResponse(body, v);
  const m = restored.choices[0].message;
  assert.equal(m.content, 'see ' + tricky);
  assert.equal(m.reasoning_content, 'think ' + tricky);
  assert.equal(JSON.parse(m.tool_calls[0].function.arguments).command, tricky);
});

test('anthropic request masked in system, blocks, tool_use.input, tool_result', () => {
  const v = new Vault(); const det = [];
  const body = {
    system: [{ type: 'text', text: 'password=' + PWD }],
    messages: [
      { role: 'user', content: 'key ' + AWS },
      { role: 'assistant', content: [{ type: 'text', text: 'ok ' + AWS }, { type: 'tool_use', id: 'tu1', name: 'bash', input: { command: 'echo ' + AWS, nested: { pwd: PWD } } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'out ' + AWS }] }] },
    ],
  };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS));
  assert.ok(!raw.includes(PWD));
  assert.equal(det.length, 6);
});

test('anthropic response restored in text blocks and tool_use.input', () => {
  const v = new Vault();
  v.register(AWS, 'AWS');
  const ph = v.byValue.get(AWS);
  const body = { content: [{ type: 'text', text: 'got ' + ph }, { type: 'tool_use', id: 'tu1', name: 'bash', input: { command: ph } }] };
  const restored = restoreAnthropicResponse(body, v);
  assert.equal(restored.content[0].text, 'got ' + AWS);
  assert.equal(restored.content[1].input.command, AWS);
});

test('unknown placeholder passes through unchanged', () => {
  const v = new Vault();
  const body = { choices: [{ message: { content: '[[GUARD_SECRET_00000000]]' } }] };
  assert.equal(restoreOpenAIResponse(body, v).choices[0].message.content, '[[GUARD_SECRET_00000000]]');
});