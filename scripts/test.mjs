#!/usr/bin/env node
// Test entry point: the files are enumerated here and passed to `node --test` as explicit files.
//
// Why not `node --test test/`: that relies on the runner expanding a directory argument, and some
// Node builds treat the directory as the module to load (`Cannot find module`, MODULE_NOT_FOUND).
// Listing files works on every platform.
//
// Usage:
//   node scripts/test.mjs            run the core suite
//   node scripts/test.mjs --list     print the plan and exit
//   node scripts/test.mjs --strict   a missing capability is a failure instead of a skip (CI)
//
// Tests that only a POSIX host can verify (0600 modes) stay in the run on Windows and report the
// unverifiable part as a TAP diagnostic; `--strict` turns that into a failure.
// See test/support/platform.js.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const argv = process.argv.slice(2);
const listOnly = argv.includes('--list');
const strict = argv.includes('--strict');

function testFiles(dir) {
  const abs = path.join(repoRoot, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs)
    .filter((name) => /\.test\.(js|mjs)$/.test(name))
    .sort()
    .map((name) => dir + '/' + name);
}

const files = testFiles('test');
console.log(`llm-guard tests - node ${process.version} - ${process.platform}`);
console.log(`  core          ${String(files.length).padStart(2)} files`);
if (listOnly) process.exit(0);
if (files.length === 0) {
  console.error('no test files matched: test/*.test.js');
  process.exit(1);
}

// The suites keep their stands in test/.tmp and do not clean up after themselves (docs/testing.md).
fs.rmSync(path.join(repoRoot, 'test', '.tmp'), { recursive: true, force: true });

const child = spawnSync(process.execPath, ['--test', ...files], {
  cwd: repoRoot,
  stdio: 'inherit',
  env: { ...process.env, LLM_GUARD_TEST_STRICT: strict ? '1' : '0' },
});
if (child.error) {
  console.error('failed to start the test runner: ' + child.error.message);
  process.exit(1);
}
process.exit(child.status ?? 1);
