import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Vault, PLACEHOLDER_RE, PLACEHOLDER_PREFIX_RE, MIN_GLOBAL_SECRET_LEN, MIN_SECRET_FILE_LEN, MAX_VAULT_ENTRIES, SpanLimitError,
} from '../src/vault.js';
import { findSpans, maskText, restoreText, filterOverlaps } from '../src/detect.js';

// Canary values are fabricated, not real credentials; concatenation keeps scanners/tools from
// treating the test file as a credential dump.
const cfg = { allowlist: [] };
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const BEGIN_RSA = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const END_RSA = '-----END ' + 'RSA PRIVATE KEY-----';
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;

// ---------- R2-CORE-01: filterOverlaps had O(n²) middle insertions ----------

function naiveAccept(spans) {
  const filtered = [...spans].sort((a, b) => (a.priority - b.priority) || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  const accepted = [];
  for (const s of filtered) if (!accepted.some(a => s.start < a.end && a.start < s.end)) accepted.push(s);
  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

// Equal priority, different lengths and interleaved starts: the order that used to force every
// short span into the middle of the accepted array.
function interleavedSpans(n) {
  const spans = [];
  for (let i = 0; i < n / 2; i++) spans.push({ start: i * 20, end: i * 20 + 10, value: 'long', type: 'T', priority: 1 });
  for (let i = 0; i < n / 2; i++) spans.push({ start: i * 20 + 10, end: i * 20 + 19, value: 'short', type: 'T', priority: 1 });
  return spans.sort((a, b) => (a.priority - b.priority) || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
}

test('R3-CORE-01: overlap filter matches the naive reference on interleaved lengths', () => {
  for (const n of [200, 2000]) assert.deepEqual(filterOverlaps(interleavedSpans(n)), naiveAccept(interleavedSpans(n)));
});

test('R3-CORE-01: overlap filter is no longer quadratic on adversarial input', () => {
  const small = interleavedSpans(40000);
  const large = interleavedSpans(160000);
  let t0 = process.hrtime.bigint();
  const a = filterOverlaps(small);
  const smallMs = ms(t0);
  t0 = process.hrtime.bigint();
  const b = filterOverlaps(large);
  const largeMs = ms(t0);
  assert.equal(a.length, 40000);
  assert.equal(b.length, 160000);
  assert.ok(largeMs < 1500, 'expected < 1500 ms, got ' + largeMs);
  // 4x spans: linear-ish growth stays well under 10x; the splice version grew ~16x.
  assert.ok(largeMs / Math.max(smallMs, 1) < 10, 'growth ' + (largeMs / Math.max(smallMs, 1)).toFixed(1) + 'x for 4x spans');
});

test('R3-CORE-01: span-dense EMAIL text masks completely through the degraded path', () => {
  const unit = 'aa@b.co a@b.co ';
  const text = unit.repeat(Math.floor(1024 * 1024 / unit.length));
  const v = new Vault();
  const det = [];
  const t0 = process.hrtime.bigint();
  const masked = maskText(text, v, cfg, det);
  const spent = ms(t0);
  assert.ok(spent < 3000, 'expected < 3000 ms, got ' + spent);
  assert.ok(!/aa@b\.co|a@b\.co/.test(masked), 'no email token may survive masking');
  assert.ok(det.some(d => d.type === 'DETECT_LIMIT'), 'degraded masking must be visible to the audit');
  assert.equal(restoreText(masked, v), text);
  assert.throws(() => findSpans(text, new Vault(), cfg), SpanLimitError);
});

// ---------- R2-CORE-02: vault delta scan was O(delta × text) ----------

test('R3-CORE-02: big leaf with a large pending delta rebuilds instead of scanning every value', () => {
  const v = new Vault();
  for (let i = 0; i < MAX_VAULT_ENTRIES; i++) v.register('canary-' + String(i).padStart(5, '0') + '-value-x', 'SECRET');
  v.exactSpans('warmup');
  for (let i = 0; i < 500; i++) v.register('fresh-' + String(i).padStart(5, '0') + '-value-y', 'SECRET');
  assert.equal(v._delta.length, 500);
  const text = 'filler words here '.repeat(Math.ceil(4 * 1024 * 1024 / 18));
  const t0 = process.hrtime.bigint();
  v.exactSpans(text);
  const spent = ms(t0);
  assert.equal(v._delta.length, 0, 'the scan must fold the delta into the automaton');
  assert.ok(spent < 1000, 'expected < 1000 ms, got ' + spent);
});

test('R3-CORE-02: automaton rebuild keeps exactSpans equal to the naive indexOf scan', () => {
  const v = new Vault();
  const values = ['alpha-one', 'alpha-two', 'beta-one', 'beta-two', 'canary' + '-needle'];
  for (const value of values) v.register(value, 'SECRET');
  const text = ('beta-two alpha-one x canary-needle beta-one alpha-two ' + 'filler '.repeat(4000));
  // force the cost-based rebuild path with a tiny automaton and a large text
  for (const value of ['delta-a', 'delta-b']) v.register(value, 'SECRET');
  const naive = [];
  for (const [value, ph] of v.byValue) {
    const type = v.byPlaceholder.get(ph).type;
    let i = text.indexOf(value);
    while (i !== -1) { naive.push([i, i + value.length, value, type].join('|')); i = text.indexOf(value, i + value.length); }
  }
  const got = v.exactSpans(text).map(s => [s.start, s.end, s.value, s.type].join('|'));
  naive.sort();
  got.sort();
  assert.deepEqual(got, naive);
});

// ---------- R2-CORE-03 / R2-CORE-08: EMAIL windows ----------

test('R3-CORE-03: EMAIL detection stays linear on maxBodyBytes-sized input', () => {
  const text = 'a'.repeat(8 * 1024 * 1024) + '@';
  const t0 = process.hrtime.bigint();
  const spans = findSpans(text, new Vault(), cfg);
  const spent = ms(t0);
  assert.equal(spans.length, 0);
  assert.ok(spent < 800, 'expected < 800 ms, got ' + spent);
});

test('R3-CORE-03: dense @ flood stays cheap', () => {
  const text = '@'.repeat(1024 * 1024);
  const t0 = process.hrtime.bigint();
  assert.equal(findSpans(text, new Vault(), cfg).length, 0);
  assert.ok(ms(t0) < 500, 'expected < 500 ms');
});

test('R3-CORE-08: EMAIL local parts longer than 64 do not leak their prefix', () => {
  for (const n of [64, 65, 130]) {
    const v = new Vault();
    const src = 'q'.repeat(n) + '@example.com';
    const masked = maskText(src, v, cfg);
    assert.ok(!masked.startsWith('q'), 'prefix leaked for local length ' + n);
    assert.equal(restoreText(masked, v), src);
  }
});

test('R3-CORE-03: windowed EMAIL matches the reference regex on random inputs', () => {
  const ref = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}/g;
  const alphabet = 'aA0.@-_x +';
  let seed = 12345;
  const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 300; round++) {
    let text = '';
    for (let i = 0; i < 60; i++) text += alphabet[rand(alphabet.length)];
    const expected = [...text.matchAll(ref)].map(m => [m.index, m.index + m[0].length]);
    const got = findSpans(text, new Vault(), cfg).filter(s => s.type === 'EMAIL');
    for (const [start, end] of expected) {
      assert.ok(got.some(s => s.start <= start && s.end >= end), 'missed EMAIL at ' + start + '..' + end + ' in ' + JSON.stringify(text));
    }
    for (const s of got) assert.equal(restoreText(maskText(text.slice(s.start, s.end), new Vault(), cfg), new Vault()), text.slice(s.start, s.end));
  }
});

// ---------- R2-CORE-04 / R2-CORE-07: placeholder overlaps are clipped, not used to cancel spans ----------

test('R3-CORE-04: a fabricated placeholder cannot cancel masking of the secret next to it', () => {
  const secret = 'sup3r' + 'S3cretPass';
  const fake = '[[GUARD_GENERIC_ASSIGN_deadbeef]]';
  const v = new Vault();
  const masked = maskText('password=' + secret + fake, v, cfg);
  assert.ok(!masked.includes(secret));
  assert.equal(restoreText(masked, v), 'password=' + secret + fake);
  const v2 = new Vault();
  const masked2 = maskText('redis://u:' + 'hunter' + '2pass' + fake + '@db.host/db', v2, cfg);
  assert.ok(!masked2.includes('hunter' + '2pass'));
  assert.equal(restoreText(masked2, v2), 'redis://u:' + 'hunter' + '2pass' + fake + '@db.host/db');
});

test('R3-CORE-04: a known placeholder clips the span instead of dropping the secret half', () => {
  const v = new Vault();
  const real = v.register(AWS, 'AWS');
  const secret = 'sup3r' + 'S3cretPass';
  const src = 'password=' + secret + real;
  const masked = maskText(src, v, cfg);
  assert.ok(!masked.includes(secret));
  assert.ok(masked.includes(real), 'the client placeholder must pass through untouched');
  // the client placeholder itself restores to its value, so the round-trip is over the raw secret
  assert.equal(restoreText(masked, v), 'password=' + secret + AWS);
});

test('R3-CORE-04: fake and real placeholder cases keep the same result on the direct findSpans path', () => {
  const v = new Vault();
  const real = v.register(AWS, 'AWS');
  assert.equal(findSpans('password=' + 'sup3rS3cretPass' + real, v, cfg).length, 1);
  assert.equal(findSpans('password=' + real, v, cfg).length, 0);
});

test('R3-CORE-07: Cf/fullwidth obfuscated placeholder is not re-registered', () => {
  const v = new Vault();
  const real = v.register(AWS, 'AWS');
  const zwsp = String.fromCharCode(0x200B);
  const obfuscated = real.slice(0, 10) + zwsp + real.slice(10);
  const before = v.size;
  const masked = maskText('password=' + obfuscated, v, cfg);
  assert.equal(v.size, before, 'a known placeholder must not be masked again');
  assert.equal(masked, 'password=' + obfuscated);
});

// ---------- R2-CORE-05: span-dense bodies degrade instead of exhausting memory ----------

test('R3-CORE-05: span cap is signalled, and degraded masking is complete and reversible', () => {
  const unit = 'aaaaa@a.aa ';
  const text = unit.repeat(Math.floor(1536 * 1024 / unit.length));
  assert.throws(() => findSpans(text, new Vault(), cfg), SpanLimitError);
  const v = new Vault();
  const det = [];
  const masked = maskText(text, v, cfg, det);
  assert.ok(!/aaaaa@a\.aa/.test(masked));
  assert.ok(det.some(d => d.type === 'DETECT_LIMIT'));
  assert.ok(det.some(d => d.type === 'EMAIL' && d.count > 0));
  assert.ok(det.length < 10, 'degraded audit entries must be aggregated, got ' + det.length);
  assert.equal(restoreText(masked, v), text);
});

// ---------- R2-CORE-06: PEM longer than the END window ----------

test('R3-CORE-06: PEM longer than the old 16K window is masked completely', () => {
  const body = 'MIIBOgIBAAJBAK'.repeat(1300);
  const pem = BEGIN_RSA + String.fromCharCode(10) + body + String.fromCharCode(10) + END_RSA;
  const v = new Vault();
  const det = [];
  const src = 'key ' + pem + ' tail';
  const masked = maskText(src, v, cfg, det);
  assert.equal(det.length, 1);
  assert.ok(!masked.includes('MIIBOgIBAAJBAK'), 'key body must not survive the END window');
  assert.ok(masked.includes(' tail'));
  assert.equal(restoreText(masked, v), src);
});

test('R3-CORE-06: an unterminated BEGIN masks the rest instead of leaking the tail', () => {
  const v = new Vault();
  const src = 'pre ' + BEGIN_RSA + String.fromCharCode(10) + 'MIIC' + 'SECRETBODY'.repeat(100) + ' post';
  const masked = maskText(src, v, cfg);
  assert.ok(!masked.includes('SECRETBODY'));
  assert.equal(restoreText(masked, v), src);
  const det = [];
  maskText(src, new Vault(), cfg, det);
  assert.ok(det.some(d => d.type === 'PRIVATE_KEY_UNTERMINATED'), 'open-ended masking must be audited');
});

test('R3-CORE-06: BEGIN flood is bounded and keeps masking', () => {
  const flood = (BEGIN_RSA + ' ').repeat(Math.ceil(256 * 1024 / (BEGIN_RSA.length + 1)));
  const t0 = process.hrtime.bigint();
  const spans = findSpans(flood, new Vault(), cfg);
  const spent = ms(t0);
  assert.ok(spent < 800, 'expected < 800 ms, got ' + spent);
  assert.ok(spans.length >= 1);
});

// ---------- R2-CORE-12: CONNSTRING passwords with separators ----------

test('R3-CORE-12: connstring passwords with / @ and percent-encoded forms are fully masked', () => {
  for (const pw of ['pa/ss', 'p@ss', 'p%40ss', 'p:as/s']) {
    const v = new Vault();
    const src = 'redis://admin:' + pw + '@db.host/db';
    const masked = maskText(src, v, cfg);
    assert.ok(!masked.includes(pw), 'password fragment survived: ' + pw);
    assert.equal(restoreText(masked, v), src);
  }
});

// ---------- R2-CORE-13: secretFiles single quotes ----------

test('R3-CORE-13: loadSecretFiles keeps an unpaired quote and strips a matching pair only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lg-r3-'));
  try {
    const f = join(dir, 'secrets.env');
    const q = String.fromCharCode(39);
    writeFileSync(f, 'A="paired-value-1"' + String.fromCharCode(10) + 'B=trailing-quote' + q + String.fromCharCode(10));
    const v = new Vault();
    assert.equal(v.loadSecretFiles([f]), 2);
    assert.ok(v.byValue.has('paired-value-1'));
    assert.ok(v.byValue.has('trailing-quote' + q));
    assert.equal(restoreText(maskText('use trailing-quote' + q + ' now', v, cfg), v), 'use trailing-quote' + q + ' now');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R2-CORE-14: NFKC fast path ----------

test('R3-CORE-14: one Cf in a 4 MB ASCII body no longer costs ~0.6 s', () => {
  const text = 'a'.repeat(4 * 1024 * 1024 - 1) + String.fromCharCode(0x200B);
  const t0 = process.hrtime.bigint();
  const spans = findSpans(text, new Vault(), cfg);
  const spent = ms(t0);
  assert.equal(spans.length, 0);
  assert.ok(spent < 300, 'expected < 300 ms, got ' + spent);
});

// ---------- RT2-02: NFKC coverage ----------

test('RT2-02a: cleaned-budget overflow is normalized per chunk instead of raw-scanned', () => {
  const pad = String.fromCodePoint(0xFDFA).repeat(250000);
  const fullwidth = String.fromCharCode(0xFF21, 0xFF2B, 0xFF29, 0xFF21) + 'IOSFODNN7' + 'EXAMPLE';
  const zwsp = String.fromCharCode(0x200B);
  const openai = 's' + 'k-' + 'A'.repeat(24);
  const obfuscated = openai.slice(0, 8) + zwsp + openai.slice(8);
  const v = new Vault();
  const masked = maskText(pad + ' ' + fullwidth + ' ' + obfuscated, v, cfg);
  assert.ok(!masked.includes(fullwidth));
  assert.ok(!masked.includes(obfuscated));
});

test('RT2-02b: mathematical alphanumeric secrets trigger NFKC detection', () => {
  const mathBold = String.fromCodePoint(0x1D400, 0x1D40A, 0x1D408, 0x1D400) + 'IOSFODNN7' + 'EXAMPLE';
  const v = new Vault();
  const masked = maskText('key ' + mathBold + ' end', v, cfg);
  assert.ok(!masked.includes(mathBold));
  assert.equal(restoreText(masked, v), 'key ' + mathBold + ' end');
});

// ---------- INFO-17: id ladder exhaustion fails closed ----------

test('INFO-17: exhausted placeholder id ladder throws instead of leaking the secret', () => {
  class Seeded extends Vault { _newId() { return 'deadbeef'; } }
  const v = new Seeded();
  for (const len of [8, 10, 12, 16]) v.byPlaceholder.set('[[GUARD_GENERIC_ASSIGN_' + 'deadbeef'.slice(0, len) + ']]', { value: 'z'.repeat(len), type: 'GENERIC_ASSIGN' });
  const secret = 'sup3r' + 'S3cretPass';
  assert.throws(() => maskText('password=' + secret, v, cfg), /placeholder registration failed/);
});

// ---------- LIVE-1: vault hygiene ----------

test('LIVE-1: values below 8 chars stay inline and never enter the global matcher', () => {
  assert.equal(MIN_GLOBAL_SECRET_LEN, 8);
  const v = new Vault();
  const src = 'redis://user:abcdefg@host/db';
  const masked = maskText(src, v, cfg);
  assert.equal(v.size, 1);
  assert.equal(v._inline.size, 1);
  assert.equal(v.exactSpans('value abcdefg here').length, 0);
  assert.equal(restoreText(masked, v), src);
});

test('LIVE-1: hot vault is capped, sniffed overflow is demoted to the cold store (R3-REV-09)', () => {
  const v = new Vault();
  // sniffed type (not SECRET): explicit secretFiles values are pinned and never demoted (R4-REV-01)
  for (let i = 0; i < MAX_VAULT_ENTRIES + 50; i++) v.register('canary-' + String(i).padStart(6, '0') + '-value-x', 'AWS');
  assert.equal(v.size, MAX_VAULT_ENTRIES);
  assert.ok(v.evictions >= 50);
  assert.ok(v.coldSize >= 50);
  assert.ok(v.runtimeWarnings.some(w => w.reason === 'vault-capacity'));
  // demotion keeps the placeholder alive: hot + cold entries cover every registration
  assert.equal(v.byPlaceholder.size, v.size + v.coldSize);
});

test('LIVE-1: recently restored values survive eviction (LRU)', () => {
  const v = new Vault();
  for (let i = 0; i < MAX_VAULT_ENTRIES; i++) v.register('canary-' + String(i).padStart(6, '0') + '-value-x', 'AWS');
  const touched = 'canary-000000-value-x';
  v.restore(v.byValue.get(touched));
  for (let i = 0; i < 10; i++) v.register('later-' + String(i).padStart(3, '0') + '-value-y', 'AWS');
  assert.ok(v.byValue.has(touched), 'restored value must be kept');
  assert.ok(!v.byValue.has('canary-000001-value-x'), 'the oldest untouched value must be evicted');
});

test('LIVE-1: vault eviction is reported to the audit', () => {
  const v = new Vault();
  for (let i = 0; i < MAX_VAULT_ENTRIES; i++) v.register('canary-' + String(i).padStart(6, '0') + '-value-x', 'AWS');
  const det = [];
  maskText('password=' + 'fresh' + 'SecretValue42', v, cfg, det);
  assert.ok(det.some(d => d.type === 'VAULT_EVICT' && d.evicted > 0));
});

test('LIVE-1: explicit secretFiles keep the 6-char floor and are masked globally', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lg-r3-'));
  try {
    const f = join(dir, 'secrets.env');
    const six = 'sixchr';
    const seven = 'sevench';
    writeFileSync(f, 'SIX=' + six + String.fromCharCode(10) + 'SEVEN=' + seven + String.fromCharCode(10) + 'TINY=abcde' + String.fromCharCode(10));
    const v = new Vault();
    assert.equal(MIN_SECRET_FILE_LEN, 6);
    assert.equal(v.loadSecretFiles([f]), 2);
    assert.ok(v.byValue.has(six));
    assert.ok(v.byValue.has(seven));
    assert.equal(v._inline.size, 0, 'file secrets are global, not sniffed-inline');
    assert.equal(v.loadWarnings[0].skippedShort, 1, 'only values below 6 are skipped');
    const src = 'deploy with ' + six + ' and ' + seven + ' now';
    const masked = maskText(src, v, cfg);
    assert.ok(!masked.includes(six));
    assert.ok(!masked.includes(seven));
    assert.equal(restoreText(masked, v), src);
    // a 6-7 char file secret is matched anywhere, not only at the original position
    assert.equal(v.exactSpans('x ' + six + ' y').length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- R3-REV-03: cfg was dropped on the normalized path (entropy opt-in skipped) ----------

const ENTROPY_TOKEN = 'Zx9Q' + 'w3Er7Ty1' + 'Ui5Op2As' + '8Df4Gh6Jk0Lm';

test('R3-REV-03: entropy detection keeps cfg on the normalized (non-ASCII) path', () => {
  const cfgE = { enableEntropy: true, allowlist: [] };
  for (const prefix of ['key ', 'ключ ', String.fromCodePoint(0x1F511) + ' ']) {
    assert.deepEqual(findSpans(prefix + ENTROPY_TOKEN, new Vault(), cfgE).map(s => s.type), ['ENTROPY']);
  }
  // entropy stays opt-in: without the flag nothing is detected, ascii or not
  assert.deepEqual(findSpans('ключ ' + ENTROPY_TOKEN, new Vault(), cfg).map(s => s.type), []);
  const fullwidth = [...ENTROPY_TOKEN].map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join('');
  const v = new Vault();
  const spans = findSpans('ключ ' + fullwidth, v, cfgE);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].type, 'ENTROPY');
  assert.equal(spans[0].value, fullwidth);
  const masked = maskText('ключ ' + fullwidth, v, cfgE);
  assert.ok(!masked.includes(fullwidth));
  assert.equal(restoreText(masked, v), 'ключ ' + fullwidth);
});

// ---------- R3-REV-06: PEM flood over the span cap must degrade, not fail ----------

test('R3-REV-06: PEM flood over the span cap degrades instead of returning an error', () => {
  const unit = BEGIN_RSA + String.fromCharCode(10) + END_RSA + String.fromCharCode(10);
  const small = unit.repeat(1000);
  const smallMasked = maskText(small, new Vault(), cfg);
  assert.ok(!smallMasked.includes('PRIVATE KEY-----'));
  const flood = unit.repeat(101000);
  assert.throws(() => findSpans(flood, new Vault(), cfg), SpanLimitError);
  const v = new Vault();
  const det = [];
  const masked = maskText(flood, v, cfg, det);
  assert.ok(!masked.includes('-----BEGIN'), 'no raw PEM marker may survive');
  assert.ok(!masked.includes('PRIVATE KEY-----'));
  assert.equal(restoreText(masked, v), flood);
  assert.ok(det.some(d => d.type === 'DETECT_LIMIT'));
});

test('R3-REV-06: degraded masking keeps the corpus reference (no throw, full masking, exact restore)', () => {
  const filler = 'a@b.co '.repeat(101000); // >100k EMAIL spans: crosses the span cap
  const pemBody = 'MIIBOgIBAAJBAK'.repeat(40);
  const pem = BEGIN_RSA + String.fromCharCode(10) + pemBody + String.fromCharCode(10) + END_RSA;
  const fileSecret = 'multi word file secret';
  const secrets = [AWS, 'canary@' + 'example.com', pemBody, fileSecret];
  // separators are part of the fragments: a token glued to the filler by construction is not a token
  const fragments = ['intro ключ: ', ' ' + AWS + ' ', ' mail canary@' + 'example.com ', ' use ' + fileSecret + ' here ', String.fromCharCode(10), String.fromCharCode(10) + pem + String.fromCharCode(10), ' tail '];
  const docs = [
    fragments.join('') + filler,
    filler + fragments.join(''),
    fragments.slice(0, 3).join('') + filler + fragments.slice(3).join(''),
    'Q'.repeat(90000) + ' ' + AWS + ' ' + filler + ' ' + pem,
  ];
  let seed = 424242;
  const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 8; round++) {
    const parts = [...fragments];
    for (let i = parts.length - 1; i > 0; i--) { const j = rand(i + 1); const tmp = parts[i]; parts[i] = parts[j]; parts[j] = tmp; }
    docs.push(parts.slice(0, 3).join('') + filler + parts.slice(3).join(''));
  }
  for (const doc of docs) {
    const v = new Vault();
    v.register(fileSecret, 'SECRET');
    const det = [];
    const masked = maskText(doc, v, cfg, det);
    for (const secret of secrets) assert.ok(!masked.includes(secret), 'secret survived degraded masking');
    assert.equal(restoreText(masked, v), doc);
    assert.ok(det.some(d => d.type === 'DETECT_LIMIT'));
  }
  // a vault hit list above the global-protection cap falls back to per-chunk matching, never throws
  const denseVault = new Vault();
  denseVault.register('dense', 'SECRET');
  const denseDoc = 'dense '.repeat(101000);
  const det2 = [];
  const masked2 = maskText(denseDoc, denseVault, cfg, det2);
  assert.ok(!masked2.includes('dense'));
  assert.equal(restoreText(masked2, denseVault), denseDoc);
  assert.ok(det2.some(d => d.type === 'DETECT_LIMIT'));
});

// ---------- S-8 cross-module grammar ----------

test('S-8: placeholder grammar exports stay available to sse.js', () => {
  assert.ok(PLACEHOLDER_PREFIX_RE.test('[[GUARD_EMAIL_'));
  assert.ok(PLACEHOLDER_PREFIX_RE.test('[[GUARD_EMAIL_0011aabb]]'));
  assert.ok(!PLACEHOLDER_PREFIX_RE.test('[[GUARD_EMAIL_0011aabb]] extra'));
  const v = new Vault();
  const ph = v.register(AWS, 'AWS');
  assert.equal(ph.match(PLACEHOLDER_RE)?.[0], ph);
});

