import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { findSpans, maskText, restoreText } from '../src/detect.js';

const cfg = { allowlist: [] };
const types = (text, vault = new Vault()) => findSpans(text, vault, cfg).map(s => s.type);

test('rules detect each secret type', () => {
  assert.deepEqual(types('key AKIACANARY0000000000 here'), ['AWS']);
  assert.deepEqual(types('sk-proj-CANARY000000000000000000000000'), ['OPENAI']);
  assert.deepEqual(types('sk-ant-CANARY000000000000000000000000'), ['ANTHROPIC']);
  assert.deepEqual(types('ghp_CANARY000000000000000000000000000000'), ['GITHUB']);
  assert.deepEqual(types('glpat-CANARY00000000000000'), ['GITLAB']);
  assert.deepEqual(types('xoxb-CANARY0000000000'), ['SLACK']);
  assert.deepEqual(types('sk_live_CANARY0000000000000000'), ['STRIPE']);
  assert.deepEqual(types('AIzaCANARY' + '0'.repeat(29)), ['GOOGLE']);
  assert.deepEqual(types('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.CANARYsignature000'), ['JWT']);
  assert.deepEqual(types('password=SuperSecret123'), ['GENERIC_ASSIGN']);
  assert.deepEqual(types('postgres://admin:SuperSecret123@db.example.com:5432/app'), ['CONNSTRING']);
  assert.deepEqual(types('mail canary@example.com ok'), ['EMAIL']);
  assert.deepEqual(types('call +7 (912) 345-67-89 now'), ['PHONE']);
  assert.deepEqual(types('card 4111 1111 1111 1111 ok'), ['CARD']);
  assert.deepEqual(types('-----BEGIN RSA PRIVATE KEY-----\nMIICANARY\n-----END RSA PRIVATE KEY-----'), ['PRIVATE_KEY']);
});

test('card requires Luhn', () => {
  assert.deepEqual(types('card 4111 1111 1111 1112 ok'), []);
});

test('vault exact match and deterministic placeholder', () => {
  const v = new Vault();
  const ph = v.register('my-super-canary-password', 'SECRET');
  assert.equal(v.register('my-super-canary-password', 'SECRET'), ph);
  const spans = findSpans('use my-super-canary-password please', v, cfg);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].type, 'SECRET');
  const masked = maskText('use my-super-canary-password please', v, cfg);
  assert.ok(masked.includes(ph));
  assert.ok(!masked.includes('my-super-canary-password'));
  assert.equal(restoreText(masked, v), 'use my-super-canary-password please');
});

test('entropy catches format-less token, skips git sha and base64 image', () => {
  assert.deepEqual(findSpans('token aB3xY9zQwErT7uIoP2sDfG end', new Vault(), { allowlist: [], enableEntropy: true }).map(s => s.type), ['ENTROPY']);
  assert.deepEqual(types('commit ' + 'deadbeef'.repeat(5)), []);
  assert.deepEqual(types('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ'), []);
});

test('allowlist suppresses spans', () => {
  const c = { allowlist: ['CANARY'] };
  assert.deepEqual(findSpans('AKIACANARY0000000000', new Vault(), c), []);
});

test('maskText round-trip with multiple secrets and JSON-escape restore', () => {
  const v = new Vault();
  const det = [];
  const src = 'aws AKIACANARY0000000000 and password=SuperSecret123 mail canary@example.com';
  const masked = maskText(src, v, cfg, det);
  assert.equal(det.length, 3);
  assert.ok(!masked.includes('AKIACANARY0000000000'));
  assert.equal(restoreText(masked, v), src);
  const tricky = 'quote"and\\slash';
  v.register(tricky, 'SECRET');
  const ph = v.byValue.get(tricky);
  const escaped = restoreText(ph, v, { jsonEscape: true });
  assert.equal(JSON.parse('"' + escaped + '"'), tricky);
});