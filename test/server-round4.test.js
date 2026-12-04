import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startServer } from '../src/server.js';
import { guardTokenPath, readGuardToken, guardAuthProof, projectRoot } from '../src/config.js';

// Round-4 A2: the guard token authenticates this instance to its DSH plugin via a challenge-response proof.
const HOST = '127.0.0.1';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
let seq = 0;
const auditFile = () => path.join(tmpDir, 'audit-r4-' + process.pid + '-' + (++seq) + '.jsonl');
const tokenFile = () => path.join(tmpDir, 'guard-token-' + process.pid + '-' + (++seq));
const TOKEN_RE = /^[0-9a-f]{64}$/;
const hmac = (token, challenge) => createHmac('sha256', token).update(challenge).digest('hex');
const challenge = () => randomBytes(16).toString('hex');

function startMock(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, HOST, () => resolve({ server, port: server.address().port, base: 'http://' + HOST + ':' + server.address().port }));
  });
}
const cfgFor = (mock, extra = {}) => ({
  port: 0, mode: 'mask',
  upstreams: { anthropic: { baseURL: mock.base }, openai: { baseURL: mock.base + '/v1' } },
  secretFiles: [],
  auditFile: auditFile(),
  ...extra,
});
async function stop(proxy, mock) {
  proxy.server.closeAllConnections?.();
  await proxy.close();
  mock.server.closeAllConnections?.();
  await new Promise(r => mock.server.close(r));
}
const health = (port, headers) => fetch('http://' + HOST + ':' + port + '/', headers ? { headers } : undefined);

test('A2: .guard-token is generated as 64 hex chars, mode 0600; helpers read it and compute the proof', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const proxy = await startServer(cfgFor(mock), { tokenFile: file });
  try {
    assert.ok(fs.existsSync(file), 'token file is created at startup');
    const token = fs.readFileSync(file, 'utf8').trim();
    assert.match(token, TOKEN_RE);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'token file is 0600');
    assert.equal(readGuardToken(file), token, 'readGuardToken returns the file token');
    assert.equal(readGuardToken(path.join(tmpDir, 'no-such-token-' + process.pid)), null, 'missing file reads as null');
    assert.equal(guardTokenPath, path.join(projectRoot, '.guard-token'));
    const nonce = challenge();
    assert.equal(guardAuthProof(token, nonce), hmac(token, nonce), 'guardAuthProof is HMAC-SHA256(token, challenge)');
  } finally { await stop(proxy, mock); }
});

test('A2: a restart reuses the existing token instead of regenerating it', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const first = await startServer(cfgFor(mock), { tokenFile: file });
  const token = fs.readFileSync(file, 'utf8').trim();
  first.server.closeAllConnections?.();
  await first.close();
  const second = await startServer(cfgFor(mock), { tokenFile: file });
  try {
    assert.equal(fs.readFileSync(file, 'utf8').trim(), token, 'token is stable across starts');
    const nonce = challenge();
    const body = await (await health(second.port, { 'x-guard-challenge': nonce })).json();
    assert.equal(body.authProof, hmac(token, nonce));
  } finally { await stop(second, mock); }
});

test('A2: a token file created by a parallel start (EEXIST) is used as-is', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const preexisting = 'a'.repeat(64);
  fs.writeFileSync(file, preexisting + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o644); // hand-made/restored file with loose permissions
  const proxy = await startServer(cfgFor(mock), { tokenFile: file });
  try {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'a pre-created 0644 token file is tightened to 0600');
    assert.equal(fs.readFileSync(file, 'utf8').trim(), preexisting);
    const nonce = challenge();
    assert.equal((await (await health(proxy.port, { 'x-guard-challenge': nonce })).json()).authProof, hmac(preexisting, nonce));
  } finally { await stop(proxy, mock); }
});

test('A2: a malformed token file fails closed at startup', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  fs.writeFileSync(file, 'not-a-guard-token\n', { mode: 0o600 });
  try {
    await assert.rejects(startServer(cfgFor(mock), { tokenFile: file }), /token file/);
  } finally {
    mock.server.closeAllConnections?.();
    await new Promise(r => mock.server.close(r));
  }
});

