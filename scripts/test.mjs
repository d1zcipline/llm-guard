#!/usr/bin/env node
// Test entry point: the suites are enumerated here and passed to `node --test` as explicit files.
//
// Why not `node --test test/ pi-extension/test/`: that relies on the runner expanding a directory
// argument, and some Node builds treat the directory as the module to load (`Cannot find module`,
// MODULE_NOT_FOUND). Listing files works on every platform.
//
// The same pass reports which optional applications this host has: the Pi suite runs only when Pi
// is installed, and the reason for a skipped suite is printed (never silently dropped).
//
// Usage:
//   node scripts/test.mjs            run the suites this host supports
//   node scripts/test.mjs --all      run every suite, installed apps or not
//   node scripts/test.mjs --list     print the plan and exit
//   node scripts/test.mjs --strict   a missing capability is a failure instead of a skip (CI)
//
// Tests that only a POSIX host can verify (0600 modes, symlinks, `#!/bin/sh`) stay in the run on
// Windows and report the unverifiable part as a TAP diagnostic; `--strict` turns that into a failure.
// See test/support/platform.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const argv = process.argv.slice(2);
const all = argv.includes('--all');
const listOnly = argv.includes('--list');
const strict = argv.includes('--strict');

function commandOnPath(name) {
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try { if (fs.statSync(path.join(dir, name + ext)).isFile()) return path.join(dir, name + ext); } catch { /* keep looking */ }
    }
  }
  return null;
}

const piHome = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi');
const apps = {
  pi: Boolean(commandOnPath('pi') || fs.existsSync(piHome)),
  dsh: Boolean(process.env.DSH_HOME || commandOnPath('dsh') || fs.existsSync(path.join(os.homedir(), '.dsh'))),
  orca: Boolean(commandOnPath('orca')),
};

function testFiles(dir) {
  const abs = path.join(repoRoot, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs)
    .filter((name) => /\.test\.(js|mjs|ts|tsx)$/.test(name))
    .sort()
    .map((name) => dir + '/' + name);
}

const suites = [
  { id: 'core', files: testFiles('test'), requires: [] },
  { id: 'pi-extension', files: testFiles('pi-extension/test'), requires: ['pi'] },
];

const plan = suites.map((suite) => {
  const missing = suite.requires.filter((app) => !apps[app]);
  const reason = missing.length === 0 ? null
    : 'not installed: ' + missing.join(', ') + ' (pass --all to run anyway)';
  return { ...suite, reason, skipped: Boolean(reason) && !all };
});

const tick = (ok) => (ok ? '+' : '-');
console.log(`llm-guard tests - node ${process.version} - ${process.platform}`);
console.log(`apps: pi ${tick(apps.pi)}  dsh ${tick(apps.dsh)}  orca ${tick(apps.orca)}`);
for (const suite of plan) {
  const state = suite.skipped ? `  SKIP (${suite.reason})` : '';
  console.log(`  ${suite.id.padEnd(13)} ${String(suite.files.length).padStart(2)} files${state}`);
}

const skipped = plan.filter((suite) => suite.skipped);
if (strict && skipped.length > 0) {
  console.error('strict: ' + skipped.map((s) => s.id + ' ' + s.reason).join('; '));
  process.exit(1);
}
if (listOnly) process.exit(0);

// The suites keep their stands in test/.tmp and do not clean up after themselves (docs/testing.md).
fs.rmSync(path.join(repoRoot, 'test', '.tmp'), { recursive: true, force: true });

const files = plan.filter((suite) => !suite.skipped).flatMap((suite) => suite.files);
if (files.length === 0) {
  console.error('no test files matched: nothing to run (use --all to include every suite)');
  process.exit(1);
}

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
