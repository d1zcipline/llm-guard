import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';

// Canary values are fabricated, not real credentials.
const AWS = 'AKIACANARY0000000000';
const PWD = 'CanaryPassw0rd!secret';
const EMAIL = 'canary@example.com';
const HOST = '127.0.0.1';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const canaryFile = path.join(tmpDir, 'canary-secrets.txt');
fs.writeFileSync(canaryFile, [
  '# Canary values for integration tests. NOT real credentials.',
  'AWS=' + AWS,
  'PASSWORD=' + PWD,
  'EMAIL=' + EMAIL,
  '',
].join('\n'));

const tick = () => new Promise(r => setTimeout(r, 0));
const frame = ev => 'data: ' + JSON.stringify(ev) + '\n\n';

// ---- mock upstream: records every received body, echoes masked text back ----

async function startMock() {
  const requests = [];
  const upstreamAborts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('error', () => res.destroy());
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url: req.url, body });
      mockRoute(req, res, body).catch(() => res.destroy());
    });
    // premature close = the guard aborted the upstream fetch (client disconnect or hang timeout)
    res.on('close', () => { if (!res.writableEnded) upstreamAborts.push(Date.now()); });
  });
  await new Promise(r => server.listen(0, HOST, r));
  return { server, requests, upstreamAborts, port: server.address().port };
}

async function mockRoute(req, res, body) {
  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'model-canary' }] }));
  }
  if (req.method === 'POST' && req.url === '/v1/chat/completions') return mockOpenAI(res, body);
  if (req.method === 'POST' && req.url === '/v1/messages') return mockAnthropic(res, body);
  if (req.url === '/v1/files' || req.url.startsWith('/v1/files/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'file-canary', bytes: body.length }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'mock: no route ' + req.url } }));
}

function openAIEcho(body) {
  const userMsg = (body.messages || []).find(m => typeof m.content === 'string');
  const tc = (body.messages || []).flatMap(m => m.tool_calls || []).find(t => t.function?.arguments !== undefined);
  return { content: userMsg ? userMsg.content : '', args: tc ? tc.function.arguments : null };
}

async function mockOpenAI(res, bodyBuf) {
  const body = JSON.parse(bodyBuf.toString('utf8'));
  const echo = openAIEcho(body);
  // model suffixes steer the mock: -json forces a JSON reply despite stream:true, -abort cuts the SSE mid-flight
  if (body.model === 'gpt-canary-429') {
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '42', 'x-request-id': 'req-canary-1' });
    return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  }
  if (body.model === 'gpt-canary-text') {
    res.writeHead(200, { 'content-type': 'text/plain', 'x-request-id': 'req-canary-2' });
    return res.end(echo.content);
  }
  if (body.model === 'gpt-canary-broken') {
    // choices is not iterable: restoreOpenAIResponse throws, the fallback must keep the JSON parseable
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ choices: 5, note: echo.content }));
  }
  if (body.model === 'gpt-canary-hangjson') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return; // headers only, the body never arrives
  }
  if (body.model === 'gpt-canary-hangsse') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(frame({ choices: [{ index: 0, delta: { role: 'assistant', content: 'x' }, finish_reason: null }] }));
    return; // stream stays open until the guard aborts it
  }
  if (body.model === 'gpt-canary-slowstart') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.flushHeaders(); // upstream announces the stream before producing the first delta
    await new Promise(r => setTimeout(r, 250)); // silence between headers and the first delta
    res.write(frame({ choices: [{ index: 0, delta: { role: 'assistant', content: 'x' }, finish_reason: null }] }));
    res.write('data: [DONE]\n\n');
    return res.end();
  }
  if (body.stream === true && body.model !== 'gpt-canary-json') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const events = [];
    for (const ch of echo.content) events.push({ choices: [{ index: 0, delta: { role: 'assistant', content: ch }, finish_reason: null }] });
    if (echo.args !== null) {
      events.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'bash', arguments: '' } }] }, finish_reason: null }] });
      for (const ch of echo.args) events.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ch } }] }, finish_reason: null }] });
    }
    if (body.model !== 'gpt-canary-abort') events.push({ choices: [{ index: 0, delta: {}, finish_reason: echo.args !== null ? 'tool_calls' : 'stop' }] });
    for (const ev of events) { res.write(frame(ev)); await tick(); }
    if (body.model === 'gpt-canary-abort') {
      await new Promise(r => setTimeout(r, 20));
      return res.destroy();
    }
    res.write('data: [DONE]\n\n');
    return res.end();
  }
  const message = { role: 'assistant', content: echo.content };
  if (echo.args !== null) message.tool_calls = [{ id: 't1', type: 'function', function: { name: 'bash', arguments: echo.args } }];
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'cmpl-canary', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: echo.args !== null ? 'tool_calls' : 'stop' }] }));
}

