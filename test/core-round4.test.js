import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Vault, MAX_VAULT_ENTRIES, MAX_COLD_ENTRIES, MIN_GLOBAL_SECRET_LEN,
} from '../src/vault.js';
import { findSpans, maskText, restoreText } from '../src/detect.js';
import { startServer } from '../src/server.js';

// Canary values are fabricated, not real credentials; concatenation keeps scanners/tools from
// treating the test file as a credential dump and never pastes literal placeholder tokens.
const cfg = { allowlist: [] };
const AWS = 'AKIA' + 'IOSFODNN7EXAMPLE';
const EMAIL = 'aaaaa' + '@' + 'b.co';
const PHONE = '+7' + ' 916 ' + '123-45-67';
const CONNSTRING = 'redis://admin:' + 'pa/ss' + 'w0rd' + '@db.host/db';
const EXP = String.fromCodePoint(0xFDFA); // NFKC expands it 18x, so a small body blows the cleaned budget
const ms = t0 => Number(process.hrtime.bigint() - t0) / 1e6;
const FW = s => [...s].map(c => { const cp = c.codePointAt(0); return cp >= 0x21 && cp <= 0x7e ? String.fromCodePoint(cp + 0xfee0) : c; }).join('');
const ZWSP = String.fromCharCode(0x200B);
const MATH = String.fromCodePoint(0x1D400);
const closeOf = (...parts) => parts.join('');

// ---------- (1) >MAX_NORM_INPUT unicode bodies: chunked normalization instead of a raw scan ----------

test('R4-1: unicode bodies above MAX_NORM_INPUT are chunk-normalized (obfuscation no longer bypasses)', () => {
  const pad = 'я'.repeat(4 * 1024 * 1024 + 16);
  const forms = [
    ['fullwidth', FW(AWS)],
    ['zwsp', 'AK' + ZWSP + 'IA' + 'IOSFODNN7EXAMPLE'],
    ['math', MATH + 'KIA' + 'IOSFODNN7EXAMPLE'],
  ];
  for (const [name, token] of forms) {
    const body = pad + ' ' + token + ' tail';
    const v = new Vault();
    const masked = maskText(body, v, cfg);
    assert.ok(!masked.includes(token), 'obfuscated secret leaked (' + name + ')');
    assert.equal(restoreText(masked, v), body);
  }
});

test('R4-1: pure ASCII bodies above MAX_NORM_INPUT keep the raw fast patch', () => {
  const body = 'a'.repeat(4 * 1024 * 1024 + 10) + ' ' + AWS + ' tail';
  const v = new Vault();
  const t0 = process.hrtime.bigint();
  const masked = maskText(body, v, cfg);
  const spent = ms(t0);
  assert.ok(!masked.includes(AWS));
  assert.equal(restoreText(masked, v), body);
  // raw scan is ~20 ms; the chunked path would be an order of magnitude slower
  assert.ok(spent < 2000, 'expected < 2000 ms, got ' + spent);
});

test('R4-1: mixed 8 MB unicode body masks obfuscated secrets within seconds', () => {
  const unit = 'обычный текст ASCII words 12345, filler. ';
  const body = unit.repeat(Math.floor(8 * 1024 * 1024 / unit.length)) + FW(AWS) + ' tail';
  const v = new Vault();
  const t0 = process.hrtime.bigint();
  const masked = maskText(body, v, cfg);
  const spent = ms(t0);
  assert.ok(!masked.includes(FW(AWS)));
  assert.equal(restoreText(masked, v), body);
  assert.ok(spent < 6000, 'expected < 6000 ms, got ' + spent);
});

// ---------- (2) tokens on chunk boundaries ----------

const boundaryTokens = [
  ['AWS', AWS],
  ['EMAIL', EMAIL],
  ['PHONE', PHONE],
  ['CONNSTRING', CONNSTRING],
];

test('R4-2: chunked-normalized path masks every token around a forced chunk boundary', () => {
  for (const [type, token] of boundaryTokens) {
    // reference full scan: the token alone is detected as its rule type
    assert.deepEqual(findSpans('x ' + token + ' y', new Vault(), cfg).map(s => s.type), [type]);
    for (const delta of [-30, -3, 0, 3, 30]) {
      const cut = 128 * 1024;
      const body = EXP.repeat(cut + delta) + ' ' + token + ' ' + EXP.repeat(120000) + ' tail';
      const v = new Vault();
      const masked = maskText(body, v, cfg);
      assert.ok(!masked.includes(token), type + ' split at chunk boundary delta ' + delta);
      assert.equal(restoreText(masked, v), body);
    }
  }
});

