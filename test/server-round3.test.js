import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { startServer } from '../src/server.js';
import { normalizeConfig } from '../src/config.js';
import { Audit } from '../src/audit.js';

// Round-3 regressions for the server/config/audit scope. Canary values are fabricated.
const HOST = '127.0.0.1';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
let seq = 0;
const auditFile = () => path.join(tmpDir, 'audit-r3-' + process.pid + '-' + (++seq) + '.jsonl');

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
function auditLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}

// A child process is the only honest crash test: an unhandled rejection takes the whole process down.
const crashChildSrc = [
  "import http from 'node:http';",
  "import fs from 'node:fs';",
  "import os from 'node:os';",
  "import path from 'node:path';",
  'const { startServer } = await import(' + JSON.stringify(pathToFileURL(path.join(here, '..', 'src', 'server.js')).href) + ');',
  "const HOST = '127.0.0.1';",
  "const routes = { chat: ['/v1/chat/completions', 'POST'], messages: ['/v1/messages', 'POST'], models: ['/v1/models', 'GET'], files: ['/v1/files/x', 'GET'], tools: ['/v1/tools/x', 'GET'] };",
  'const [pathname, method] = routes[process.env.ROUTE];',
  'const mock = http.createServer((req, res) => { req.on(\'data\', () => {}); req.on(\'end\', () => { res.writeHead(200, { \'content-type\': \'application/json\' }); res.end(JSON.stringify({ pad: \'z\'.repeat(5000) })); }); });',
  'await new Promise(r => mock.listen(0, HOST, r));',
  'const base = \'http://\' + HOST + \':\' + mock.address().port;',
  'const tmp = fs.mkdtempSync(path.join(os.tmpdir(), \'guard-r3-crash-\'));',
  'const proxy = await startServer({ port: 0, mode: \'mask\', maxResponseBytes: 100, upstreams: { anthropic: { baseURL: base }, openai: { baseURL: base + \'/v1\' }, tools: { baseURL: base } }, secretFiles: [], auditFile: path.join(tmp, \'a.jsonl\') });',
  'const opts = { method };',
  'if (method === \'POST\') { opts.headers = { \'content-type\': \'application/json\' }; opts.body = JSON.stringify({ messages: [{ role: \'user\', content: \'hi\' }] }); }',
  'const res = await fetch(\'http://\' + HOST + \':\' + proxy.port + pathname, opts);',
  'await res.text().catch(() => {});',
  'console.log(\'STATUS=\' + res.status);',
  'await new Promise(r => setTimeout(r, 200));',
  'console.log(\'STILL_ALIVE\');',
  'proxy.server.closeAllConnections?.();',
  'await proxy.close();',
  'mock.closeAllConnections?.();',
  'await new Promise(r => mock.close(r));',
  'fs.rmSync(tmp, { recursive: true, force: true });',
].join('\n');

test('R2-SRV-01: oversized upstream response is a 502 and never kills the process on any readResponse route', () => {
  for (const route of ['chat', 'messages', 'models', 'files', 'tools']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashChildSrc], {
      env: { ...process.env, ROUTE: route }, encoding: 'utf8', timeout: 30000,
    });
    const out = (child.stdout || '') + (child.stderr || '');
    assert.equal(child.status, 0, route + ' child must exit 0, got ' + child.status + ': ' + out.slice(0, 300));
    assert.ok(out.includes('STATUS=502'), route + ' must answer 502: ' + out.slice(0, 300));
    assert.ok(out.includes('STILL_ALIVE'), route + ' process must survive');
  }
});

