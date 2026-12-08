import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vault } from '../src/vault.js';
import { findSpans } from '../src/detect.js';

// Audit G4: entropy detection must catch opaque credentials without masking ordinary URLs and
// path fragments, which is why a '/'-heavy token needs a real base64 sigil (+/=) to qualify.
const cfg = { allowlist: [], enableEntropy: true };
const entropy = (text, c = cfg) => findSpans(text, new Vault(), c).filter(s => s.type === 'ENTROPY');

test('G4: URL and path fragments are not treated as entropy', () => {
  assert.deepEqual(entropy('see https://github.com/1aboveio/pi-better-harness/tree/main/packages'),
    []);
  assert.deepEqual(entropy('/docs/adr/0009-guarded-and-trusted-subagent-boundaries.md'), []);
  assert.deepEqual(entropy('com/1aboveio/pi-better-harness/main/docs/image'), []);
  // Mixed case + digits in a path used to bypass the pathLike guard: a path is a path, not a secret.
  assert.deepEqual(entropy('see /Example/Path/2024/ArticleName'), []);
});

test('G4: padded base64 still qualifies', () => {
  assert.equal(entropy('token aB3xY9zQwErT7uIoP2sDfGh5K1=').length, 1);
});

test('G4: base64url without slashes still qualifies', () => {
  assert.equal(entropy('value aB3xY9zQwErT7uIoP2sDfGh5K1Lm9-_').length, 1);
});

test('G4: mixed-case opaque token without sigils keeps qualifying (regression)', () => {
  assert.equal(entropy('token aB3xY9zQwErT7uIoP2sDfG').length, 1);
});

test('G4: allowlist suppresses npm integrity hashes', () => {
  const c = { allowlist: ['sha512-'], enableEntropy: true };
  assert.deepEqual(entropy('"integrity": "sha512-vg1+m19Crrq4dVZ2Q6Zs/ydeyE2s9vEN0cAkFQlH7Gz2Z6t1Qm', c), []);
});
