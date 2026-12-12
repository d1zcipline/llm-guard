import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { startServer } from '../src/server.js';
import { normalizeConfig } from '../src/config.js';
import { assertMode } from './support/platform.js';

// Named upstreams: /r/<name>/... must select the configured provider, never the protocol default.
const HOST = '127.0.0.1';
const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
let seq = 0;
const tmpFile = prefix => path.join(tmpDir, prefix + '-' + process.pid + '-' + (++seq));

function startMock(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, HOST, () => resolve({ server, port: server.address().port, base: 'http://' + HOST + ':' + server.address().port }));
  });
}

const baseConfig = extra => ({
  port: 0,
  mode: 'mask',
  upstreams: { openai: { baseURL: 'http://127.0.0.1:1/v1' }, anthropic: { baseURL: 'http://127.0.0.1:1' } },
  secretFiles: [],
  auditFile: tmpFile('audit'),
  ...extra,
});

const cfgFor = (openai, anthropic, extra = {}) => baseConfig({
  upstreams: { openai: { baseURL: openai.base + '/v1' }, anthropic: { baseURL: anthropic.base } },
  ...extra,
});

async function start(openai, anthropic, extra = {}) {
  const tokenFile = tmpFile('token');
  const cfg = cfgFor(openai, anthropic, extra);
  const proxy = await startServer(cfg, { tokenFile });
  return { proxy, cfg, tokenFile };
}

async function stop(proxy, ...mocks) {
  proxy.server.closeAllConnections?.();
  await proxy.close();
  for (const mock of mocks) {
    mock.server.closeAllConnections?.();
    await new Promise(r => mock.server.close(r));
  }
}

function jsonMock(handler) {
  return startMock((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => handler(req, res, body));
  });
}

const chatBody = () => JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] });
const openaiReply = text => JSON.stringify({ choices: [{ message: { role: 'assistant', content: text } }] });

test('named openai route reaches its own upstream and bypasses the protocol default', async () => {
  const seen = [];
  const fallback = await jsonMock((req, res) => { seen.push('fallback'); res.end(openaiReply('fallback')); });
  const route = await jsonMock((req, res) => { seen.push(req.url); res.end(openaiReply('route')); });
  const { proxy } = await start(fallback, fallback, { routes: { deepseek: { protocol: 'openai', baseURL: route.base } } });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/r/deepseek/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody(),
    });
    assert.equal(resp.status, 200);
    assert.equal((await resp.json()).choices[0].message.content, 'route');
    assert.deepEqual(seen, ['/chat/completions']);
  } finally { await stop(proxy, fallback, route); }
});

test('default routes still use the protocol upstream when named routes exist', async () => {
  const defaultSeen = [];
  const defaultMock = await jsonMock((req, res) => { defaultSeen.push(req.url); res.end(openaiReply('default')); });
  const route = await jsonMock((req, res) => res.end(openaiReply('route')));
  const { proxy } = await start(defaultMock, defaultMock, { routes: { deepseek: { protocol: 'openai', baseURL: route.base } } });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody(),
    });
    assert.equal((await resp.json()).choices[0].message.content, 'default');
    assert.deepEqual(defaultSeen, ['/v1/chat/completions']);
  } finally { await stop(proxy, defaultMock, route); }
});

test('named route /v1/models asks that upstream, not the openai default', async () => {
  const fallback = await jsonMock((req, res) => res.end(JSON.stringify({ data: [{ id: 'qwen-default' }] })));
  const route = await jsonMock((req, res) => {
    assert.equal(req.url, '/models');
    res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
  });
  const { proxy } = await start(fallback, fallback, { routes: { deepseek: { protocol: 'openai', baseURL: route.base } } });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/r/deepseek/v1/models');
    assert.equal(resp.status, 200);
    assert.deepEqual((await resp.json()).data, [{ id: 'deepseek-flash' }]);
  } finally { await stop(proxy, fallback, route); }
});

test('unknown route is 404 fail-closed and never reaches an upstream', async () => {
  let hits = 0;
  const mock = await jsonMock((req, res) => { hits++; res.end('{}'); });
  const { proxy } = await start(mock, mock, { routes: { deepseek: { protocol: 'openai', baseURL: mock.base } } });
  try {
    for (const url of ['/r/nope/v1/models', '/r/', '/r/deepseek']) {
      const resp = await fetch('http://' + HOST + ':' + proxy.port + url);
      assert.equal(resp.status, 404, url);
    }
    assert.equal(hits, 0);
  } finally { await stop(proxy, mock); }
});