test('R2-SRV-02: percent-encoded separators are rejected before routing, /v1/files keeps its allowlisted shape', async () => {
  const CANARY = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const hits = [];
  const mock = await startMock((req, res) => {
    let b = ''; req.on('data', c => b += c);
    req.on('end', () => { hits.push({ url: req.url, body: b }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  const proxy = await startServer(cfgFor(mock, { upstreams: { anthropic: { baseURL: mock.base }, openai: { baseURL: mock.base + '/v1' }, tools: { baseURL: mock.base } } }));
  try {
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'leak ' + CANARY }] });
    const variants = ['/v1/files/..%2f..%2fv1%2fmessages', '/v1/files/..%5c..%5cv1%5cmessages', '/v1/files/%2e%2e%2f%2e%2e%2fv1%2fmessages', '/v1/files/..%252f..%252fv1%252fmessages', '/v1/tools/..%2f..%2fv1%2fmessages'];
    for (const variant of variants) {
      const before = hits.length;
      const res = await fetch('http://' + HOST + ':' + proxy.port + variant, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      await res.text();
      assert.equal(hits.length, before, variant + ' must not reach upstream');
      assert.ok([400, 403, 404].includes(res.status), variant + ' must be rejected, got ' + res.status);
    }
    const beforeControl = hits.length;
    const direct = await fetch('http://' + HOST + ':' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    await direct.text();
    assert.equal(direct.status, 200);
    assert.ok(hits.length === beforeControl + 1, 'control /v1/messages still proxies');
    const sent = hits[hits.length - 1].body;
    assert.ok(!sent.includes(CANARY) && sent.includes('[[GUARD_'), 'control request stays masked');
    const beforeOk = hits.length;
    const upload = await fetch('http://' + HOST + ':' + proxy.port + '/v1/files/upload', { method: 'POST', body: 'x' });
    await upload.text();
    const content = await fetch('http://' + HOST + ':' + proxy.port + '/v1/files/file_abc/content');
    await content.text();
    assert.equal(upload.status, 200, '/v1/files/<id> stays allowed');
    assert.equal(content.status, 200, '/v1/files/<id>/content stays allowed');
    assert.equal(hits.length, beforeOk + 2);
  } finally { await stop(proxy, mock); }
});

test('R2-SRV-03: Audit enforces 0600 on a pre-existing file and on the rotated copy', () => {
  const legacy = auditFile();
  fs.writeFileSync(legacy, '{"old":1}\n');
  fs.chmodSync(legacy, 0o644);
  new Audit(legacy).log({ probe: 1 });
  assert.equal(fs.statSync(legacy).mode & 0o777, 0o600, 'pre-existing 0644 audit becomes 0600 at startup');
  const rot = auditFile();
  fs.writeFileSync(rot, '{"old":1}\n');
  fs.chmodSync(rot, 0o644);
  new Audit(rot, { maxByBytes: 60 }).log({ pad: 'x'.repeat(80) });
  assert.equal(fs.statSync(rot).mode & 0o777, 0o600, 'fresh audit file is 0600');
  assert.equal(fs.statSync(rot + '.1').mode & 0o777, 0o600, 'rotated copy keeps 0600');
});

test('R2-SRV-04: audit records only the upstream origin, never the baseURL path', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { upstreams: { anthropic: { baseURL: mock.base }, openai: { baseURL: mock.base + '/v1' }, tools: { baseURL: mock.base + '/base' } }, auditFile: file }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/tools/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await res.text();
    const line = auditLines(file).find(l => l.dir === 'tools');
    assert.equal(line.upstream, mock.base);
  } finally { await stop(proxy, mock); }
});

test('R2-SRV-05: HEAD and 204/304 upstream replies keep their status instead of becoming 504', async () => {
  let upStatus = 200;
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (upStatus === 204) { res.writeHead(204); return res.end(); }
      if (upStatus === 304) { res.writeHead(304); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const proxy = await startServer(cfgFor(mock));
  const send = (method, p, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: proxy.port, method, path: p, agent: false, headers: body ? { 'content-type': 'application/json' } : undefined }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body);
  });
  try {
    assert.equal(await send('HEAD', '/v1/files/x'), 200);
    upStatus = 204;
    assert.equal(await send('DELETE', '/v1/files/x'), 204);
    assert.equal(await send('GET', '/v1/models'), 204);
    assert.equal(await send('POST', '/v1/messages', JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })), 204);
    upStatus = 304;
    assert.equal(await send('GET', '/v1/files/x'), 304);
  } finally { upStatus = 200; await stop(proxy, mock); }
});

test('R2-SRV-06: a request body timeout reaches the client as 408, not a bare socket reset', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); });
  const proxy = await startServer(cfgFor(mock, { bodyTimeoutMs: 150 }));
  try {
    const raw = await new Promise(resolve => {
      const sock = net.connect(proxy.port, HOST);
      let out = '';
      sock.on('connect', () => sock.write('POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:' + proxy.port + '\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{'));
      sock.on('data', d => { out += d.toString('latin1'); });
      sock.on('error', () => {});
      sock.on('close', () => resolve(out));
      setTimeout(() => { try { sock.destroy(); } catch {} resolve(out); }, 1500);
    });
    assert.match(raw.split('\r\n')[0] || '', /^HTTP\/1\.1 408/);
  } finally { await stop(proxy, mock); }
});