test('R4-2: degraded chunk masking masks tokens on a forced 64 KiB boundary', () => {
  const dense = 'aaaaa' + '@' + 'b.co '; // 11 chars, space-separated: >100k spans -> degraded path
  const wall = ']]'; // no whitespace: forces the 64 KiB cut
  for (const [type, token] of boundaryTokens) {
    for (const delta of [-8, 0, 8]) {
      const body = wall.repeat(32768 + delta) + token + wall.repeat(1000) + ' ' + dense.repeat(101000);
      const v = new Vault();
      const det = [];
      const masked = maskText(body, v, cfg, det);
      assert.ok(det.some(d => d.type === 'DETECT_LIMIT'), 'expected degraded masking');
      assert.ok(!masked.includes(token), type + ' split at forced boundary delta ' + delta);
      assert.equal(restoreText(masked, v), body);
    }
  }
});

test('R4-2: dense corpora keep masking perf and completeness', () => {
  const dense = ('aaaaa' + '@' + 'b.co ').repeat(100000);
  const v = new Vault();
  const det = [];
  const t0 = process.hrtime.bigint();
  const masked = maskText(dense, v, cfg, det);
  const spent = ms(t0);
  assert.ok(det.some(d => d.type === 'DETECT_LIMIT'));
  assert.ok(!masked.includes('aaaaa' + '@' + 'b.co'));
  assert.equal(restoreText(masked, v), dense);
  assert.ok(spent < 1500, 'expected < 1500 ms, got ' + spent);
});

// ---------- (3) vault demotion: evicted placeholders stay restorable ----------

test('R4-3: one request with 120k unique secrets restores every placeholder (cold demotion)', () => {
  assert.equal(MAX_COLD_ENTRIES, 200000);
  const unit = i => 'u' + String(i).padStart(6, '0') + '@d.co ';
  const parts = [];
  for (let i = 0; i < 120000; i++) parts.push(unit(i));
  const body = parts.join('');
  const v = new Vault();
  const det = [];
  const masked = maskText(body, v, cfg, det);
  assert.equal(v.size, MAX_VAULT_ENTRIES, 'hot vault stays capped');
  assert.equal(v.coldSize, 110000, 'the rest is demoted, not dropped');
  assert.ok(v.evictions > 0);
  assert.ok(det.some(d => d.type === 'VAULT_EVICT'));
  assert.ok(!det.some(d => d.type === 'VAULT_COLD_DROP'), 'cold store fits the request');
  assert.equal(restoreText(masked, v), body, 'every placeholder must restore');
});

test('R4-3: demoted values leave the matcher but still restore, and re-detection promotes them back', () => {
  const v = new Vault();
  const values = [];
  for (let i = 0; i < MAX_VAULT_ENTRIES + 100; i++) {
    const value = 'sniffed-' + String(i).padStart(6, '0') + '-value';
    values.push(value);
    v.register(value, 'AWS');
  }
  assert.equal(v.size, MAX_VAULT_ENTRIES);
  assert.equal(v.coldSize, 100);
  const demoted = values[0];
  const hot = values[values.length - 1];
  const demotedPh = [...v.byPlaceholder.entries()].find(([, e]) => e.value === demoted)[0];
  assert.equal(v.exactSpans('xx ' + demoted + ' yy').length, 0, 'demoted value must not be matched');
  assert.equal(v.exactSpans('xx ' + hot + ' yy').length, 1, 'hot value keeps matching');
  assert.equal(v.restore(demotedPh), demoted, 'demoted placeholder still restores');
  assert.equal(v.byPlaceholder.get(demotedPh).cold, true);
  // a value sniffed again is promoted to hot under its old placeholder instead of duplicating
  assert.equal(v.register(demoted, 'AWS'), demotedPh);
  assert.ok(!v.byPlaceholder.get(demotedPh).cold, 'promoted back to hot');
  // promotion pulls one value out of cold, but the hot cap immediately demotes another one
  assert.equal(v.coldSize, 100);
  assert.equal(v.exactSpans('xx ' + demoted + ' yy').length, 1);
});

test('R4-3: cold overflow drops the oldest restore-only entries and reports VAULT_COLD_DROP', () => {
  const v = new Vault({ maxColdEntries: 50 });
  for (let i = 0; i < MAX_VAULT_ENTRIES + 100; i++) v.register('cold-' + String(i).padStart(6, '0') + '-value', 'AWS');
  assert.equal(v.coldSize, 50);
  assert.equal(v.coldEvictions, 50);
  assert.ok(v.runtimeWarnings.some(w => w.reason === 'vault-cold-capacity'));
  const oldestCold = v._cold.keys().next().value;
  const det = [];
  const fresh = 'fresh' + 'ColdSecret' + '42x';
  maskText('password=' + fresh, v, cfg, det);
  assert.ok(det.some(d => d.type === 'VAULT_EVICT'));
  assert.ok(det.some(d => d.type === 'VAULT_COLD_DROP' && d.dropped >= 1));
  assert.equal(v.restore(oldestCold), undefined, 'dropped placeholder is honestly gone');
  assert.equal(v.restore(v.byValue.get(fresh)), fresh);
});