test('A2: in-process parallel starts share one token', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const proxies = await Promise.all(Array.from({ length: 5 }, () => startServer(cfgFor(mock), { tokenFile: file })));
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    assert.match(token, TOKEN_RE);
    for (const proxy of proxies) {
      const nonce = challenge();
      assert.equal((await (await health(proxy.port, { 'x-guard-challenge': nonce })).json()).authProof, hmac(token, nonce));
    }
  } finally {
    for (const proxy of proxies) { try { proxy.server.closeAllConnections?.(); await proxy.close(); } catch {} }
    mock.server.closeAllConnections?.();
    await new Promise(r => mock.server.close(r));
  }
});

test('A2: parallel OS processes race on token creation without corrupting it', async () => {
  const file = tokenFile();
  const childSrc = [
    'const { startServer } = await import(' + JSON.stringify(pathToFileURL(path.join(here, '..', 'src', 'server.js')).href) + ');',
    'const { readGuardToken } = await import(' + JSON.stringify(pathToFileURL(path.join(here, '..', 'src', 'config.js')).href) + ');',
    'const proxy = await startServer({ port: 0, mode: "mask", upstreams: { anthropic: { baseURL: "http://127.0.0.1:9" }, openai: { baseURL: "http://127.0.0.1:9/v1" } }, secretFiles: [], auditFile: process.env.AUDIT }, { tokenFile: process.env.TOKEN });',
    'const token = readGuardToken(process.env.TOKEN);',
    'console.log("CHILD_TOKEN=" + (token ? token.length : 0));',
    'proxy.server.closeAllConnections?.(); await proxy.close();',
  ].join('\n');
  const children = Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSrc], { env: { ...process.env, TOKEN: file, AUDIT: auditFile() } });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('error', reject);
    child.on('close', code => resolve({ code, out }));
  }));
  const results = await Promise.all(children);
  for (const r of results) {
    assert.equal(r.code, 0, 'parallel child exits clean: ' + r.out.slice(0, 300));
    assert.ok(r.out.includes('CHILD_TOKEN=64'), 'parallel child saw a complete token: ' + r.out.slice(0, 300));
  }
  const token = fs.readFileSync(file, 'utf8').trim();
  assert.match(token, TOKEN_RE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('A2: public health is unchanged without a valid challenge and never echoes the token', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const proxy = await startServer(cfgFor(mock), { tokenFile: file });
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    const cases = [
      undefined,
      { 'x-guard-challenge': 'zz' }, // not hex
      { 'x-guard-challenge': 'not-hex' },
      { 'x-guard-challenge': 'a'.repeat(65) }, // longer than 64
      { 'x-guard-token': token }, // A2: the token is no longer accepted in the probe
    ];
    for (const headers of cases) {
      const res = await health(proxy.port, headers);
      const raw = await res.text();
      const body = JSON.parse(raw);
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(body).sort(), ['configHash', 'guard', 'mode', 'ok', 'version'], 'stay on the public shape: ' + JSON.stringify(headers));
      assert.equal(body.ok, true);
      assert.equal(body.guard, 'llm-guard');
      assert.equal(body.mode, 'mask');
      assert.ok(!raw.includes(token), 'the token is never echoed');
    }
  } finally { await stop(proxy, mock); }
});

test('A2: a valid challenge gets an HMAC proof bound to the nonce', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const proxy = await startServer(cfgFor(mock), { tokenFile: file });
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    const nonce = challenge();
    const res = await health(proxy.port, { 'x-guard-challenge': nonce });
    const raw = await res.text();
    const body = JSON.parse(raw);
    assert.equal(res.status, 200);
    assert.equal(body.authProof, hmac(token, nonce), 'server proof is HMAC-SHA256(token, challenge)');
    assert.equal(body.ok, true);
    assert.equal(body.guard, 'llm-guard');
    assert.equal(body.mode, 'mask');
    assert.equal(typeof body.version, 'string');
    assert.ok(!('authenticated' in body), 'the old token-echo flag is gone');
    assert.ok(!raw.includes(token), 'the token is never echoed');
    assert.ok(!raw.includes(nonce), 'the challenge is not echoed');
    // uppercase hex is still a valid challenge; the proof is bound to the exact nonce string
    const upper = challenge().toUpperCase();
    const upperBody = await (await health(proxy.port, { 'x-guard-challenge': upper })).json();
    assert.equal(upperBody.authProof, hmac(token, upper));
  } finally { await stop(proxy, mock); }
});