test('R2-SRV-07: config rejects userinfo/query and capped limits, warns on plain http to a remote host', async () => {
  const base = () => ({ upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9/v1' } } });
  assert.throws(() => normalizeConfig({ ...base(), upstreams: { anthropic: { baseURL: 'https://user:pass@a.example' }, openai: { baseURL: 'http://127.0.0.1:9/v1' } } }), /userinfo/);
  assert.throws(() => normalizeConfig({ ...base(), upstreams: { anthropic: { baseURL: 'https://a.example/?key=abc' }, openai: { baseURL: 'http://127.0.0.1:9/v1' } } }), /query/);
  assert.throws(() => normalizeConfig({ ...base(), maxBodyBytes: 2 ** 53 }), /maxBodyBytes/);
  assert.throws(() => normalizeConfig({ ...base(), maxBodyBytes: 1e9 }), /maxBodyBytes/);
  assert.throws(() => normalizeConfig({ ...base(), maxResponseBytes: 2 ** 53 }), /maxResponseBytes/);
  assert.throws(() => normalizeConfig({ ...base(), maxConcurrentRequests: 1000000 }), /maxConcurrentRequests/);
  assert.doesNotThrow(() => normalizeConfig(base()), 'loopback http stays valid');
  const warnings = [];
  const onWarning = w => warnings.push(w.message);
  process.on('warning', onWarning);
  try {
    normalizeConfig({ upstreams: { anthropic: { baseURL: 'http://round3-remote-' + process.pid + '.example' }, openai: { baseURL: 'http://127.0.0.1:9/v1' } } });
    await new Promise(r => setTimeout(r, 50));
  } finally { process.removeListener('warning', onWarning); }
  assert.ok(warnings.some(m => m.includes('round3-remote')), 'plain http to a remote host warns');
});

test('R2-SRV-08: audit mode forwards the client body byte-for-byte', async () => {
  const seen = [];
  const mock = await startMock((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { seen.push(b); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const raw = '{"messages":[{"role":"user","content":"hi"}],"seed":12345678901234567890,"dup":1,"dup":2,"inf":1e400,"nested":{"big":9007199254740993}}';
  const proxy = await startServer(cfgFor(mock, { mode: 'audit' }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
    await res.text();
    assert.equal(seen[0], raw);
  } finally { await stop(proxy, mock); }
});

test('R2-SRV-09: non-loopback Host/Origin is rejected and audited (DNS-rebinding)', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { auditFile: file }));
  const rawGet = headers => new Promise(resolve => {
    const sock = net.connect(proxy.port, HOST);
    let out = '';
    sock.on('connect', () => sock.write('GET / HTTP/1.1\r\n' + headers + '\r\nConnection: close\r\n\r\n'));
    sock.on('data', d => out += d.toString('latin1'));
    sock.on('close', () => resolve(out));
    sock.on('error', () => resolve(out));
    setTimeout(() => { try { sock.destroy(); } catch {} resolve(out); }, 800);
  });
  try {
    assert.match(await rawGet('Host: evil.example:8787'), /^HTTP\/1\.1 403/);
    assert.match(await rawGet('Host: 127.0.0.1:' + proxy.port), /^HTTP\/1\.1 200/);
    // a trailing-dot FQDN names the same loopback host
    assert.match(await rawGet('Host: localhost.:' + proxy.port), /^HTTP\/1\.1 200/);
    const evil = await fetch('http://' + HOST + ':' + proxy.port + '/', { headers: { origin: 'http://evil.example' } });
    const loop = await fetch('http://' + HOST + ':' + proxy.port + '/', { headers: { origin: 'http://127.0.0.1:' + proxy.port } });
    assert.equal(evil.status, 403);
    assert.equal(loop.status, 200);
    await evil.text();
    await loop.text();
    assert.ok(auditLines(file).some(l => l.rejected === 403), 'rejected host is audited');
  } finally { await stop(proxy, mock); }
});

test('R2-CORE-10: non-object messages entries are 400, not 500, and never reach upstream', async () => {
  let hits = 0;
  const mock = await startMock((req, res) => { hits++; req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
  const proxy = await startServer(cfgFor(mock));
  try {
    for (const body of ['{"messages":[null]}', '{"messages":[5]}', '{"messages":["x"]}']) {
      const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      await res.text();
      assert.equal(res.status, 400, body + ' is a 400');
    }
    assert.equal(hits, 0);
  } finally { await stop(proxy, mock); }
});

test('R2-SRV-10: invalid JSON 400, detector errors and a successful /v1/models are audited', async () => {
  const mock = await startMock((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); }); });
  const file = auditFile();
  const throwingVault = { loadWarnings: [], get size() { return 0; }, exactSpans() { throw new Error('detector boom'); }, register() { return null; }, restore() { return undefined; }, loadSecretFiles() { return 0; } };
  const proxy = await startServer(cfgFor(mock, { auditFile: file }), { vault: throwingVault });
  try {
    const bad = await fetch('http://' + HOST + ':' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    await bad.text();
    const det = await fetch('http://' + HOST + ':' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    await det.text();
    const lines = auditLines(file);
    assert.equal(bad.status, 400);
    assert.ok(lines.some(l => l.rejected === 400), 'invalid JSON is audited');
    assert.equal(det.status, 500);
    assert.ok(lines.some(l => l.dir === 'req' && (l.rejected === 500 || l.error === 'detector')), 'detector error is audited');
  } finally { await stop(proxy, mock); }
  const mock2 = await startMock((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); });
  const file2 = auditFile();
  const proxy2 = await startServer(cfgFor(mock2, { auditFile: file2 }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy2.port + '/v1/models');
    await res.text();
    assert.ok(auditLines(file2).some(l => l.dir === 'egress' && l.route === 'models'), 'models egress is audited');
  } finally { await stop(proxy2, mock2); }
});

test('health: exactly ok/guard/version/mode, no vaultSize', async () => {
  const mock = await startMock((req, res) => { res.end('{}'); });
  const proxy = await startServer(cfgFor(mock));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/');
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['configHash', 'guard', 'mode', 'ok', 'version']);
    assert.equal(body.ok, true);
    assert.equal(body.guard, 'llm-guard');
    assert.equal(body.mode, 'mask');
  } finally { await stop(proxy, mock); }
});

test('SSE2-5: a slow client still receives every frame (upstream is paused on res.write backpressure)', async () => {
  const FRAMES = 400;
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < FRAMES; i++) res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(1500) }, finish_reason: null }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  const proxy = await startServer(cfgFor(mock));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    let total = '';
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += Buffer.from(value).toString('utf8');
      await new Promise(r => setTimeout(r, 1));
    }
    assert.equal((total.match(/data: \{/g) || []).length, FRAMES);
    assert.ok(total.includes('[DONE]'));
  } finally { await stop(proxy, mock); }
});

