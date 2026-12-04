// Stage 6: `make canary` proves masking without API keys; the check must fail loudly if masking regresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const canary = path.join(repoRoot, 'scripts', 'canary.mjs');

test('canary verifies masking and restoration on both protocols', () => {
  const res = spawnSync(process.execPath, [canary], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /openai request masked upstream/);
  assert.match(res.stdout, /openai response restored/);
  assert.match(res.stdout, /anthropic request masked upstream/);
  assert.match(res.stdout, /anthropic response restored/);
  assert.match(res.stdout, /10\/10 checks passed/);
  assert.doesNotMatch(res.stdout, /\[\[GUARD_/);
});