test('a named route rejects the other protocol instead of crossing providers', async () => {
  const mock = await jsonMock((req, res) => res.end('{}'));
  const { proxy } = await start(mock, mock, { routes: {
    deepseek: { protocol: 'openai', baseURL: mock.base },
    claude: { protocol: 'anthropic', baseURL: mock.base },
  } });
  try {
    const wrongOpenai = await fetch('http://' + HOST + ':' + proxy.port + '/r/deepseek/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody(),
    });
    assert.equal(wrongOpenai.status, 403);
    const wrongAnthropic = await fetch('http://' + HOST + ':' + proxy.port + '/r/claude/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody(),
    });
    assert.equal(wrongAnthropic.status, 403);
    const models = await fetch('http://' + HOST + ':' + proxy.port + '/r/claude/v1/models');
    assert.equal(models.status, 403);
  } finally { await stop(proxy, mock); }
});

test('named routes do not inherit the global tools passthrough', async () => {
  let routeHits = 0, toolsHits = 0;
  const route = await jsonMock((req, res) => { routeHits++; res.end('{}'); });
  const tools = await jsonMock((req, res) => { toolsHits++; res.end('{}'); });
  const cfg = baseConfig({
    upstreams: { openai: { baseURL: route.base + '/v1' }, anthropic: { baseURL: route.base }, tools: { baseURL: tools.base } },
    routes: { deepseek: { protocol: 'openai', baseURL: route.base } },
  });
  const proxy = await startServer(cfg, { tokenFile: tmpFile('token') });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/r/deepseek/v1/tools/search', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(resp.status, 403);
    assert.equal(routeHits, 0);
    assert.equal(toolsHits, 0);
  } finally { await stop(proxy, route, tools); }
});

test('named anthropic route keeps /v1/messages and its own upstream', async () => {
  const fallback = await jsonMock((req, res) => res.end(JSON.stringify({ content: [{ type: 'text', text: 'fallback' }] })));
  const route = await jsonMock((req, res) => {
    assert.equal(req.url, '/v1/messages');
    res.end(JSON.stringify({ content: [{ type: 'text', text: 'claude-route' }] }));
  });
  const { proxy } = await start(fallback, fallback, { routes: { claude: { protocol: 'anthropic', baseURL: route.base } } });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/r/claude/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody(),
    });
    assert.equal(resp.status, 200);
    assert.equal((await resp.json()).content[0].text, 'claude-route');
  } finally { await stop(proxy, fallback, route); }
});

test('named route forwards credentials and keeps query strings on passthrough paths', async () => {
  const route = await jsonMock((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer canary');
    assert.equal(req.url, '/v1/files/abc?download=1');
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end('file-body');
  });
  const fallback = await jsonMock((req, res) => res.end('default'));
  const { proxy } = await start(fallback, fallback, { routes: { docs: { protocol: 'anthropic', baseURL: route.base } } });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/r/docs/v1/files/abc?download=1', {
      headers: { authorization: 'Bearer canary' },
    });
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), 'file-body');
  } finally { await stop(proxy, fallback, route); }
});

test('audit records the named upstream for chat and models', async () => {
  const mock = await jsonMock((req, res) => {
    if (req.url === '/models') return res.end(JSON.stringify({ data: [] }));
    res.end(openaiReply('ok'));
  });
  const { proxy, cfg } = await start(mock, mock, { routes: { deepseek: { protocol: 'openai', baseURL: mock.base } } });
  try {
    await fetch('http://' + HOST + ':' + proxy.port + '/r/deepseek/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: chatBody(),
    });
    await fetch('http://' + HOST + ':' + proxy.port + '/r/deepseek/v1/models');
    const lines = fs.readFileSync(cfg.auditFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const tagged = lines.filter(l => l.upstream === 'deepseek').map(l => l.dir);
    assert.ok(tagged.includes('req'), 'chat request audit carries upstream');
    assert.ok(tagged.includes('egress'), 'models egress audit carries upstream');
  } finally { await stop(proxy, mock); }
});

