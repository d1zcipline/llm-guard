import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault, PLACEHOLDER_RE } from '../src/vault.js';
import { findSpans, maskText, restoreText, filterOverlaps } from '../src/detect.js';

// Canary values are fabricated, not real credentials; assembled by concatenation on purpose.
const cfg = { allowlist: [] };
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const ZWSP = '\u200B';

test('H-3: EMAIL gate keeps crafted no-@ input fast and clean, email still detected', () => {
  const crafted = 'a.'.repeat(15000);
  const t0 = process.hrtime.bigint();
  const spans = findSpans(crafted, new Vault(), cfg);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(spans.length, 0);
  assert.ok(ms < 500, `expected < 500 ms, got ${ms}`);
  assert.deepEqual(findSpans('mail ' + 'alice@' + 'example.com ok', new Vault(), cfg).map(s => s.type), ['EMAIL']);
});

test('H-3: gated rules CONNSTRING and JWT keep detecting', () => {
  const jwt = 'eyJ' + 'A'.repeat(12) + '.' + 'B'.repeat(12) + '.' + 'C'.repeat(6);
  assert.deepEqual(findSpans('bearer ' + jwt, new Vault(), cfg).map(s => s.type), ['JWT']);
  const cs = 'postgres://' + 'admin:' + 'sup3rs' + '3cretPass' + '@db.example.com:5432/app';
  assert.deepEqual(findSpans('url ' + cs, new Vault(), cfg).map(s => s.type), ['CONNSTRING']);
});

test('M-4: zero-width char inside a key is detected, original bytes preserved', () => {
  const v = new Vault();
  const withZwsp = 'AK' + ZWSP + 'IA' + 'IOSFODNN7' + 'EXAMPLE';
  const spans = findSpans(withZwsp, v, cfg);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].type, 'AWS');
  assert.equal(spans[0].value, withZwsp);
  const det = [];
  const masked = maskText('key ' + withZwsp + ' end', v, cfg, det);
  assert.equal(det.length, 1);
  assert.ok(masked.includes('[[GUARD_AWS_'));
  assert.ok(!masked.includes('IOSFODNN7'));
  assert.equal(restoreText(masked, v), 'key ' + withZwsp + ' end');
});

test('M-4: fullwidth key is detected and round-trips byte-exact', () => {
  const v = new Vault();
  const fw = 'ＡＫＩＡ' + 'IOSFODNN7' + 'EXAMPLE';
  const spans = findSpans(fw, v, cfg);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].type, 'AWS');
  assert.equal(spans[0].value, fw);
  const masked = maskText(fw, v, cfg);
  assert.ok(masked.startsWith('[[GUARD_AWS_'));
  assert.equal(restoreText(masked, v), fw);
});

test('M-4: ASCII and fullwidth canaries detected together', () => {
  const fw = 'ＡＫＩＡ' + 'IOSFODNN7' + 'EXAMPLE';
  const spans = findSpans('a ' + AWS + ' b ' + fw + ' c', new Vault(), cfg);
  assert.deepEqual(spans.map(s => s.type), ['AWS', 'AWS']);
  assert.deepEqual(spans.map(s => s.value), [AWS, fw]);
});

test('M-4: fast path — plain ASCII text is scanned as-is', () => {
  const v = new Vault();
  v.register(AWS, 'SECRET');
  const spans = findSpans('use ' + AWS + ' now', v, cfg);
  assert.deepEqual(spans.map(s => s.type), ['SECRET']);
});

test('M-3: allowlist regex entries are cached by source and keep semantics', () => {
  assert.deepEqual(findSpans('key ' + AWS + ' here', new Vault(), { allowlist: [{ regex: 'IOSFODNN7' }] }).map(s => s.type), []);
  // same source string via a different config object hits the cache and still suppresses
  assert.deepEqual(findSpans('key ' + AWS + ' here', new Vault(), { allowlist: [{ regex: 'IOSFODNN7' }, { regex: 'IOSFODNN7' }] }).map(s => s.type), []);
  assert.deepEqual(findSpans('key ' + AWS + ' here', new Vault(), { allowlist: [{ regex: 'nothing-matches-this' }] }).map(s => s.type), ['AWS']);
});

