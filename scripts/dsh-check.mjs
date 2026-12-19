#!/usr/bin/env node
// Compatibility diagnostics for the llm-guard DSH bundle: manifest drift, the schemastery runtime dependency, the
// DSH version used, profile route overrides, and the bundle surfaces a DSH release must keep loading. Read-only; it
// never prints profile values (only presence of keys), so a baseURL with an embedded credential stays hidden.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { accountBaseURLInPatch } from '../src/doctor.js';
import { parsePatchDocument } from '../src/profile-patch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  process.stdout.write('Usage: node scripts/dsh-check.mjs [--json]\n');
  process.exit(0);
}
const unknown = args.filter(arg => arg !== '--json');
if (unknown.length) {
  process.stderr.write('dsh-check: unknown option ' + unknown[0] + '\n');
  process.exit(2);
}
const json = args.includes('--json');
const checks = [];
const profiles = [];

function add(name, status, detail) { checks.push({ name, status, detail }); }

let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
} catch (e) {
  process.stderr.write('dsh-check: cannot read package.json: ' + e.message + '\n');
  process.exit(1);
}

// DSH loads the plugin without consulting engines; a range turns the next DSH release into a hard refusal.
if (pkg.engines && Object.hasOwn(pkg.engines, 'dsh')) {
  add('manifest engines.dsh', 'error', 'present — remove the block so a new DSH release is not refused');
} else {
  add('manifest engines.dsh', 'ok', 'absent');
}

