import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { findSpans, maskText, restoreText } from '../src/detect.js';
import { maskOpenAIRequest, maskAnthropicRequest, restoreOpenAIResponse, restoreAnthropicResponse } from '../src/mask.js';

const cfg = { allowlist: [] };
const ASSIGN_PH = /\[\[GUARD_GENERIC_ASSIGN_[0-9a-f]+\]\]/;

// G1: `_` is a word char, so the leading \b skipped .env-style names (DB_PASSWORD=, MY_API_KEY=).
test('G1: .env-style assignments are masked', () => {
  for (const line of [
    'DB_PASSWORD=CanaryDbPassw0rd',
    'MY_API_KEY=CanaryApiKey019283',
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI',
    'MY_APP_SECRET=CanaryAppSecret42',
    'my_token=CanaryToken00001',
  ]) {
    const v = new Vault();
    const value = line.slice(line.indexOf('=') + 1);
    const spans = findSpans(line, v, cfg);
    assert.deepEqual(spans.map(s => [s.type, s.value]), [['GENERIC_ASSIGN', value]], line);
    const masked = maskText(line, v, cfg);
    assert.match(masked, ASSIGN_PH, line);
    assert.ok(!masked.includes(value), line);
    assert.equal(restoreText(masked, v), line);
  }
});

test('G1: plain, dashed and quoted assignment forms keep masking', () => {
  for (const [line, value] of [
    ['PASSWORD=CanaryPassw0rd', 'CanaryPassw0rd'],
    ['password=CanaryPassw0rd', 'CanaryPassw0rd'],
    ['x-password=CanaryPassw0rd', 'CanaryPassw0rd'],
    ['api_key = "CanaryPassw0rd"', 'CanaryPassw0rd'],
  ]) {
    const spans = findSpans(line, new Vault(), cfg);
    assert.deepEqual(spans.map(s => [s.type, s.value]), [['GENERIC_ASSIGN', value]], line);
  }
});

test('G1: a keyword glued to a letter is not an assignment', () => {
  const v = new Vault();
  assert.deepEqual(findSpans('mytoken=abcdefgh', v, cfg), []);
  assert.equal(maskText('mytoken=abcdefgh', v, cfg), 'mytoken=abcdefgh');
});

// G5: a GENERIC_ASSIGN hit on code is a false positive; masking it inline is enough, but registering it
// globally rewrites that fragment in every later request.
test('G5: a code-like assignment value is masked inline only', () => {
  const v = new Vault();
  const src = "const token = randomBytes(32).toString('hex')";
  const masked = maskText(src, v, cfg);
  assert.match(masked, ASSIGN_PH);
  assert.ok(!masked.includes('randomBytes(32).toString'));
  assert.equal(v.exactSpans('randomBytes(32).toString').length, 0, 'not in the global matcher');
  assert.equal(v.exactSpans('x randomBytes(32).toString y').length, 0, 'nor anywhere else');
  assert.equal(restoreText(masked, v), src);
});

test('G5: a plain secret assignment stays globally matched and restores', () => {
  const v = new Vault();
  const src = 'password=CanaryPassw0rd';
  const masked = maskText(src, v, cfg);
  assert.match(masked, ASSIGN_PH);
  assert.equal(v.exactSpans('login with CanaryPassw0rd now').length, 1, 'global matcher keeps it');
  const later = maskText('use CanaryPassw0rd again', v, cfg);
  assert.ok(!later.includes('CanaryPassw0rd'), 'later text is masked too');
  assert.equal(restoreText(later, v), 'use CanaryPassw0rd again');
  assert.equal(restoreText(masked, v), src);
});

test('G5: a code-like assignment in a masked json key is inline only as well', () => {
  const v = new Vault();
  const key = 'token=randomBytes(32).toString';
  const body = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { [key]: { type: 'string' } } } } }],
  };
  const masked = maskOpenAIRequest(body, v, cfg, []);
  const keys = Object.keys(masked.tools[0].function.parameters.properties);
  assert.match(keys[0], ASSIGN_PH);
  assert.equal(v.exactSpans('x randomBytes(32).toString y').length, 0);
});

// F-04: JSON-quoted keys and quoted passphrases with spaces were invisible to GENERIC_ASSIGN.
test('F-04: quoted JSON key in content and quoted passphrase in text are masked', () => {
  const v = new Vault();
  const src = '{"password": "my super secret pass"}';
  const spans = findSpans(src, v, cfg);
  assert.deepEqual(spans.map(s => [s.type, s.value]), [['GENERIC_ASSIGN', 'my super secret pass']]);
  const maskedText = maskText('PASSWORD="my super secret pass"', new Vault(), cfg);
  assert.match(maskedText, ASSIGN_PH);
  assert.ok(!maskedText.includes('my super secret pass'));
  const det = [];
  const body = { model: 'm', messages: [{ role: 'user', content: src }] };
  const masked = maskOpenAIRequest(body, new Vault(), cfg, det);
  assert.ok(!JSON.stringify(masked).includes('my super secret pass'));
  assert.match(masked.messages[0].content, ASSIGN_PH);
  assert.deepEqual(det.map(d => d.type), ['GENERIC_ASSIGN']);
});

