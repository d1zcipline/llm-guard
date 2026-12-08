// Orca adapter: the acp profile patch is managed text, so it is tested without touching the user's DSH home or
// calling launchctl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  ORCA_LABEL,
  hasOrcaPatch,
  launchAgentPlist,
  profileBaseURL,
  profileRoute,
  removeProfilePatch,
  setProfilePatch,
} from '../src/orca.js';

const shipped = '# comments\n[]\n';

test('setProfilePatch replaces the empty array with the managed block', () => {
  const out = setProfilePatch(shipped, 'http://127.0.0.1:8787');
  assert.equal(out.changed, true);
  assert.equal(out.previous, null);
  assert.equal(hasOrcaPatch(out.text), true);
  assert.match(out.text, /# comments\n# llm-guard: orca start\n- id: llm-deepseek\n  config:\n    baseURL: http:\/\/127\.0\.0\.1:8787\n    models:\n/);
  assert.match(out.text, /- id: deepseek-flash/);
  assert.match(out.text, /- id: deepseek-v4-pro/);
  assert.match(out.text, /# llm-guard: orca end\n$/);
  assert.doesNotMatch(out.text, /^\[\]$/m);
});

test('setProfilePatch upgrades a block without the static model catalog', () => {
  const old = '# llm-guard: orca start\n- id: llm-deepseek\n  config:\n    baseURL: http://127.0.0.1:8787\n# llm-guard: orca end\n';
  const out = setProfilePatch(old, 'http://127.0.0.1:8787');
  assert.equal(out.changed, true);
  assert.match(out.text, /- id: deepseek-v4-flash/);
  assert.match(out.text, /# llm-guard: orca end\n$/);
});

test('setProfilePatch is idempotent and can update the URL', () => {
  const first = setProfilePatch(shipped, 'http://127.0.0.1:8787').text;
  const same = setProfilePatch(first, 'http://127.0.0.1:8787');
  assert.equal(same.changed, false);
  assert.equal(same.text, first);
  const moved = setProfilePatch(first, 'http://127.0.0.1:8788');
  assert.equal(moved.changed, true);
  assert.equal(moved.previous, 'http://127.0.0.1:8787');
  assert.equal(profileBaseURL(moved.text), 'http://127.0.0.1:8788');
});

test('setProfilePatch appends to an existing patch and refuses a foreign llm-deepseek row', () => {
  const existing = '- id: other\n  config:\n    enabled: true\n';
  const out = setProfilePatch(existing, 'http://127.0.0.1:8787');
  assert.equal(out.conflict, undefined);
  assert.match(out.text, /^- id: other/m);
  assert.equal(hasOrcaPatch(out.text), true);

  const conflict = setProfilePatch('- id: llm-deepseek\n  config:\n    baseURL: https://api.deepseek.com\n', 'http://127.0.0.1:8787');
  assert.equal(conflict.conflict, true);
  assert.match(conflict.text, /api\.deepseek\.com/);
  // A quoted id is the same row: appending a second one would depend on loader order.
  const quoted = setProfilePatch('- id: "llm-deepseek"\n  config:\n    baseURL: https://api.deepseek.com\n', 'http://127.0.0.1:8787');
  assert.equal(quoted.conflict, true);
});

test('removeProfilePatch removes only the managed block and restores a valid empty array', () => {
  const first = setProfilePatch(shipped, 'http://127.0.0.1:8787').text;
  const off = removeProfilePatch(first);
  assert.equal(off.removed, true);
  assert.equal(hasOrcaPatch(off.text), false);
  assert.match(off.text, /# comments\n\[\]\n/);
  assert.equal(removeProfilePatch(off.text).removed, false);
});

test('removeProfilePatch leaves a pre-existing entry intact', () => {
  const withEntry = '- id: other\n  config:\n    enabled: true\n';
  const on = setProfilePatch(withEntry, 'http://127.0.0.1:8787').text;
  const off = removeProfilePatch(on);
  assert.match(off.text, /^- id: other/m);
  assert.doesNotMatch(off.text, /^\[\]$/m);
});

test('profileRoute marks only the configured local port as guarded', () => {
  const text = setProfilePatch(shipped, 'http://127.0.0.1:8787').text;
  assert.equal(profileRoute(text.replace('http://127.0.0.1:8787', 'http://127.0.0.1:8787 # guard'), 8787).guarded, true);
  assert.deepEqual(profileRoute(text, 8787), { route: 'dsh:acp', baseURL: 'http://127.0.0.1:8787', guarded: true });
  assert.equal(profileRoute(text.replace('8787', '8788'), 8787).guarded, false);
  assert.equal(profileRoute(text.replace('http://127.0.0.1:8787', '"http://127.0.0.1:8787"'), 8787).guarded, true);
  assert.equal(profileRoute(shipped, 8787), null);
});

test('launchAgentPlist carries the profile port into the job', () => {
  const plist = launchAgentPlist({ nodePath: '/opt/node', repoRoot: '/repo', logPath: '/tmp/guard.log', port: 9000 });
  assert.match(plist, /<string>--port<\/string>\s*<string>9000<\/string>/);
  assert.doesNotMatch(launchAgentPlist({ nodePath: '/opt/node', repoRoot: '/repo', logPath: '/tmp/guard.log' }), /--port/);
});

test('launchAgentPlist starts node with the server and survives restarts', () => {
  const plist = launchAgentPlist({ nodePath: '/opt/node', repoRoot: '/repo & more', logPath: '/tmp/guard.log' });
  assert.match(plist, new RegExp('<string>' + ORCA_LABEL + '</string>'));
  assert.match(plist, /<string>\/opt\/node<\/string>/);
  assert.match(plist, new RegExp('<string>' + path.join('/repo & more', 'src', 'server.js').replace(/&/g, '&amp;') + '</string>'));
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /repo &amp; more/);
  assert.match(plist, /<key>Label<\/key>/);
});