function naiveAccept(spans) {
  const filtered = [...spans].sort((a, b) => (a.priority - b.priority) || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const accepted = [];
  for (const s of filtered) {
    if (!accepted.some(a => s.start < a.end && a.start < s.end)) accepted.push(s);
  }
  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

let seed = 0x2f6e2b1;
function rand(n) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; }
const byPriority = (a, b) => (a.priority - b.priority) || (b.end - b.start) - (a.end - a.start) || a.start - b.start;

test('M-12: overlap filter matches naive implementation on random span sets', () => {
  for (let round = 0; round < 300; round++) {
    const spans = [];
    const count = 1 + rand(40);
    for (let i = 0; i < count; i++) {
      const start = rand(80);
      const len = 1 + rand(15);
      spans.push({ start, end: start + len, value: 'v' + i, type: 'T', priority: rand(4) });
    }
    assert.deepEqual(filterOverlaps([...spans].sort(byPriority)), naiveAccept(spans));
  }
});

test('M-12: 5000 spans filter in < 200 ms', () => {
  const spans = [];
  for (let i = 0; i < 5000; i++) {
    const start = rand(100000);
    spans.push({ start, end: start + 1 + rand(10), value: 'v' + i, type: 'T', priority: rand(4) });
  }
  const t0 = process.hrtime.bigint();
  const accepted = filterOverlaps(spans.sort(byPriority));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 200, `expected < 200 ms, got ${ms}`);
  assert.ok(accepted.length > 0);
});

test('M-5: exactSpans equals naive indexOf scan (occurrences and types)', () => {
  const v = new Vault();
  const values = ['aa', 'ab', 'bc', 'needle' + '-01', 'needle' + '-012', 'x', 'late' + '-comer'];
  for (const value of values) v.register(value, 'SECRET');
  const text = 'aa bc abcd needle-012 x aaax aa ab late-comer';
  const naive = [];
  for (const [value, ph] of v.byValue) {
    const type = v.byPlaceholder.get(ph).type;
    let i = text.indexOf(value);
    while (i !== -1) { naive.push({ start: i, end: i + value.length, type, value }); i = text.indexOf(value, i + value.length); }
  }
  const byStart = (a, b) => a.start - b.start || a.end - b.end;
  naive.sort(byStart);
  const got = v.exactSpans(text);
  got.sort(byStart);
  assert.deepEqual(got, naive);
});

test('M-5: automaton rebuilds after register (dirty flag)', () => {
  const v = new Vault();
  const first = 'early' + '-canary';
  v.register(first, 'SECRET');
  assert.equal(v.exactSpans('xx' + first + 'xx').length, 1);
  const second = 'later' + '-canary';
  v.register(second, 'SECRET');
  const spans = v.exactSpans('xx' + first + ' yy ' + second + ' zz');
  assert.equal(spans.length, 2);
  assert.deepEqual(spans.map(s => s.value).sort(), [first, second].sort());
});

test('M-5: astral (surrogate pair) value in vault is found and round-trips', () => {
  const v = new Vault();
  const val = 'key-' + String.fromCodePoint(0x1F511) + '-' + String.fromCodePoint(0x1F510) + '-canary';
  v.register(val, 'SECRET');
  const text = 'xx ' + val + ' yy';
  assert.equal(v.exactSpans(text).length, 1);
  const spans = findSpans(text, v, cfg);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].type, 'SECRET');
  assert.equal(spans[0].value, val);
  assert.equal(spans[0].end - spans[0].start, val.length);
  const det = [];
  const masked = maskText(text, v, cfg, det);
  assert.equal(det.length, 1);
  assert.ok(!masked.includes(val));
  assert.equal(restoreText(masked, v), text);
});

test('M-5: 500 vault values in 200 KB text, findSpans < 200 ms', () => {
  const v = new Vault();
  const values = [];
  for (let i = 0; i < 500; i++) {
    const value = 'canary-' + String(i).padStart(4, '0') + '-x';
    values.push(value);
    v.register(value, 'SECRET');
  }
  const parts = [];
  let total = 0;
  for (let i = 0; total < 200 * 1024; i++) {
    const part = i % 6 === 0 ? values[i % values.length] : 'filler words here ';
    parts.push(part);
    total += part.length;
  }
  const text = parts.join('');
  const t0 = process.hrtime.bigint();
  const spans = findSpans(text, v, cfg);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 200, `expected < 200 ms, got ${ms}`);
  assert.ok(spans.length > 1000);
  assert.ok(spans.every(s => s.type === 'SECRET' && s.value.startsWith('canary-')));
});

