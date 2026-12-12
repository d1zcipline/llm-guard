// Platform capabilities shared by the suites.
//
// The proxy keeps tokens, audit and generated configs at mode 0600, and the Pi installer uses
// symlinks plus a `#!/bin/sh` stand-in for the `pi` CLI. A stock Windows host can express none of
// that: fs.chmod only toggles the read-only bit, symlinks need Developer Mode or an elevated shell,
// and there is no POSIX shell. The suites keep running there - the unverifiable part is reported as
// a TAP diagnostic - and `node scripts/test.mjs --strict` (or LLM_GUARD_TEST_STRICT=1) turns those
// reports back into hard failures, so a POSIX CI run still verifies every mode and symlink.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isWindows = process.platform === 'win32';
export const hasPosixModes = !isWindows;
export const strict = process.env.LLM_GUARD_TEST_STRICT === '1';

let symlinkCapability;

// Probing beats inferring: a Windows host with Developer Mode (or an elevated shell) *can* create
// symlinks, and the Pi installer suite is worth running there.
export function canSymlink() {
  if (symlinkCapability !== undefined) return symlinkCapability;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-symlink-'));
  try {
    fs.mkdirSync(path.join(dir, 'target'));
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'dir');
    symlinkCapability = true;
  } catch {
    symlinkCapability = false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return symlinkCapability;
}

// node:test options for a test that cannot run here; {} when it can (or when --strict demands a failure).
export function gate(reason) {
  if (!reason || strict) return {};
  return { skip: reason };
}

// 0600-style assertion: a real check on POSIX, a diagnostic where the OS cannot represent modes.
export function assertMode(t, file, expected, message) {
  const actual = fs.statSync(file).mode & 0o777;
  const label = message || file;
  if (hasPosixModes || strict) {
    assert.equal(actual, expected, message);
    return;
  }
  t.diagnostic(`${label}: POSIX mode 0${expected.toString(8)} cannot be verified on ${process.platform} (reported 0${actual.toString(8)})`);
}