// ---------- R4-REV-01: explicit secretFiles values are pinned from demotion ----------

test('R4-REV-01: secretFiles SECRET values stay pinned and keep matching after a sniffed flood', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lg-r4-'));
  try {
    const declared = 'declared' + 'CanarySecret' + '2026';
    const file = join(dir, 'secrets.env');
    writeFileSync(file, 'DECLARED=' + declared + '\n');
    const v = new Vault();
    assert.equal(v.loadSecretFiles([file]), 1);
    assert.equal(v.pinnedSize, 1);
    for (let i = 0; i < MAX_VAULT_ENTRIES + 500; i++) v.register('e' + String(i).padStart(6, '0') + '@x.co', 'EMAIL');
    assert.ok(v.coldSize > 0, 'sniffed values overflow into cold');
    assert.ok(v.byValue.has(declared), 'declared secret stays hot');
    assert.equal(v.byPlaceholder.get(v.byValue.get(declared)).cold, undefined);
    assert.equal(v.exactSpans('x ' + declared + ' y').length, 1, 'declared secret keeps matching');
    const masked = maskText('my token is ' + declared + ' ok', v, cfg);
    assert.ok(!masked.includes(declared));
    assert.equal(restoreText(masked, v), 'my token is ' + declared + ' ok');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R4-REV-01: pinned values may exceed the hot cap without breaking the sniffed LRU', () => {
  const v = new Vault();
  for (let i = 0; i < MAX_VAULT_ENTRIES + 100; i++) v.register('declared-' + String(i).padStart(6, '0') + '-secret', 'SECRET');
  assert.equal(v.pinnedSize, MAX_VAULT_ENTRIES + 100);
  assert.equal(v.coldSize, 0);
  for (let i = 0; i < MAX_VAULT_ENTRIES + 50; i++) v.register('sniffed-' + String(i).padStart(6, '0') + '-value', 'AWS');
  assert.equal(v.pinnedSize, MAX_VAULT_ENTRIES + 100, 'pinned values are never demoted');
  assert.equal(v.size, MAX_VAULT_ENTRIES * 2 + 100, 'hot = pinned + capped unpinned');
  assert.equal(v.coldSize, 50, 'sniffed values keep their own LRU cap');
  // LRU still works for the demotable part: the oldest 50 sniffed values went to cold
  assert.ok(!v.byValue.has('sniffed-000000-value'));
  assert.ok(!v.byValue.has('sniffed-000049-value'));
  assert.ok(v.byValue.has('sniffed-000050-value'));
  assert.equal(v.exactSpans('x declared-000000-secret y').length, 1);
});

test('R4-REV-01: a declared secret survives a 10k-unique flood e2e and is masked upstream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lg-r4-e2e-'));
  const bodies = [];
  const mock = http.createServer((req, res) => {
    let b = '';
    req.on('data', c => { b += c; });
    req.on('end', () => {
      bodies.push(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + mock.address().port;
  const declared = 'declared' + 'CanarySecret' + '2026';
  const secretFile = join(dir, 'secrets.env');
  writeFileSync(secretFile, 'DECLARED=' + declared + '\n');
  const proxy = await startServer({
    port: 0,
    mode: 'mask',
    upstreams: { openai: { baseURL: base + '/v1' }, anthropic: { baseURL: base } },
    secretFiles: [secretFile],
    auditFile: join(dir, 'audit.jsonl'),
  }, { tokenFile: join(dir, '.guard-token') });
  const post = body => fetch('http://127.0.0.1:' + proxy.port + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    assert.equal(proxy.vault.pinnedSize, 1);
    const flood = [];
    for (let i = 0; i < 10100; i++) flood.push('e' + String(i).padStart(6, '0') + '@x.co');
    const r1 = await post({ messages: [{ role: 'user', content: flood.join(' ') }] });
    assert.equal(r1.status, 200);
    await r1.text();
    assert.ok(proxy.vault.byValue.has(declared), 'declared secret must stay hot after the flood');
    assert.ok(proxy.vault.coldSize > 0, 'sniffed flood is demoted');
    const r2 = await post({ messages: [{ role: 'user', content: 'my token is ' + declared + ' ok' }] });
    assert.equal(r2.status, 200);
    await r2.text();
    const forwarded = bodies[bodies.length - 1];
    assert.ok(!forwarded.includes(declared), 'declared secret must be masked upstream');
    assert.ok(forwarded.includes('[[GUARD_SECRET_'), 'a placeholder must reach upstream');
    const audit = readFileSync(join(dir, 'audit.jsonl'), 'utf8');
    assert.ok(!audit.includes(declared), 'audit never contains secret values');
    assert.ok(audit.includes('VAULT_EVICT'), 'the sniffed demotions are audited');
  } finally {
    proxy.server.closeAllConnections?.();
    await proxy.close();
    await new Promise(r => mock.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
