// Fail-closed invariants: with a route pointed at the guard, a dead guard is an error (never a silent direct call),
// and the proxy sources carry no provider endpoint to fall back to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { guardStatus } from '../index.js';
import { protectedState } from '../src/doctor.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a guarded API route plus a dead guard is not protected', async () => {
  const status = await guardStatus({
    port: 1,
    token: 'unused-token',
    configs: [
      { id: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:1' } },
      { id: 'llm-deepseek-account', config: { baseURL: 'https://api.deepseek.com' } },
    ],
  });
  assert.equal(status.health, null, 'dead port: no verified guard');
  assert.equal(status.routes.find(route => route.route === 'llm-deepseek').guarded, true);
  assert.equal(status.protected, false, 'a dead guard is never reported as protection');
  assert.deepEqual(status.account.map(route => route.route), ['llm-deepseek-account']);
  assert.equal(status.deepseekBaseUrl, Boolean(process.env.DEEPSEEK_BASE_URL));
});

test('protection requires a verified mask-mode guard behind a guarded route', () => {
  assert.equal(protectedState({ guard: true, mode: 'mask' }, [{ guarded: true }]), true);
  assert.equal(protectedState({ guard: true, mode: 'audit' }, [{ guarded: true }]), false);
  assert.equal(protectedState({ guard: true, mode: 'mask' }, [{ guarded: false }]), false);
  assert.equal(protectedState(null, [{ guarded: true }]), false);
  assert.equal(protectedState({ guard: true, mode: 'mask' }, null), null);
  assert.equal(protectedState(null, null), null);
});

// The proxy must never know a direct provider URL: the only upstreams come from config.json, so a dead guard cannot
// fall back to the real API.
test('proxy sources contain no direct provider endpoint', () => {
  const files = [path.join(packageDir, 'index.js'), path.join(packageDir, 'client.js')];
  for (const dir of ['src', 'scripts']) {
    for (const name of fs.readdirSync(path.join(packageDir, dir))) {
      if (/\.(js|mjs)$/.test(name)) files.push(path.join(packageDir, dir, name));
    }
  }
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('api.deepseek.com'), path.relative(packageDir, file) + ' must not hardcode a provider endpoint');
  }
});
