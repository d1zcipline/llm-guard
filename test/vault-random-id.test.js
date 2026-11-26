import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault, PLACEHOLDER_RE } from '../src/vault.js';
import { maskText, restoreText } from '../src/detect.js';

// Canary values are fabricated, not real credentials; assembled by concatenation on purpose.
const cfg = { allowlist: [] };
const VAL = 'sup3rs' + '3cretPass';

test('random ids: two fresh vaults give different placeholders for the same value', () => {
  const ph1 = new Vault().register(VAL, 'SECRET');
  const ph2 = new Vault().register(VAL, 'SECRET');
  assert.ok(ph1 && ph2);
  assert.notEqual(ph1, ph2);
});

test('random ids: same value in one vault keeps one placeholder', () => {
  const v = new Vault();
  const ph = v.register(VAL, 'SECRET');
  assert.equal(v.register(VAL, 'SECRET'), ph);
  assert.equal(v.byValue.size, 1);
});

test('random ids: id is not a sha256 prefix of the value', () => {
  const v = new Vault();
  const ph = v.register(VAL, 'SECRET');
  const sha = createHash('sha256').update(VAL).digest('hex');
  const id = ph.slice(ph.lastIndexOf('_') + 1, -2);
  assert.match(id, /^[0-9a-f]{8,16}$/);
  assert.notEqual(id, sha.slice(0, id.length));
});

test('random ids: placeholder matches PLACEHOLDER_RE and round-trips', () => {
  const v = new Vault();
  const ph = v.register(VAL, 'SECRET');
  assert.equal(ph.match(PLACEHOLDER_RE)?.[0], ph);
  const det = [];
  const masked = maskText('use ' + VAL + ' now', v, cfg, det);
  assert.equal(det.length, 1);
  assert.ok(masked.includes('[[GUARD_'));
  assert.ok(!masked.includes(VAL));
  assert.equal(restoreText(masked, v), 'use ' + VAL + ' now');
});

test('random ids: reload into a new vault issues fresh placeholders, old ones are dead', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-'));
  try {
    const f = join(dir, 'secrets.env');
    writeFileSync(f, 'plainkey = ' + VAL + '\n');
    const v1 = new Vault();
    assert.equal(v1.loadSecretFiles([f]), 1);
    const ph1 = v1.byValue.get(VAL);
    const v2 = new Vault();
    assert.equal(v2.loadSecretFiles([f]), 1);
    const ph2 = v2.byValue.get(VAL);
    assert.notEqual(ph1, ph2);
    assert.equal(v2.restore(ph1), undefined);
    assert.equal(v2.restore(ph2), VAL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('random ids: distinct values keep stable distinct placeholders', () => {
  const v = new Vault();
  const a = 'alpha' + '-canary-1';
  const b = 'bravo' + '-canary-2';
  const phA = v.register(a, 'SECRET');
  const phB = v.register(b, 'SECRET');
  assert.notEqual(phA, phB);
  assert.equal(v.register(a, 'SECRET'), phA);
  assert.equal(v.register(b, 'SECRET'), phB);
  assert.equal(v.restore(phA), a);
  assert.equal(v.restore(phB), b);
  assert.equal(restoreText(maskText('a ' + a + ' b ' + b, v, cfg), v), 'a ' + a + ' b ' + b);
});