test('F-04: quoted JSON key in OpenAI tool_calls arguments is masked and restored', () => {
  const v = new Vault();
  const args = JSON.stringify({ password: 'my super secret pass', note: 'keep me' });
  const body = { model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'save', arguments: args } }] }] };
  const det = [];
  const masked = maskOpenAIRequest(body, v, cfg, det);
  const out = masked.messages[0].tool_calls[0].function.arguments;
  assert.ok(!out.includes('my super secret pass'));
  assert.ok(!JSON.stringify(masked).includes('my super secret pass'));
  assert.equal(JSON.parse(out).note, 'keep me');
  assert.match(out, ASSIGN_PH);
  assert.ok(det.some(d => d.type === 'GENERIC_ASSIGN'));
  const restored = restoreOpenAIResponse({ choices: [{ message: { tool_calls: [{ id: 'call_1', function: { arguments: out } }] } }] }, v);
  assert.equal(JSON.parse(restored.choices[0].message.tool_calls[0].function.arguments).password, 'my super secret pass');
});

test('F-04: quoted JSON key in Anthropic tool_use.input is masked and restored', () => {
  const v = new Vault();
  const input = { password: 'my super secret pass', nested: { token: 'another long secret token' } };
  const body = { model: 'm', max_tokens: 8, messages: [{ role: 'user', content: [{ type: 'tool_use', id: 'tu_1', name: 'save', input }] }] };
  const det = [];
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const maskedRaw = JSON.stringify(masked);
  assert.ok(!maskedRaw.includes('my super secret pass'));
  assert.ok(!maskedRaw.includes('another long secret token'));
  assert.match(masked.messages[0].content[0].input.password, ASSIGN_PH);
  assert.match(masked.messages[0].content[0].input.nested.token, ASSIGN_PH);
  assert.ok(det.filter(d => d.type === 'GENERIC_ASSIGN').length >= 2);
  const restored = restoreAnthropicResponse({ content: [{ type: 'tool_use', id: 'tu_1', name: 'save', input: masked.messages[0].content[0].input }] }, v);
  assert.deepEqual(restored.content[0].input, input);
});

test('F-04: quoted prose and short quoted values stay untouched', () => {
  const v = new Vault();
  assert.deepEqual(findSpans('The password: use a passphrase manager when possible', v, cfg), []);
  assert.deepEqual(findSpans('password is "not an assignment" here', v, cfg), []);
  assert.deepEqual(findSpans('password="short"', v, cfg), []);
});

test('G5: a quoted code-like value stays inline only', () => {
  const v = new Vault();
  const src = 'token = "' + 'process.' + 'env.AUTH_TOKEN' + '"';
  const masked = maskText(src, v, cfg);
  assert.match(masked, ASSIGN_PH);
  assert.equal(v.exactSpans('x process.env.AUTH_TOKEN y').length, 0);
  assert.equal(restoreText(masked, v), src);
});

test('F-04: metadata.password is masked in OpenAI metadata without dropping full metadata masking', () => {
  const v = new Vault();
  const det = [];
  const aws = 'AKIA' + 'IOSFADME7EXAMPLE';
  const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }], metadata: { password: 'my super secret pass', trace: 'key ' + aws, nested: { token: 'another long secret token' } } };
  const masked = maskOpenAIRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes('my super secret pass'));
  assert.ok(!raw.includes('another long secret token'));
  assert.ok(!raw.includes(aws));
  assert.match(masked.metadata.password, ASSIGN_PH);
  assert.match(masked.metadata.nested.token, ASSIGN_PH);
  assert.ok(det.some(d => d.type === 'GENERIC_ASSIGN'));
  const keyBody = { model: 'm', messages: [{ role: 'user', content: 'hi' }], metadata: { ['id-' + aws]: 'v' } };
  assert.ok(!JSON.stringify(maskOpenAIRequest(keyBody, new Vault(), cfg, [])).includes(aws), 'metadata key masking stays intact');
});

test('F-04: metadata.password is masked in Anthropic metadata', () => {
  const v = new Vault();
  const det = [];
  const aws = 'AKIA' + 'IOSFADME7EXAMPLE';
  const body = { model: 'm', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }], metadata: { password: 'my super secret pass', trace: 'key ' + aws } };
  const masked = maskAnthropicRequest(body, v, cfg, det);
  const raw = JSON.stringify(masked);
  assert.ok(!raw.includes('my super secret pass'));
  assert.ok(!raw.includes(aws));
  assert.match(masked.metadata.password, ASSIGN_PH);
  assert.ok(det.some(d => d.type === 'GENERIC_ASSIGN'));
});

test('F-04: short quoted value cannot cross its delimiter into later quoted text', () => {
  const v = new Vault();
  assert.deepEqual(findSpans('password: "short" example "quoted text"', v, cfg), []);
  assert.deepEqual(findSpans("password: 'short' example 'quoted text'", v, cfg), []);
  const single = maskText("PASSWORD='my super secret pass'", new Vault(), cfg);
  assert.match(single, ASSIGN_PH);
  assert.ok(!single.includes('my super secret pass'));
});
