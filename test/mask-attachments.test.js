import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { maskOpenAIRequest, maskAnthropicRequest } from '../src/mask.js';

// Audit G2: text attachments were forwarded verbatim, so a base64-encoded .env or key file
// reached the provider unscanned. Textual media types are decoded, masked and re-encoded;
// binary payloads stay opaque.
const cfg = { allowlist: [] };
const AWS = 'AKIA' + 'IOSFADME7EXAMPLE';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const placeholder = /\[\[GUARD_[A-Z_]+_[0-9a-f]+\]\]/;
const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const unb64 = s => Buffer.from(s, 'base64').toString('utf8');

function anthropicDocument(mediaType, text) {
  return {
    model: 'm',
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: mediaType, data: b64(text) } },
    ] }],
  };
}

test('G2: base64 text/plain document is decoded, masked and re-encoded', () => {
  const body = anthropicDocument('text/plain', 'AWS_ACCESS_KEY_ID=' + AWS + '\nsecret line\n');
  const det = [];
  const masked = maskAnthropicRequest(body, new Vault(), cfg, det);
  const data = masked.messages[0].content[0].source.data;
  assert.ok(!JSON.stringify(masked).includes(AWS), 'canary must not reach upstream');
  assert.equal(unb64(data).includes('AWS_ACCESS_KEY_ID=[[GUARD_AWS_'), true, 'decoded payload carries the placeholder');
  assert.deepEqual(det.map(d => d.type), ['AWS']);
});

test('G2: base64 application/json document is masked too', () => {
  const body = anthropicDocument('application/json', JSON.stringify({ token: JWT }));
  const masked = maskAnthropicRequest(body, new Vault(), cfg, []);
  assert.ok(!JSON.stringify(masked).includes(JWT));
  assert.match(unb64(masked.messages[0].content[0].source.data), placeholder);
});

test('G2: image base64 documents stay opaque', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const body = anthropicDocument('image/png', 'AKIA' + 'IOSFADME7EXAMPLE inside image bytes');
  body.messages[0].content[0].source.data = png;
  const masked = maskAnthropicRequest(body, new Vault(), cfg, []);
  assert.equal(masked.messages[0].content[0].source.data, png);
});

test('G2: non-UTF-8 payload declared text/plain stays opaque', () => {
  const raw = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x42]).toString('base64');
  const body = anthropicDocument('text/plain', 'unused');
  body.messages[0].content[0].source.data = raw;
  const masked = maskAnthropicRequest(body, new Vault(), cfg, []);
  assert.equal(masked.messages[0].content[0].source.data, raw);
});

test('G2: openai data: URL with a textual media type is masked', () => {
  const body = {
    model: 'm',
    messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'data:text/plain;base64,' + b64('key=' + AWS) } },
    ] }],
  };
  const masked = maskOpenAIRequest(body, new Vault(), cfg, []);
  const url = masked.messages[0].content[0].image_url.url;
  assert.ok(!JSON.stringify(masked).includes(AWS));
  assert.match(unb64(url.split(',')[1]), placeholder);
});

test('G2: openai data: URL with an image media type stays opaque', () => {
  const url = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const body = { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] };
  const masked = maskOpenAIRequest(body, new Vault(), cfg, []);
  assert.equal(masked.messages[0].content[0].image_url.url, url);
});
