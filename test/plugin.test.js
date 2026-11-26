import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';
import { startServer } from '../src/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });

// Minimal cordis-like ctx: effect bodies may be async and return a disposer.
function fakeCtx() {
  const disposers = [];
  return {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
    async dispose() { while (disposers.length) await disposers.pop()(); },
  };
}

function writeConfig(name, port) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, JSON.stringify({
    port,
    mode: 'mask',
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, 'plugin-audit.jsonl'),
  }));
  return file;
}

const health = async port => (await fetch(`http://127.0.0.1:${port}/`)).json();

test('plugin starts its own proxy and closes it on dispose', async () => {
  const ctx = fakeCtx();
  await apply(ctx, { configPath: writeConfig('plugin-own.json', 18787) });
  assert.equal((await health(18787)).ok, true);
  await ctx.dispose();
  await assert.rejects(fetch('http://127.0.0.1:18787/'));
});

test('plugin reuses an externally started proxy and leaves it running', async () => {
  const external = await startServer({
    port: 0,
    upstreams: { anthropic: { baseURL: 'http://127.0.0.1:9' }, openai: { baseURL: 'http://127.0.0.1:9' } },
    auditFile: path.join(tmpDir, 'plugin-audit.jsonl'),
  });
  const ctx = fakeCtx();
  await apply(ctx, { configPath: writeConfig('plugin-reuse.json', external.port) });
  await ctx.dispose();
  assert.equal((await health(external.port)).ok, true);
  await external.close();
});

test('plugin fails activation on a missing config', async () => {
  await assert.rejects(apply(fakeCtx(), { configPath: path.join(tmpDir, 'plugin-missing.json') }));
});