// A @deepseek-ai peer dependency pins DSH internals and breaks the same way on the next release.
const dshPeers = Object.keys(pkg.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/'));
if (dshPeers.length) {
  add('manifest @deepseek-ai peerDependencies', 'error', 'declared: ' + dshPeers.join(', '));
} else {
  add('manifest @deepseek-ai peerDependencies', 'ok', 'absent');
}

let schemastery = null;
try { schemastery = createRequire(import.meta.url).resolve('@deepseek-ai/schemastery'); } catch {}
// index.js imports this module at load time: without it the bundle cannot load at all, so it is an error, not a hint.
add('module @deepseek-ai/schemastery', schemastery ? 'ok' : 'error', schemastery ? 'present' : 'missing — run npm install');

let dshVersion = 'unknown';
const installDir = process.env.DSH_INSTALL_DIR;
if (!installDir) {
  add('dsh version', 'warn', 'unknown (DSH_INSTALL_DIR not set)');
} else {
  try {
    const dshPkg = JSON.parse(fs.readFileSync(path.join(path.resolve(installDir), 'package.json'), 'utf8'));
    dshVersion = dshPkg.version ?? 'unknown';
    add('dsh version', 'ok', (dshPkg.name ?? 'dsh') + ' ' + dshVersion);
  } catch {
    add('dsh version', 'warn', 'unknown (cannot read ' + path.join(path.resolve(installDir), 'package.json') + ')');
  }
}

// Read a file from the installed DSH package. In Desktop the package lives inside app.asar, which plain Node cannot
// traverse; in that case re-read through the Electron runtime when it is available. Missing/unreadable is a warn,
// never a fake success.
function readDshFile(pkgName, relPath) {
  const base = path.resolve(installDir, '..');
  const file = path.join(base, pkgName, relPath);
  try { if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8'); } catch { /* try ASAR-aware runtime */ }
  const exe = process.env.DSH_NODE_EXECUTABLE;
  if (!exe) return null;
  try {
    const read = "const fs=require('fs');process.stdout.write(fs.readFileSync(process.argv[1],'utf8'))";
    const res = spawnSync(exe, ['-e', read, file], { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    if (res.status === 0 && res.stdout) return res.stdout;
  } catch { /* unavailable runtime */ }
  return null;
}

if (installDir) {
  const apiSpecs = [
    ['tools.register', 'dsh-tools', 'src/index.ts', /register\s*\(\s*tool\s*:/],
    ['skills.register', 'dsh-skill', 'src/index.ts', /register\s*\(\s*skill\s*:/],
    ['configEditor.configuration', 'dsh-config-editor', 'src/index.ts', /configuration\s*\(\s*\)\s*:/],
    ['configEditor.edit', 'dsh-config-editor', 'src/index.ts', /async\s+edit\s*\(/],
  ];
  let probed = 0;
  for (const [name, pkgName, relPath, pattern] of apiSpecs) {
    const text = readDshFile(pkgName, relPath);
    if (text === null) continue;
    probed++;
    add('dsh api ' + name, pattern.test(text) ? 'ok' : 'error', pattern.test(text) ? 'present (' + pkgName + ')' : 'missing in installed ' + pkgName + ' — adapter may need updating');
  }
  if (!probed) add('dsh api probe', 'warn', 'installed DSH API sources are not readable; only bundle self-check was performed');
}

// These are the seams the bundle uses; this is a static bundle self-check, not a live DSH API probe.
let indexText = '';
try { indexText = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf8'); } catch {}
let compatText = '';
try { compatText = fs.readFileSync(path.join(repoRoot, 'src', 'dsh-compat.js'), 'utf8'); } catch {}
const indexSurfaces = ['tools.register', 'skills.register', 'configEditor', 'Config =', 'volatile'];
for (const needle of indexSurfaces) {
  // The adapter may own a surface while index.js keeps only the lifecycle: either file counts.
  const where = indexText.includes(needle) ? 'index.js' : compatText.includes(needle) ? 'src/dsh-compat.js' : null;
  add('bundle reference ' + needle, where ? 'ok' : 'warn', where ? 'present (' + where + ') — static self-check' : 'absent');
}
const inject = pkg.dsh?.client?.inject;
const injectPresent = Array.isArray(inject) && inject.length > 0;
add('surface dsh.client.inject', injectPresent ? 'ok' : 'warn', injectPresent ? 'present (' + inject.length + ')' : 'absent');

// DSH profiles are text: a structural read of the patch is enough and avoids a YAML dependency.
const profileRoot = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles');
let profileNames = [];
let profileError = null;
try {
  profileNames = fs.readdirSync(profileRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
} catch (e) {
  // A missing profiles directory is normal on a clean machine; any other read failure must not look clean.
  if (e?.code !== 'ENOENT') profileError = e?.message ?? String(e);
}
if (profileError) add('profiles directory', 'warn', 'cannot read ' + profileRoot + ': ' + profileError);

// Rows come from the same fail-closed parser as doctor: block scalar bodies and nested maps are not fields.
function profileRows(text) {
  const doc = parsePatchDocument(text);
  if (doc === null) return null;
  const rows = [];
  const containsBaseURL = value => {
    if (Array.isArray(value)) return value.some(containsBaseURL);
    if (!value || typeof value !== 'object') return false;
    if (Object.hasOwn(value, 'baseURL')) return true;
    return Object.values(value).some(containsBaseURL);
  };
  const walk = node => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.insert)) walk(node.insert);
    if (typeof node.id === 'string' && node.config && typeof node.config === 'object' && !Array.isArray(node.config)) {
      rows.push({ id: node.id, baseURL: containsBaseURL(node.config) || Object.hasOwn(node, 'baseURL') });
    }
  };
  if (Array.isArray(doc)) walk(doc);
  else if (typeof doc === 'object') {
    for (const [key, value] of Object.entries(doc)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      if (key === 'insert') { walk(value); continue; }
      if (key === 'llm-deepseek' && Object.hasOwn(value, 'baseURL')) { rows.push({ id: key, baseURL: true }); continue; }
      if (value.config && typeof value.config === 'object' && !Array.isArray(value.config)) {
        rows.push({ id: key, baseURL: containsBaseURL(value.config) || Object.hasOwn(value, 'baseURL') });
      } else if (containsBaseURL(value)) rows.push({ id: key, baseURL: true });
    }
  }
  return rows;
}

for (const name of profileNames) {
  let text;
  try { text = fs.readFileSync(path.join(profileRoot, name, 'cordis.patch.yml'), 'utf8'); } catch { continue; }
  const rows = profileRows(text) ?? [];
  // The account entry must not be routed through the guard: rewriting it breaks DSH sign-in.
  const accountBaseURL = accountBaseURLInPatch(text) === true;
  profiles.push({
    name,
    patch: 'present',
    baseURL: rows.some(row => row.baseURL),
    accountBaseURL,
    llmDeepseekBaseURL: rows.some(row => row.id === 'llm-deepseek' && row.baseURL),
  });
}

const ok = checks.every(check => check.status !== 'error') && !profiles.some(profile => profile.accountBaseURL);

if (json) {
  process.stdout.write(JSON.stringify({ ok, checks, dshVersion, profiles }, null, 2) + '\n');
} else {
  const icon = status => status === 'error' ? 'error' : status === 'warn' ? 'warn' : 'ok';
  const lines = ['dsh-check: llm-guard compatibility'];
  for (const check of checks) lines.push('  [' + icon(check.status) + '] ' + check.name + ': ' + check.detail);
  if (!profiles.length) {
    lines.push('  profiles: none found in ' + profileRoot);
  } else {
    lines.push('  profiles (' + profiles.length + '):');
    for (const profile of profiles) {
      lines.push('    ' + profile.name + ': patch present, baseURL ' + (profile.baseURL ? 'found' : 'absent')
        + ', account baseURL ' + (profile.accountBaseURL ? 'found (error)' : 'absent')
        + ', llm-deepseek baseURL ' + (profile.llmDeepseekBaseURL ? 'found' : 'absent'));
    }
  }
  lines.push('result: ' + (ok ? 'ok' : 'error'));
  process.stdout.write(lines.join('\n') + '\n');
}
process.exitCode = ok ? 0 : 1;