function anthropicEcho(body) {
  const sys = typeof body.system === 'string' ? body.system
    : Array.isArray(body.system) ? body.system.map(b => b.text || '').join(' ') : '';
  const blocks = (body.messages || []).flatMap(m => Array.isArray(m.content) ? m.content : []);
  const userText = blocks.filter(b => b.type === 'text').map(b => b.text || '').join(' ');
  const tu = blocks.find(b => b.type === 'tool_use');
  return { text: (sys ? sys + ' ' : '') + userText, input: tu ? tu.input : null };
}

async function mockAnthropic(res, bodyBuf) {
  const body = JSON.parse(bodyBuf.toString('utf8'));
  const echo = anthropicEcho(body);
  if (body.stream === true) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const events = [{ type: 'message_start' }];
    for (const ch of echo.text) events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ch } });
    if (echo.input !== null) {
      events.push({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu1', name: 'bash', input: {} } });
      for (const ch of JSON.stringify(echo.input)) events.push({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: ch } });
      events.push({ type: 'content_block_stop', index: 1 });
    }
    events.push({ type: 'message_stop' });
    for (const ev of events) { res.write(frame(ev)); await tick(); }
    return res.end();
  }
  const content = [{ type: 'text', text: echo.text }];
  if (echo.input !== null) content.push({ type: 'tool_use', id: 'tu1', name: 'bash', input: echo.input });
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'msg-canary', type: 'message', role: 'assistant', content }));
}

// ---- guard environment ----

let envSeq = 0;
async function startEnv({ toolsUpstream = false, ...overrides } = {}) {
  const mock = await startMock();
  const auditFile = path.join(tmpDir, 'audit-' + process.pid + '-' + (++envSeq) + '.jsonl');
  fs.rmSync(auditFile, { force: true });
  const base = 'http://' + HOST + ':' + mock.port;
  if (toolsUpstream) overrides.upstreams = { anthropic: { baseURL: base }, openai: { baseURL: base + '/v1' }, tools: { baseURL: base } };
  const cfg = {
    port: 0,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: base }, openai: { baseURL: base + '/v1' } },
    secretFiles: [canaryFile],
    allowlist: [],
    blockTypes: [],
    maxBodyBytes: 1024 * 1024,
    upstreamTimeoutMs: 5000,
    auditFile,
    ...overrides,
  };
  const env = await startServer(cfg);
  return { ...env, mock, auditFile };
}

async function stopEnv(env) {
  env.server.closeAllConnections?.();
  env.mock.server.closeAllConnections?.();
  await env.close();
  await new Promise(r => env.mock.server.close(r));
}

const post = (port, p, body, headers = {}, signal) =>
  fetch('http://' + HOST + ':' + port + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, signal });

function sseData(raw) {
  const events = [];
  for (const block of raw.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (d && d !== '[DONE]') events.push(JSON.parse(d));
    }
  }
  return events;
}

async function waitFor(cond, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise(r => setTimeout(r, 10));
  }
  return cond();
}

// ---- tests ----