test('M-13: register lengthens id on 8-hex placeholder collision, both restore', () => {
  // ids are random now: force the ladder deterministically through the _newId seam
  const ids = ['deadbee0', 'deadbee0', 'deadbeef01'];
  class Seeded extends Vault {
    _newId(len) { return ids.shift().slice(0, len); }
  }
  const v = new Seeded();
  const a = 'alpha' + '-canary-1';
  const b = 'bravo' + '-canary-2';
  const phA = v.register(a, 'SECRET');
  assert.equal(phA, '[[GUARD' + '_SECRET' + '_deadbee0]]');
  const phB = v.register(b, 'SECRET'); // same 8-hex id again: occupied, ladder moves to 10
  assert.notEqual(phB, phA);
  assert.equal(phB, '[[GUARD' + '_SECRET' + '_deadbeef01]]');
  assert.ok(/^\[\[GUARD_SECRET_[0-9a-f]{10,16}\]\]$/.test(phB));
  assert.equal(phB.match(PLACEHOLDER_RE)?.[0], phB);
  assert.equal(v.restore(phA), a);
  assert.equal(v.restore(phB), b);
  assert.equal(v.register(a, 'SECRET'), phA);
  assert.equal(v.register(b, 'SECRET'), phB);
});

test('M-10: unreadable secretFile yields 0 registered and one loadWarning', () => {
  const v = new Vault();
  const missing = join(tmpdir(), 'llm-guard-missing-' + process.pid + '-' + Date.now());
  assert.equal(v.loadSecretFiles([missing]), 0);
  assert.equal(v.size, 0);
  assert.equal(v.loadWarnings.length, 1);
  assert.equal(v.loadWarnings[0].file, missing);
  assert.ok(v.loadWarnings[0].reason.length > 0);
});