test('A2: proofs are bound to their challenge and cannot be forged without the token', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const file = tokenFile();
  const proxy = await startServer(cfgFor(mock), { tokenFile: file });
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    const nonceA = challenge();
    const nonceB = challenge();
    const proofA = (await (await health(proxy.port, { 'x-guard-challenge': nonceA })).json()).authProof;
    const proofB = (await (await health(proxy.port, { 'x-guard-challenge': nonceB })).json()).authProof;
    assert.notEqual(proofA, proofB, 'a fresh nonce yields a different proof');
    assert.notEqual(proofA, hmac(token, nonceB), 'a captured proof does not verify for another challenge (replay binding)');
    assert.notEqual(proofA, hmac('0'.repeat(64), nonceA), 'a port squatter without the token cannot compute the proof');
    assert.match(proofA, /^[0-9a-f]{64}$/);
  } finally { await stop(proxy, mock); }
});

test('A2: guard auth headers never reach upstream or audit.jsonl', async () => {
  const seen = [];
  const mock = await startMock((req, res) => {
    let b = ''; req.on('data', c => b += c);
    req.on('end', () => { seen.push({ url: req.url, headers: req.headers, body: b }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] })); });
  });
  const file = tokenFile();
  const audit = auditFile();
  const proxy = await startServer(cfgFor(mock, { auditFile: audit }), { tokenFile: file });
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    const nonce = challenge();
    await (await health(proxy.port, { 'x-guard-challenge': nonce })).text();
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-guard-challenge': nonce, 'x-guard-token': token }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    await res.text();
    const upstream = seen.find(s => s.url === '/v1/chat/completions');
    assert.ok(upstream, 'upstream was reached');
    assert.equal(upstream.headers['x-guard-token'], undefined, 'guard token header is not forwarded to the provider');
    assert.equal(upstream.headers['x-guard-challenge'], undefined, 'challenge header is not forwarded to the provider');
    assert.ok(fs.existsSync(audit));
    assert.ok(!fs.readFileSync(audit, 'utf8').includes(token), 'token is not written to audit.jsonl');
  } finally { await stop(proxy, mock); }
});
test('R4-REV-04: detector marker counters reach audit.jsonl (types/numbers only, no values)', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] })); });
  });
  const audit = auditFile();
  const proxy = await startServer(cfgFor(mock, { auditFile: audit }), { tokenFile: tokenFile() });
  try {
    // > MAX_VAULT_ENTRIES unique values force hot->cold demotions, so the detector reports VAULT_EVICT with a count
    const emails = Array.from({ length: 10050 }, (_, i) => 'u' + i + '@example.com').join(' ');
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: emails }] }) });
    await res.text();
    const raw = fs.readFileSync(audit, 'utf8');
    const lines = raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
    const reqLine = lines.find(l => l.dir === 'req' && l.route === 'openai');
    assert.ok(reqLine, 'request is audited');
    assert.ok(Array.isArray(reqLine.markers), 'markers are audited as counters');
    const evict = reqLine.markers.find(m => m.type === 'VAULT_EVICT');
    assert.ok(evict && typeof evict.evicted === 'number' && evict.evicted > 0, 'VAULT_EVICT carries its counter');
    for (const marker of reqLine.markers) {
      for (const [k, v] of Object.entries(marker)) {
        assert.ok(k === 'type' || typeof v === 'number' || typeof v === 'boolean', 'markers are types/numbers only: ' + JSON.stringify(marker));
      }
    }
    assert.ok(!raw.includes('@example.com'), 'audit carries no secret values');
  } finally { await stop(proxy, mock); }
});