test('openai non-stream: canary masked outbound, restored in content and tool_calls', async () => {
  const env = await startEnv();
  try {
    const reqBody = {
      model: 'gpt-canary',
      messages: [
        { role: 'user', content: 'deploy with key ' + AWS + ' and password=' + PWD },
        { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'echo ' + AWS }) } }] },
      ],
    };
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify(reqBody));
    assert.equal(res.status, 200);

    const sent = env.mock.requests.find(r => r.url === '/v1/chat/completions');
    assert.ok(sent, 'mock got request');
    const sentRaw = sent.body.toString('utf8');
    assert.ok(!sentRaw.includes(AWS), 'upstream must not see AWS canary');
    assert.ok(!sentRaw.includes(PWD), 'upstream must not see password canary');
    assert.ok(sentRaw.includes('[[GUARD_'), 'upstream got placeholder');
    const sentJson = JSON.parse(sentRaw);
    assert.ok(sentJson.messages[1].tool_calls[0].function.arguments.includes('[[GUARD_'));

    const out = await res.json();
    const msg = out.choices[0].message;
    assert.equal(msg.content, 'deploy with key ' + AWS + ' and password=' + PWD);
    assert.equal(JSON.parse(msg.tool_calls[0].function.arguments).command, 'echo ' + AWS);
    assert.ok(!JSON.stringify(out).includes('[[GUARD_'), 'no placeholder leaks to client');
  } finally { await stopEnv(env); }
});

test('openai stream: 1-char deltas restore canary, upstream never sees it', async () => {
  const env = await startEnv();
  try {
    const content = 'rotate key ' + AWS + ' now password=' + PWD;
    const argsStr = JSON.stringify({ command: 'echo ' + AWS });
    const reqBody = {
      model: 'gpt-canary', stream: true,
      messages: [
        { role: 'user', content },
        { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'bash', arguments: argsStr } }] },
      ],
    };
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify(reqBody));
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    const raw = await res.text();
    assert.ok(raw.includes('[DONE]'));

    const sentRaw = env.mock.requests.find(r => r.url === '/v1/chat/completions').body.toString('utf8');
    assert.ok(!sentRaw.includes(AWS) && !sentRaw.includes(PWD));
    assert.ok(sentRaw.includes('[[GUARD_'));

    assert.ok(!raw.includes('[[GUARD_'), 'no placeholder leaks to client');
    let text = '', acc = '';
    for (const ev of sseData(raw)) {
      const delta = ev.choices?.[0]?.delta;
      if (typeof delta?.content === 'string') text += delta.content;
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) if (typeof tc.function?.arguments === 'string') acc += tc.function.arguments;
      }
    }
    assert.equal(text, content);
    assert.equal(JSON.parse(acc).command, 'echo ' + AWS);
    assert.ok(raw.includes(AWS), 'restored canary reaches client');
  } finally { await stopEnv(env); }
});

function anthropicReqBody(stream) {
  return {
    model: 'claude-canary', stream,
    system: 'notify ' + EMAIL,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'use ' + AWS + ' and password=' + PWD }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'bash', input: { command: 'echo ' + AWS, contact: EMAIL } }] },
    ],
  };
}

test('anthropic non-stream: system, text blocks and tool_use.input masked then restored', async () => {
  const env = await startEnv();
  try {
    const res = await post(env.port, '/v1/messages', JSON.stringify(anthropicReqBody(undefined)));
    assert.equal(res.status, 200);

    const sentRaw = env.mock.requests.find(r => r.url === '/v1/messages').body.toString('utf8');
    assert.ok(!sentRaw.includes(AWS) && !sentRaw.includes(PWD) && !sentRaw.includes(EMAIL));
    assert.ok(sentRaw.includes('[[GUARD_'));
    const sentJson = JSON.parse(sentRaw);
    assert.ok(sentJson.system.includes('[[GUARD_'));
    assert.ok(sentJson.messages[1].content[0].input.command.includes('[[GUARD_'));

    const out = await res.json();
    assert.equal(out.content[0].type, 'text');
    assert.ok(out.content[0].text.includes(EMAIL));
    assert.ok(out.content[0].text.includes(AWS));
    assert.ok(out.content[0].text.includes(PWD));
    assert.deepEqual(out.content[1].input, { command: 'echo ' + AWS, contact: EMAIL });
    assert.ok(!JSON.stringify(out).includes('[[GUARD_'));
  } finally { await stopEnv(env); }
});