test('encoded separators stay rejected under a route prefix', async () => {
  const mock = await jsonMock((req, res) => res.end('{}'));
  const { proxy } = await start(mock, mock, { routes: { docs: { protocol: 'anthropic', baseURL: mock.base } } });
  try {
    const resp = await fetch('http://' + HOST + ':' + proxy.port + '/r/docs/v1/files%2Fabc');
    assert.equal(resp.status, 400);
  } finally { await stop(proxy, mock); }
});


test('pi-routes helper applies routes and restores direct endpoints', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'pi-routes-'));
  const models = path.join(dir, 'models.json');
  const state = path.join(dir, 'state.json');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(models, JSON.stringify({ providers: { deepseek: {} } }));
  fs.writeFileSync(config, JSON.stringify({ port: 8787, routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com', piProvider: 'deepseek' } } }));
  const helper = path.join(here, '..', 'scripts', 'pi-routes.mjs');
  const run = (...args) => spawnSync(process.execPath, [helper, ...args, '--config', config, '--models', models, '--state', state], { encoding: 'utf8' });
  const applied = run('apply');
  assert.equal(applied.status, 0, applied.stderr);
  const proxied = JSON.parse(fs.readFileSync(models, 'utf8'));
  assert.equal(proxied.providers.deepseek.baseUrl, 'http://127.0.0.1:8787/r/deepseek/v1');
  assertMode(t, models + '.guard-backup', 0o600, 'backup is not world-readable');
  assert.ok(fs.existsSync(state));
  const off = run('off');
  assert.equal(off.status, 0, off.stderr);
  const restored = JSON.parse(fs.readFileSync(models, 'utf8'));
  assert.equal(restored.providers.deepseek, undefined, 'provider created by apply is removed');
  assert.ok(fs.existsSync(state), 'state survives off so the next apply keeps the same port');
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).active, false);
  const reapplied = run('apply');
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.equal(JSON.parse(fs.readFileSync(models, 'utf8')).providers.deepseek.baseUrl, 'http://127.0.0.1:8787/r/deepseek/v1');
  assert.equal(run('off').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).active, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('pi-routes helper dry-run writes nothing', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'pi-dry-'));
  const models = path.join(dir, 'models.json');
  const state = path.join(dir, 'state.json');
  const config = path.join(dir, 'config.json');
  const original = JSON.stringify({ providers: { deepseek: {} } });
  fs.writeFileSync(models, original);
  fs.writeFileSync(config, JSON.stringify({ port: 8787, routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com', piProvider: 'deepseek' } } }));
  const helper = path.join(here, '..', 'scripts', 'pi-routes.mjs');
  const res = spawnSync(process.execPath, [helper, 'apply', '--dry-run', '--config', config, '--models', models, '--state', state], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(models, 'utf8'), original);
  assert.equal(fs.existsSync(state), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('config: routes are validated and trailing slashes normalized', () => {
  const ok = name => ({ protocol: 'openai', baseURL: 'https://example.com/' });
  assert.throws(() => normalizeConfig(baseConfig({ routes: { Bad: ok() } })), /route name/);
  assert.throws(() => normalizeConfig(baseConfig({ routes: { 'a_b': ok() } })), /route name/);
  assert.throws(() => normalizeConfig(baseConfig({ routes: [] })), /routes must be an object/);
  assert.throws(() => normalizeConfig(baseConfig({ routes: { a: { protocol: 'grpc', baseURL: 'https://example.com' } } })), /protocol/);
  assert.throws(() => normalizeConfig(baseConfig({ routes: { a: { protocol: 'openai', baseURL: 'ftp://example.com' } } })), /http/);
  assert.throws(() => normalizeConfig(baseConfig({ routes: { a: { protocol: 'openai', baseURL: 'https://example.com', piProvider: '' } } })), /piProvider/);
  assert.throws(() => normalizeConfig(baseConfig({ maxInFlightBytes: 0 })), /maxInFlightBytes/);
  const normalized = normalizeConfig(baseConfig({ routes: { deepseek: { protocol: 'openai', baseURL: 'https://api.deepseek.com/' } } }));
  assert.equal(normalized.routes.deepseek.baseURL, 'https://api.deepseek.com');
});
