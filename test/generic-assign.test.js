import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { findSpans, maskText, restoreText } from '../src/detect.js';
import { maskOpenAIRequest } from '../src/mask.js';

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