test('M-10: readable secretFile still registers and keeps warnings empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-'));
  try {
    const f = join(dir, 'secrets.env');
    writeFileSync(f, '# comment\nplainkey = ' + 'sup3rs' + '3cretPass\n');
    const v = new Vault();
    assert.equal(v.loadSecretFiles([f]), 1);
    assert.deepEqual(v.loadWarnings, []);
    const det = [];
    const masked = maskText('use ' + 'sup3rs' + '3cretPass now', v, cfg, det);
    assert.equal(det.length, 1);
    assert.ok(masked.includes('[[GUARD_SECRET_'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('A-1: short connstring password is inline only, not a global secret', () => {
  const v = new Vault();
  const c = String.fromCharCode(90);
  const src = 'redis://user:' + c + '@host/db';
  const masked = maskText(src, v, cfg);
  assert.ok(!masked.includes(':' + c + '@'));
  assert.equal(v.size, 1);
  assert.equal(restoreText(masked, v), src);
  assert.equal(maskText('a ' + c + ' b', v, cfg), 'a ' + c + ' b');
});

test('A-2: EMAIL scans linear on dotted input ending in @', () => {
  const dotted = ('a.'.repeat(15000) + '@');
  const t0 = process.hrtime.bigint();
  const spans = findSpans(dotted, new Vault(), cfg);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(spans.length, 0);
  assert.ok(ms < 200, 'expected < 200 ms, got ' + ms);
  assert.deepEqual(findSpans('mail alice@example.com ok', new Vault(), cfg).map(s => s.type), ['EMAIL']);
});

test('A-3: BEGIN flood without END is linear and a normal PEM still round-trips', () => {
  const marker = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const flood = marker.repeat(Math.ceil(256 * 1024 / marker.length));
  const t0 = process.hrtime.bigint();
  const spans = findSpans(flood, new Vault(), cfg);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 200, 'expected < 200 ms, got ' + ms);
  assert.ok(spans.length > 0);
  const pem = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ') + '\n' + 'MIIBOgIBAAJBAK'.repeat(40) + '\n' + ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const v = new Vault();
  const det = [];
  const masked = maskText('k ' + pem + ' e', v, cfg, det);
  assert.equal(det.length, 1);
  assert.equal(det[0].type, 'PRIVATE_KEY');
  assert.ok(!masked.includes('MIIBOgIBAAJBAK'));
  assert.equal(restoreText(masked, v), 'k ' + pem + ' e');
});

test('A-4: 8M harsh body under 256M hep does not OOM', () => {
  const detectUrl = new URL('../src/detect.js', import.meta.url).href;
  const vaultUrl = new URL('../src/vault.js', import.meta.url).href;
  const script = [
    'import { findSpans } from ' + JSON.stringify(detectUrl) + ';',
    'import { Vault } from ' + JSON.stringify(vaultUrl) + ';',
    'const text = String.fromCodePoint(0xFF21) + String.fromCodePoint(0xFDFA).repeat(8 * 1024 * 1024);',
    'const t0 = Date.now();',
    'findSpans(text, new Vault(), { allowlist: [] });',
    'console.log(Date.now() - t0);'
  ].join('\n');
  const r = spawnSync(process.execPath, ['--max-old-space-size=256', '--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const ms = Number(r.stdout.trim());
  assert.ok(ms < 5000, 'expected < 5000 ms, got ' + ms);
});

test('B-1: delta scan matches naive indexOf on random sets', () => {
  let seed = 7;
  const nr = n => { seed = (seed * 1103515245 + 12345) & 2147483647; return seed % n; };
  const alph = 'abcd';
  for (let round = 0; round < 40; round++) {
    const v = new Vault();
    const n = 1 + nr(100);
    const values = [];
    for (let i = 0; i < n; i++) {
      let val = '';
      const len = 1 + nr(4);
      for (let j = 0; j < len; j++) val += alph[nr(alph.length)];
      values.push(val);
    }
    let text = '';
    for (let i = 0; i < 120; i++) text += alph[nr(alph.length)];
    for (const val of values) {
      v.register(val, 'SECRET');
      if (nr(2)) v.exactSpans(text);
    }
    const naive = [];
    for (const [value, ph] of v.byValue.entries()) {
      const type = v.byPlaceholder.get(ph).type;
      let i = text.indexOf(value);
      while (i !== -1) {
        naive.push([i, i + value.length, value, type].join('|'));
        i = text.indexOf(value, i + value.length);
      }
    }
    const got = v.exactSpans(text).map(s => [s.start, s.end, s.value, s.type].join('|'));
    naive.sort();
    got.sort();
    assert.deepEqual(got, naive);
  }
});

test('B-1: 2000 messages with unique secrets finish well under the old rebuild cost', () => {
  const v = new Vault();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 2000; i++) {
    maskText('password=canary' + String(i).padStart(8, '0') + 'Xy9', v, cfg);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 500, 'expected < 500 ms, got ' + ms);
});

test('B-2: inline comment is stripped from a secretFile value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-'));
  try {
    const f = join(dir, 'secrets.env');
    writeFileSync(f, 'KEY = ' + 'sup3rs' + '3cretPass' + ' # prod\n');
    const v = new Vault();
    assert.equal(v.loadSecretFiles([f]), 1);
    assert.ok(v.byValue.has('sup3rs' + '3cretPass'));
    assert.equal(v.loadWarnings.length, 1);
    assert.equal(v.loadWarnings[0].skippedComment, 1);
    assert.equal(v.loadWarnings[0].skippedShort, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('B-2: short comment-suffixed secretFile value warns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-'));
  try {
    const f = join(dir, 'secrets.env');
    writeFileSync(f, 'KEY = shrt # prod\n');
    const v = new Vault();
    assert.equal(v.loadSecretFiles([f]), 0);
    assert.equal(v.size, 0);
    assert.equal(v.loadWarnings.length, 1);
    assert.equal(v.loadWarnings[0].skippedShort, 1);
    assert.equal(v.loadWarnings[0].skippedComment, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('B-3: placeholder in client text is not re-registered as a secret, restore still works', () => {
  const v = new Vault();
  const secret = 'sup3rs3cretPass';
  const first = maskText('password=' + secret, v, cfg);
  const ph = v.byValue.get(secret);
  assert.ok(first.includes(ph));
  const before = v.size;
  const again = maskText('password=' + ph, v, cfg);
  assert.equal(v.size, before);
  assert.equal(again, 'password=' + ph);
  assert.equal(restoreText(again, v), 'password=' + secret);
});

test('C-10: invalid allowlist regex fails closed', () => {
  assert.throws(() => findSpans('key ' + AWS, new Vault(), { allowlist: [{}] }), /allowlist/);
  assert.throws(() => findSpans('key ' + AWS, new Vault(), { allowlist: [{ regex: 7 }] }), /allowlist/);
});
