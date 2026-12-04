import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';

// Audit S4: aggregate request-body budget, not just per-request maxBodyBytes.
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

test('S4: aggregate in-flight body budget rejects the next request with 503', async () => {
  let hits = 0;
  const mock = await startMock((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      hits++;
      // Hold the first request open so its body budget stays reserved while the second arrives.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
      }, 400);
    });
  });
  const cfg = {
    port: 0, mode: 'mask',
    upstreams: { openai: { baseURL: mock.base }, anthropic: { baseURL: mock.base } },
    secretFiles: [],
    auditFile: tmpFile('audit'),
    maxBodyBytes: 1024,
    maxInFlightBytes: 100,
  };
  const proxy = await startServer(cfg, { tokenFile: tmpFile('token') });
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(40) }] });
  try {
    const first = fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    for (let i = 0; i < 40 && hits === 0; i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(hits, 1, 'first request reached upstream and holds the budget');
    const second = await fetch('http://' + HOST + ':' + proxy.port + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    });
    assert.equal(second.status, 503);
    assert.match(await second.text(), /in-flight request bytes/);
    const firstResponse = await first;
    assert.equal(firstResponse.status, 200);
  } finally {
    proxy.server.closeAllConnections?.();
    await proxy.close();
    mock.server.closeAllConnections?.();
    await new Promise(r => mock.server.close(r));
  }
});