test('R2-SRV-11: HOP set names expect, not the dead exect typo', () => {
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(src.includes("'expect'"));
  assert.ok(!src.includes("'exect'"));
});
test('SSE2-9: [DONE] ends the upstream read while a keep-alive gateway holds the socket open', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
      // no res.end(): the gateway keeps the connection open after the terminal frame
    });
  });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { upstreamTimeoutMs: 2000, auditFile: file }));
  try {
    const res = await Promise.race([
      fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not end after [DONE]')), 1500)),
    ]);
    const raw = await res.text();
    assert.ok(raw.includes('[DONE]'));
    assert.ok(!raw.includes('event: error'), 'a completed stream must not report an error');
    const egress = auditLines(file).find(l => l.dir === 'egress' && l.streamed === true);
    assert.ok(egress && !egress.aborted, 'completed stream is not marked aborted');
  } finally { await stop(proxy, mock); }
});

test('SSE2-9: message_stop ends the upstream read while a keep-alive gateway holds the socket open', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }) + '\n\n');
      res.write('data: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
      // no res.end()
    });
  });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { upstreamTimeoutMs: 2000, auditFile: file }));
  try {
    const res = await Promise.race([
      fetch('http://' + HOST + ':' + proxy.port + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not end after message_stop')), 1500)),
    ]);
    const raw = await res.text();
    assert.ok(raw.includes('message_stop'));
    assert.ok(!raw.includes('event: error'));
    const egress = auditLines(file).find(l => l.dir === 'egress' && l.streamed === true);
    assert.ok(egress && !egress.aborted, 'completed stream is not marked aborted');
  } finally { await stop(proxy, mock); }
});

