// Platform capabilities shared by the suites.
//
// The proxy keeps tokens, audit and generated configs at mode 0600. A stock Windows host cannot
// express that: fs.chmod only toggles the read-only bit. The suites keep running there - the
// unverifiable part is reported as a TAP diagnostic - and `node scripts/test.mjs --strict` (or
// LLM_GUARD_TEST_STRICT=1) turns those reports back into hard failures, so a POSIX CI run still
// verifies every mode.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export const isWindows = process.platform === 'win32';
export const hasPosixModes = !isWindows;
export const strict = process.env.LLM_GUARD_TEST_STRICT === '1';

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
