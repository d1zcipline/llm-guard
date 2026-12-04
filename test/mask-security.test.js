import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse } from '../src/mask.js';

// Audit S2/S3: token-shaped secrets must not survive in protocol slots or tool-argument keys.
const cfg = { allowlist: [] };
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const placeholder = /\[\[GUARD_[A-Z_]+_[0-9a-f]+\]\]/;

test('S2: secret-shaped values in openai protocol slots are masked', () => {
  const v = new Vault();
  const masked = maskOpenAIRequest({
    model: 'm',
    messages: [{ role: AWS, content: [{ type: AWS, text: 'hello' }] }],
  }, v, cfg, []);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS), 'protocol canary must not reach upstream');
  assert.match(masked.messages[0].role, placeholder);
  assert.match(masked.messages[0].content[0].type, placeholder);
  assert.equal(masked.messages[0].content[0].text, 'hello');
});

test('S2: valid protocol values and a poisoned vault still survive', () => {
  const v = new Vault();
  v.register('assistant', 'SECRET');
  v.register('text', 'SECRET');
  const masked = maskOpenAIRequest({
    model: 'm',
    service_tier: 'priority',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }],
  }, v, cfg, []);
  assert.equal(masked.messages[0].role, 'assistant');
  assert.equal(masked.messages[0].content[0].type, 'text');
  assert.equal(masked.service_tier, 'priority');
});

test('S2: secret-shaped values in anthropic protocol slots are masked', () => {
  const v = new Vault();
  const masked = maskAnthropicRequest({
    model: 'claude',
    messages: [{ role: AWS, content: [{ type: AWS, text: 'hi' }] }],
  }, v, cfg, []);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes(AWS));
  assert.match(masked.messages[0].role, placeholder);
  assert.match(masked.messages[0].content[0].type, placeholder);
});

test('S3: secret-shaped tool argument keys and values are masked and restored', () => {
  const v = new Vault();
  const args = JSON.stringify({ [AWS]: AWS, command: 'echo ' + AWS });
  const masked = maskOpenAIRequest({
    messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: args } }] }],
  }, v, cfg, []);
  const maskedArgs = masked.messages[0].tool_calls[0].function.arguments;
  assert.ok(!maskedArgs.includes(AWS), 'key and value canaries must not survive');
  const parsed = JSON.parse(maskedArgs);
  const keys = Object.keys(parsed);
  assert.match(keys[0], placeholder, 'secret-shaped key is masked');
  assert.match(parsed[keys[0]], placeholder, 'secret value is masked');
  assert.match(parsed.command, /echo \[\[GUARD_AWS_/, 'command value is masked only in place');
  const restored = restoreOpenAIResponse({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: maskedArgs } }] } }] }, v);
  const back = JSON.parse(restored.choices[0].message.tool_calls[0].function.arguments);
  assert.deepEqual(back, { [AWS]: AWS, command: 'echo ' + AWS }, 'key and value round-trip');
});