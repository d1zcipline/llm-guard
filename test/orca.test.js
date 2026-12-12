// Orca adapter: the acp profile patch is managed text, so it is tested without touching the user's DSH home or
// calling launchctl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ORCA_LABEL,
  accountBaseURLInPatch,
  hasOrcaPatch,
  healthState,
  launchAgentPlist,
  launchAgentPort,
  orcaCoverage,
  orcaFindings,
  profileBaseURL,
  profileRoute,
  readAuditTail,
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

test('accountBaseURLInPatch flags only an Account row that owns a baseURL', () => {
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek\n  config:\n    baseURL: https://api.deepseek.com\n'), false);
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek-account\n  config:\n    baseURL: https://api.deepseek.com\n'), true);
  assert.equal(accountBaseURLInPatch('- id: "llm-deepseek-account"\n  config:\n    baseURL: https://api.deepseek.com\n'), true);
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek-account\n  config:\n    enabled: true\n'), false);
  // The next row at the same indent ends the block: its baseURL is not the Account row's.
  assert.equal(accountBaseURLInPatch('- id: deepseek-account\n  config:\n    enabled: true\n- id: llm-deepseek\n  config:\n    baseURL: http://127.0.0.1:8787\n'), false);
  // A deeper - id: line is a model row, not a route boundary.
  assert.equal(accountBaseURLInPatch('- id: deepseek-account\n  config:\n    models:\n      - id: m\n    baseURL: https://account.deepseek.com\n'), true);
  // A nested map may carry its own baseURL; it is not the Account row's config value.
  assert.equal(accountBaseURLInPatch('- id: llm-deepseek-account\n  config:\n    providers:\n      gw:\n        baseURL: https://gw.example\n'), false);
  assert.equal(accountBaseURLInPatch(shipped), false);
});

test('setProfilePatch refuses to duplicate a foreign Account row with a baseURL', () => {
  const source = '# keep\n- id: llm-deepseek-account\n  config:\n    baseURL: https://api.deepseek.com\n';
  const out = setProfilePatch(source, 'http://127.0.0.1:8787');
  assert.deepEqual(out, { conflict: true, accountConflict: true, text: source });
  const managed = setProfilePatch(shipped, 'http://127.0.0.1:8787').text;
  assert.equal(setProfilePatch(managed + source, 'http://127.0.0.1:8788').accountConflict, true);
});