test('anthropic stream: text_delta and input_json_delta 1-char deltas restore canary', async () => {
  const env = await startEnv();
  try {
    const res = await post(env.port, '/v1/messages', JSON.stringify(anthropicReqBody(true)));
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    const raw = await res.text();

    const sentRaw = env.mock.requests.find(r => r.url === '/v1/messages').body.toString('utf8');
    assert.ok(!sentRaw.includes(AWS) && !sentRaw.includes(PWD) && !sentRaw.includes(EMAIL));
    assert.ok(sentRaw.includes('[[GUARD_'));

    assert.ok(!raw.includes('[[GUARD_'));
    const events = sseData(raw);
    assert.ok(events.some(e => e.type === 'message_start'));
    assert.ok(events.some(e => e.type === 'message_stop'));
    let text = '', acc = '';
    for (const ev of events) {
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') text += ev.delta.text;
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') acc += ev.delta.partial_json;
    }
    assert.ok(text.includes(EMAIL));
    assert.ok(text.includes(AWS));
    assert.ok(text.includes(PWD));
    assert.deepEqual(JSON.parse(acc), { command: 'echo ' + AWS, contact: EMAIL });
  } finally { await stopEnv(env); }
});

test('/v1/files POST passthrough: body unscanned, response and audit warning', async () => {
  const env = await startEnv();
  try {
    const fileBody = 'plain file bytes with ' + AWS + ' inside';
    const res = await post(env.port, '/v1/files', fileBody, { 'content-type': 'application/octet-stream' });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.id, 'file-canary');
    assert.equal(out.bytes, Buffer.byteLength(fileBody));

    const sent = env.mock.requests.find(r => r.url === '/v1/files');
    assert.ok(sent, 'mock got files request');
    assert.equal(sent.body.toString('utf8'), fileBody, 'passthrough body is byte-identical');

    const lines = fs.readFileSync(env.auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const filesLine = lines.find(l => l.dir === 'files');
    assert.ok(filesLine, 'files passthrough logged');
    assert.equal(filesLine.warning, 'file content unscanned');
  } finally { await stopEnv(env); }
});

test('unknown POST /v1/embeddings is rejected with 403 before upstream', async () => {
  const env = await startEnv();
  try {
    const res = await post(env.port, '/v1/embeddings', JSON.stringify({ input: 'x', model: 'e' }));
    assert.equal(res.status, 403);
    const out = await res.json();
    assert.ok(out.error?.message);
    assert.equal(env.mock.requests.length, 0, 'request never reached upstream');
  } finally { await stopEnv(env); }
});

test('mask mode serializes the parsed body so a duplicate JSON key cannot hide a secret', async () => {
  const env = await startEnv();
  try {
    // JSON.parse keeps only the last "messages": forwarding the raw bytes would send the shadowed secret
    // to the provider unseen and unmasked.
    const rawBody = '{"model":"gpt-canary","messages":[{"role":"user","content":"key ' + AWS + ' end"}],"messages":[]}';
    const res = await post(env.port, '/v1/chat/completions', rawBody);
    assert.equal(res.status, 200);
    const sent = env.mock.requests.find(r => r.url === '/v1/chat/completions').body.toString('utf8');
    assert.ok(!sent.includes(AWS), 'shadowed duplicate must not reach upstream');
    assert.deepEqual(JSON.parse(sent), { model: 'gpt-canary', messages: [] });
  } finally { await stopEnv(env); }
});

test('audit mode: canary passes through unmasked, detections logged to audit.jsonl', async () => {
  const env = await startEnv({ mode: 'audit' });
  try {
    const reqBody = { model: 'gpt-canary', messages: [{ role: 'user', content: 'check ' + AWS + ' password=' + PWD + ' mail ' + EMAIL }] };
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify(reqBody));
    assert.equal(res.status, 200);

    const sentRaw = env.mock.requests.find(r => r.url === '/v1/chat/completions').body.toString('utf8');
    assert.ok(sentRaw.includes(AWS), 'audit mode forwards canary to upstream');
    assert.ok(!sentRaw.includes('[[GUARD_'));

    const out = await res.json();
    assert.ok(out.choices[0].message.content.includes(AWS), 'response unchanged in audit mode');

    const lines = fs.readFileSync(env.auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const reqLine = lines.find(l => l.dir === 'req' && l.route === 'openai');
    assert.ok(reqLine, 'request logged');
    assert.equal(reqLine.mode, 'audit');
    assert.ok(reqLine.detections > 0, 'detections counted');
  } finally { await stopEnv(env); }
});