test('SSE2-10: a truncated stream flushes its holdback before the error frame', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'tail [' }, finish_reason: null }] }) + '\n\n');
      setTimeout(() => res.destroy(), 30);
    });
  });
  const proxy = await startServer(cfgFor(mock, { upstreamTimeoutMs: 5000 }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    const raw = await res.text();
    const errAt = raw.indexOf('event: error');
    const tailAt = raw.indexOf('"content":"tail "');
    assert.ok(errAt !== -1, 'truncated stream is reported');
    assert.ok(tailAt !== -1, 'the held-back tail was flushed');
    assert.ok(tailAt < errAt, 'the flushed tail comes before the error frame');
    assert.equal(raw.slice(errAt).includes('"content"'), false, 'nothing is delivered after the error frame');
  } finally { await stop(proxy, mock); }
});

test('SSE2-11: upstreamTimeoutMs is an idle timeout, a healthy long stream is not cut off', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < 6; i++) {
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: String(i) }, finish_reason: null }] }) + '\n\n');
        await new Promise(r => setTimeout(r, 100));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { upstreamTimeoutMs: 400, auditFile: file }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    const raw = await res.text();
    assert.ok(raw.includes('[DONE]'), 'the stream ran past the wall-clock timeout while data kept flowing');
    assert.ok(!raw.includes('event: error'), 'no false abort of a healthy stream');
    const egress = auditLines(file).find(l => l.dir === 'egress' && l.streamed === true);
    assert.ok(egress && !egress.aborted);
  } finally { await stop(proxy, mock); }
});
test('R3-REV-04: a stalled SSE client is dropped after the drain timeout and frees the concurrency slot', async () => {
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < 400; i++) {
        if (res.destroyed) return;
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'x'.repeat(8000) }, finish_reason: null }] }) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    });
  });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { maxConcurrentRequests: 1, upstreamTimeoutMs: 300, auditFile: file }));
  const chatBody = JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const sock = net.connect(proxy.port, HOST);
  try {
    sock.on('error', () => {});
    await new Promise(r => sock.on('connect', r));
    sock.pause(); // a client that never reads the response
    sock.write('POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:' + proxy.port + '\r\nContent-Type: application/json\r\nContent-Length: ' + Buffer.byteLength(chatBody) + '\r\n\r\n' + chatBody);
    await new Promise(r => setTimeout(r, 1200));
    const health = await fetch('http://' + HOST + ':' + proxy.port + '/');
    await health.text();
    assert.equal(health.status, 200, 'a stalled stream must not keep the only concurrency slot');
    const egress = auditLines(file).find(l => l.dir === 'egress' && l.streamed === true);
    assert.ok(egress && egress.aborted === true, 'stalled stream is audited as aborted');
    assert.equal(egress.reason, 'client_stalled');
  } finally {
    try { sock.destroy(); } catch {}
    await stop(proxy, mock);
  }
});

test('R3-REV-04: a slow but draining SSE client is not dropped', async () => {
  const FRAMES = 200;
  const mock = await startMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < FRAMES; i++) res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'y'.repeat(4000) }, finish_reason: null }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  const file = auditFile();
  const proxy = await startServer(cfgFor(mock, { bodyTimeoutMs: 800, upstreamTimeoutMs: 5000, auditFile: file }));
  try {
    const res = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    let total = '';
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += Buffer.from(value).toString('utf8');
      await new Promise(r => setTimeout(r, 5)); // slow reader, but it always drains well inside the 800 ms cap
    }
    assert.equal((total.match(/data: \{/g) || []).length, FRAMES);
    assert.ok(total.includes('[DONE]'));
    assert.ok(!total.includes('event: error'), 'a draining client must not be reported as stalled');
    const egress = auditLines(file).find(l => l.dir === 'egress' && l.streamed === true);
    assert.ok(egress && !egress.aborted);
  } finally { await stop(proxy, mock); }
});