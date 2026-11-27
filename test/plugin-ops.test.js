import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, initConfig } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.join(here, '..');
const tmpDir = path.join(here, '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const runId = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;

function fakeCtx() {
  const disposers = [];
  return {
    logger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    async effect(body) { const d = await body(); if (d) disposers.push(d); },
    async dispose() { while (disposers.length) await disposers.pop()(); },
  };
}

test('initConfig creates the config from the example with 0600', () => {
  const target = path.join(tmpDir, `${runId}-init.json`);
  const res = initConfig(target);
  assert.equal(res.created, true);
  assert.equal(res.path, target);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(packageDir, 'config.example.json'), 'utf8'));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  fs.rmSync(target, { force: true });
});

test('initConfig never overwrites an existing config', () => {
  const target = path.join(tmpDir, `${runId}-init-exists.json`);
  fs.writeFileSync(target, '{"sentinel":true}');
  const res = initConfig(target);
  assert.equal(res.created, false);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"sentinel":true}');
  fs.rmSync(target, { force: true });
});

test('missing config fails activation with an actionable recipe, not a raw ENOENT', async () => {
  const missing = path.join(tmpDir, `${runId}-missing.json`);
  await assert.rejects(apply(fakeCtx(), { configPath: missing }), err => {
    assert.match(err.message, /config file not found/);
    assert.ok(err.message.includes(missing));
    assert.match(err.message, /config\.example\.json/);
    assert.ok(!/ENOENT/.test(err.message), 'the raw fs code is replaced by the recipe');
    return true;
  });
});