test('GET / health and GET /v1/models proxying', async () => {
  const env = await startEnv();
  try {
    const h = await fetch('http://' + HOST + ':' + env.port + '/');
    assert.equal(h.status, 200);
    const hj = await h.json();
    assert.equal(hj.ok, true);
    assert.equal(hj.guard, 'llm-guard');
    assert.equal(typeof hj.version, 'string');
    assert.equal(hj.mode, 'mask');
    assert.ok(!('vaultSize' in hj), 'health no longer exposes vaultSize');

    const m = await fetch('http://' + HOST + ':' + env.port + '/v1/models');
    assert.equal(m.status, 200);
    const mj = await m.json();
    assert.equal(mj.data[0].id, 'model-canary');
    assert.ok(env.mock.requests.some(r => r.url === '/v1/models'), 'models fetched from upstream');
  } finally { await stopEnv(env); }
});

test('stream:true but upstream replies JSON: restored as JSON, not swallowed by SSE path', async () => {
  const env = await startEnv();
  try {
    const reqBody = { model: 'gpt-canary-json', stream: true, messages: [{ role: 'user', content: 'key ' + AWS }] };
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify(reqBody));
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('application/json'), 'JSON reply stays JSON');
    const out = await res.json();
    assert.equal(out.choices[0].message.content, 'key ' + AWS);
    assert.ok(!JSON.stringify(out).includes('[[GUARD_'));
    const sentRaw = env.mock.requests.find(r => r.url === '/v1/chat/completions').body.toString('utf8');
    assert.ok(!sentRaw.includes(AWS));
    assert.ok(sentRaw.includes('[[GUARD_'));
  } finally { await stopEnv(env); }
});

test('upstream SSE aborted mid-flight: holdback buffer is flushed and restored, not lost', async () => {
  const env = await startEnv();
  try {
    const content = 'rotate key ' + AWS + ' tail';
    const reqBody = { model: 'gpt-canary-abort', stream: true, messages: [{ role: 'user', content }] };
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify(reqBody));
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.ok(!raw.includes('[[GUARD_'), 'no placeholder leaks to client');
    let text = '';
    for (const ev of sseData(raw)) {
      const delta = ev.choices?.[0]?.delta;
      if (typeof delta?.content === 'string') text += delta.content;
    }
    assert.equal(text, content, 'delivered prefix incl. restored canary and flushed tail');
    const sentRaw = env.mock.requests.find(r => r.url === '/v1/chat/completions').body.toString('utf8');
    assert.ok(!sentRaw.includes(AWS));
  } finally { await stopEnv(env); }
});

test('413 is delivered to the client and audited, not ECONNRESET (H-4)', async () => {
  const env = await startEnv({ maxBodyBytes: 512 });
  try {
    for (let i = 0; i < 5; i++) {
      const big = JSON.stringify({ model: 'gpt-canary', messages: [{ role: 'user', content: 'x'.repeat(2048) }] });
      const res = await post(env.port, '/v1/chat/completions', big);
      assert.equal(res.status, 413);
      const out = await res.json();
      assert.equal(out.error?.message, 'body too large');
    }
    assert.equal(env.mock.requests.length, 0, 'oversized request never reached upstream');
    const lines = fs.readFileSync(env.auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.filter(l => l.dir === 'req' && l.rejected === 413).length, 5, 'each rejection audited');
  } finally { await stopEnv(env); }
});

