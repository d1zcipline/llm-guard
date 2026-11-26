import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '../src/server.js';

const AWS = 'AKIACANARY0000000000';

test('stream=true but upstream JSON returns restored JSON, not empty (review #9)', async () => {
  const seen = [];
  const mock = http.createServer((req, res) => {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => {
      seen.push(JSON.parse(b));
      const masked = JSON.parse(b).messages[0].content;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: masked } }] }));
    });
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mport = mock.address().port;
  // a clean checkout has no test/.tmp and mkdtemp fails on a missing parent
  mkdirSync(path.join(process.cwd(), 'test', '.tmp'), { recursive: true });
  const tmp = mkdtempSync(path.join(process.cwd(), 'test', '.tmp', 'reg-'));
  const cfgFile = path.join(tmp, 'config.json');
  writeFileSync(cfgFile, JSON.stringify({ port: 0, mode: 'mask', upstreams: { openai: { baseURL: `http://127.0.0.1:${mport}/v1` }, anthropic: { baseURL: `http://127.0.0.1:${mport}` } }, auditFile: path.join(tmp, 'audit.jsonl') }));
  const { loadConfig } = await import('../src/config.js');
  const proxy = await startServer(loadConfig(cfgFile));
  const resp = await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'key ' + AWS }] }) });
  const body = await resp.json();
  assert.equal(body.choices[0].message.content, 'key ' + AWS);
  assert.ok(!JSON.stringify(seen[0]).includes(AWS));
  await proxy.close();
  await new Promise(r => mock.close(r));
});