test('the managed profile block never mentions the account route', () => {
  assert.doesNotMatch(setProfilePatch(shipped, 'http://127.0.0.1:8787').text, /account/i);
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

test('launchAgentPort follows the job when config.port is stale', () => {
  const plist = launchAgentPlist({ nodePath: '/usr/local/bin/node', repoRoot: '/repo', logPath: '/tmp/g.log', port: 8788 });
  assert.equal(launchAgentPort(plist), 8788);
  assert.equal(launchAgentPort('<plist></plist>'), null);
});

test('launchAgentPlist starts node with the server and survives restarts', () => {
  const plist = launchAgentPlist({ nodePath: '/opt/node', repoRoot: '/repo & more', logPath: '/tmp/guard.log' });
  assert.match(plist, new RegExp('<string>' + ORCA_LABEL + '</string>'));
  assert.match(plist, /<string>\/opt\/node<\/string>/);
  // Compare the whole element instead of a RegExp over a path: a Windows path is full of
  // backslash escapes, and `\\s`/`\\r` silently change what the pattern means.
  const serverEntry = path.join('/repo & more', 'src', 'server.js').replace(/&/g, '&amp;');
  assert.ok(plist.includes('<string>' + serverEntry + '</string>'), 'plist points at src/server.js');
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /repo &amp; more/);
  assert.match(plist, /<key>Label<\/key>/);
});


test('healthState distinguishes verified, foreign and down', () => {
  assert.equal(healthState({ up: true, verified: true, mode: 'mask' }), 'verified');
  assert.equal(healthState({ up: true, verified: false, foreign: 'marker' }), 'foreign');
  assert.equal(healthState({ up: false, verified: false }), 'down');
  assert.equal(healthState(null), 'down');
});

test('orcaCoverage never claims the account route', () => {
  assert.deepEqual(orcaCoverage({ guarded: true }), {
    dshApi: true,
    dshAccount: false,
    accountReason: orcaCoverage({}).accountReason,
  });
  assert.equal(orcaCoverage(null).dshApi, false);
});

test('orcaFindings names a down guard behind a guarded route', () => {
  const findings = orcaFindings({
    route: { route: 'dsh:acp', guarded: true, baseURL: 'http://127.0.0.1:8787' },
    plist: { exists: true, loaded: true, stale: false },
    health: { up: false, verified: false },
  });
  const codes = findings.map(finding => finding.code);
  assert.ok(codes.includes('guard-down'), 'fail-closed route is an error');
  assert.ok(codes.includes('account-uncovered'), 'account gap stays visible');
  assert.equal(findings.find(finding => finding.code === 'guard-down').severity, 'error');
});

test('orcaFindings treats a direct route as a warning, not a verified guard', () => {
  const findings = orcaFindings({
    route: { route: 'dsh:acp', guarded: false, baseURL: 'https://api.deepseek.com/anthropic' },
    plist: { exists: false, loaded: false, stale: false },
    health: { up: true, verified: true, mode: 'mask' },
  });
  const codes = findings.map(finding => finding.code);
  assert.ok(codes.includes('route-direct'));
  assert.ok(!codes.includes('guard-down'));
  assert.ok(!codes.includes('account-uncovered'), 'nothing is guarded, so do not imply partial coverage');
});

test('orcaFindings reports an Account baseURL override as an error', () => {
  const findings = orcaFindings({
    route: { route: 'dsh:acp', guarded: true, baseURL: 'http://127.0.0.1:8787' },
    accountRoutes: [{ route: 'dsh:acp' }],
    plist: { exists: true, loaded: true, stale: false },
    health: { up: true, verified: true, mode: 'mask' },
  });
  const finding = findings.find(item => item.code === 'account-guard-override');
  assert.equal(finding.severity, 'error');
  assert.match(finding.message, /account traffic must go direct/);
  assert.equal(finding.remedy, 'remove baseURL from the DeepSeek Account row (it is not guarded)');
});

test('readAuditTail returns request metadata only, newest first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-audit-'));
  const file = path.join(dir, 'audit.jsonl');
  const lines = [
    { ts: '2026-12-08T12:00:00.000Z', dir: 'req', route: 'openai', detections: 0, types: [] },
    { ts: '2026-12-08T12:01:00.000Z', dir: 'req', route: 'anthropic', detections: 2, types: ['API_KEY', 'AWS_KEY'], mode: 'mask' },
    { ts: '2026-12-08T12:02:00.000Z', dir: 'egress', route: 'anthropic', upstreamStatus: 200 },
    { ts: '2026-12-08T12:03:00.000Z', dir: 'req', route: 'openai', rejected: 400 },
  ];
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  try {
    const recent = readAuditTail(file);
    assert.equal(recent.length, 2);
    assert.equal(recent[0].route, 'anthropic');
    assert.deepEqual(recent[0].types, ['API_KEY', 'AWS_KEY']);
    assert.equal(recent[0].detections, 2);
    assert.equal(recent[0].at, '2026-12-08T12:01:00.000Z');
    assert.equal('value' in recent[0], false, 'no audit fields leak through');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('orca-install status --json reports route, coverage, audit and findings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-orca-status-'));
  const profile = path.join(dir, 'profiles', 'acp');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '# test\n[]\n');
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    port: 8799,
    mode: 'mask',
    auditFile: path.join(dir, 'audit.jsonl'),
    upstreams: {
      anthropic: { baseURL: 'https://api.anthropic.com' },
      openai: { baseURL: 'https://api.openai.com/v1' },
    },
  }));
  fs.writeFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify({
    ts: '2026-12-08T12:01:00.000Z', dir: 'req', route: 'anthropic', detections: 1, types: ['API_KEY'], mode: 'mask',
  }) + '\n');
  try {
    const result = spawnSync(process.execPath, [
      path.resolve('scripts/orca-install.mjs'),
      'status', '--json',
      '--config', config,
      '--dsh-home', dir,
      '--plist', path.join(dir, 'missing.plist'),
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.state, 'down');
    assert.equal(out.profile.exists, true);
    assert.equal(out.profile.managed, false);
    assert.equal(out.coverage.dshApi, false);
    assert.equal(out.audit.recent.length, 1);
    assert.equal(out.audit.recent[0].detections, 1);
    assert.ok(out.findings.some(finding => finding.code === 'route-unmanaged'));
    assert.equal(JSON.stringify(out).includes('AKIA'), false, 'no secret values in status');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orca-install status reports an Account baseURL override', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-orca-account-'));
  const profile = path.join(dir, 'profiles', 'acp');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: http://127.0.0.1:8799',
    '- id: llm-deepseek-account',
    '  config:',
    '    baseURL: https://api.deepseek.com',
    '',
  ].join('\n'));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    port: 8799,
    mode: 'mask',
    auditFile: path.join(dir, 'audit.jsonl'),
    upstreams: { anthropic: { baseURL: 'https://api.anthropic.com' }, openai: { baseURL: 'https://api.openai.com/v1' } },
  }));
  try {
    const result = spawnSync(process.execPath, [
      path.resolve('scripts/orca-install.mjs'),
      'status', '--json',
      '--config', config,
      '--dsh-home', dir,
      '--plist', path.join(dir, 'missing.plist'),
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    const finding = out.findings.find(item => item.code === 'account-guard-override');
    assert.equal(finding.severity, 'error');
    assert.match(finding.message, /account traffic must go direct/);
    assert.equal(finding.remedy, 'remove baseURL from the DeepSeek Account row (it is not guarded)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orca-install refuses to install while the Account row has a baseURL', { skip: process.platform !== 'darwin' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-orca-account-install-'));
  const profile = path.join(dir, 'profiles', 'acp');
  fs.mkdirSync(profile, { recursive: true });
  const patchFile = path.join(profile, 'cordis.patch.yml');
  const source = '- id: llm-deepseek-account\n  config:\n    baseURL: https://api.deepseek.com\n';
  fs.writeFileSync(patchFile, source);
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    port: 8799,
    mode: 'mask',
    auditFile: path.join(dir, 'audit.jsonl'),
    upstreams: { anthropic: { baseURL: 'https://api.anthropic.com' }, openai: { baseURL: 'https://api.openai.com/v1' } },
  }));
  try {
    const result = spawnSync(process.execPath, [
      path.resolve('scripts/orca-install.mjs'),
      'install',
      '--config', config,
      '--dsh-home', dir,
      '--plist', path.join(dir, 'agent.plist'),
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /the acp profile sets baseURL on the DeepSeek Account row; remove it first: account traffic must stay direct/);
    assert.equal(fs.readFileSync(patchFile, 'utf8'), source, 'the profile is left untouched');
    assert.equal(fs.existsSync(path.join(dir, 'agent.plist')), false, 'no launchd job is written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