test('/v1/tools/* is routed to the configured tools upstream and audited (H-2)', async () => {
  const env = await startEnv({ toolsUpstream: true });
  try {
    const res = await post(env.port, '/v1/tools/call', JSON.stringify({ q: 'x' }));
    assert.equal(res.status, 404); // mock has no tools route, but it answered
    const sent = env.mock.requests.find(r => r.url === '/v1/tools/call');
    assert.ok(sent, 'tools request reached the configured mock upstream');
    assert.equal(JSON.parse(sent.body.toString('utf8')).q, 'x');
    const lines = fs.readFileSync(env.auditFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const toolsLine = lines.find(l => l.dir === 'tools');
    assert.ok(toolsLine, 'tools passthrough logged');
    assert.equal(toolsLine.upstream, 'http://' + HOST + ':' + env.mock.port);
  } finally { await stopEnv(env); }
});

test('client disconnect mid-stream aborts the upstream fetch (M-6)', async () => {
  const env = await startEnv();
  try {
    const ac = new AbortController();
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-hangsse', stream: true, messages: [{ role: 'user', content: 'hi' }] }), {}, ac.signal);
    const reader = res.body.getReader();
    await reader.read();
    const tAbort = Date.now();
    ac.abort();
    assert.ok(await waitFor(() => env.mock.upstreamAborts.length > 0, 2000), 'upstream connection closed after client abort');
    assert.ok(env.mock.upstreamAborts[0] - tAbort < 2000, 'aborted well before the 5s upstream timeout');
    await reader.cancel().catch(() => {});
  } finally { await stopEnv(env); }
});

test('upstream body hang after headers (non-stream) returns 504, not 500 (M-8)', async () => {
  const env = await startEnv({ upstreamTimeoutMs: 200 });
  try {
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-hangjson', messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(res.status, 504);
    const out = await res.json();
    assert.equal(out.error?.message, 'upstream timeout or unreachable');
  } finally { await stopEnv(env); }
});

test('upstream stream hang after the first frame ends the response gracefully (M-8)', async () => {
  const env = await startEnv({ upstreamTimeoutMs: 200 });
  try {
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-hangsse', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(res.status, 200);
    const raw = await Promise.race([res.text(), new Promise((_, rej) => setTimeout(() => rej(new Error('stream never ended')), 2000))]);
    assert.ok(raw.includes('content":"x"'), 'delivered frame kept');
    assert.ok(!raw.includes('[[GUARD_'));
  } finally { await stopEnv(env); }
});

test('SSE headers reach the client before the first upstream delta (M-7)', async () => {
  const env = await startEnv();
  try {
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-slowstart', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    const tHeaders = Date.now();
    const reader = res.body.getReader();
    await reader.read();
    assert.ok(Date.now() - tHeaders >= 150, 'headers arrived before the first delta');
    await reader.cancel().catch(() => {});
  } finally { await stopEnv(env); }
});

test('upstream 429: retry-after and x-request-id are relayed to the client', async () => {
  const env = await startEnv();
  try {
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-429', messages: [{ role: 'user', content: 'key ' + AWS }] }));
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '42');
    assert.equal(res.headers.get('x-request-id'), 'req-canary-1');
    const out = await res.json();
    assert.equal(out.error?.message, 'rate limited');
  } finally { await stopEnv(env); }
});

test('non-JSON 200 passes through with the upstream content-type, not a JSON string wrapper', async () => {
  const env = await startEnv();
  try {
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-text', messages: [{ role: 'user', content: 'key ' + AWS }] }));
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/plain'), 'upstream content-type kept');
    assert.equal(res.headers.get('x-request-id'), 'req-canary-2');
    const text = await res.text();
    assert.equal(text, 'key ' + AWS, 'raw body restored, not JSON-quoted');
  } finally { await stopEnv(env); }
});

test('restoreFn failure: fallback keeps JSON valid with a quote-containing secret', async () => {
  const QUO = 'se"cr' + 'et42'; // inner quote breaks a naive raw restore inside JSON
  const quoteFile = path.join(tmpDir, 'quote-secret-' + process.pid + '.txt');
  fs.writeFileSync(quoteFile, 'QUOTED=' + QUO + '\n');
  const env = await startEnv({ secretFiles: [quoteFile] });
  try {
    const res = await post(env.port, '/v1/chat/completions', JSON.stringify({ model: 'gpt-canary-broken', messages: [{ role: 'user', content: 'use ' + QUO }] }));
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('application/json'));
    const out = await res.json(); // parses only when the secret was JSON-escaped on restore
    assert.equal(out.note, 'use ' + QUO);
  } finally { await stopEnv(env); }
});
