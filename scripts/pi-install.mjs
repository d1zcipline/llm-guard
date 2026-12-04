#!/usr/bin/env node
// Installs the Pi extension by symlinking pi-extension into <agent>/extensions/llm-guard, then checks the wiring that
// the extension itself depends on (guard dir, guard config, models.json). Idempotent; never touches models.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const args = process.argv.slice(2);
const opts = {
  uninstall: false,
  dryRun: false,
  package: false,
  pi: 'pi',
  source: path.join(repoRoot, 'pi-extension'),
  target: null,
  guardConfig: path.join(repoRoot, 'config.json'),
  models: null,
};

function usage() {
  process.stdout.write([
    'Usage: node scripts/pi-install.mjs [--uninstall] [--dry-run]',
    '',
    'Symlinks pi-extension into <agent>/extensions/llm-guard and checks config.json/models.json.',
    '',
    'Options:',
    '  --uninstall        remove the install (models.json is left alone; use make pi-off for routes)',
    '  --package          install through `pi install <repo>` (documented Pi package flow) instead of a symlink',
    '  --pi <binary>      pi executable for --package (default: pi from PATH)',
    '  --dry-run          print the actions without writing',
    '  --source <dir>     extension source (default: <repo>/pi-extension)',
    '  --target <dir>     install path (default: $PI_CODING_AGENT_DIR/extensions/llm-guard or ~/.pi/agent/extensions/llm-guard)',
    '  --guard-config <f> guard config.json (default: <repo>/config.json)',
    '  --models <file>    Pi models.json (default: <agent>/models.json)',
  ].join('\n') + '\n');
}

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--uninstall') { opts.uninstall = true; continue; }
  if (arg === '--dry-run') { opts.dryRun = true; continue; }
  if (arg === '--package') { opts.package = true; continue; }
  if (arg === '--help' || arg === '-h') { usage(); process.exit(0); }
  if (['--source', '--target', '--guard-config', '--models'].includes(arg)) {
    const value = args[++i];
    if (!value) fail(arg + ' needs a value');
    const key = { '--source': 'source', '--target': 'target', '--guard-config': 'guardConfig', '--models': 'models' }[arg];
    opts[key] = path.resolve(value);
    continue;
  }
  if (arg === '--pi') {
    const value = args[++i];
    if (!value) fail('--pi needs a value');
    opts.pi = value;
    continue;
  }
  fail('unknown option ' + arg);
}

function fail(message) {
  process.stderr.write('pi-install: ' + message + '\n');
  process.exit(1);
}

function note(message) {
  process.stdout.write(message + '\n');
}

function action(message) {
  process.stdout.write((opts.dryRun ? 'would: ' : '') + message + '\n');
}

const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
const packageRoot = path.resolve(opts.source, '..');
const target = opts.target || path.join(agentDir, 'extensions', 'llm-guard');
const modelsPath = opts.models || path.join(agentDir, 'models.json');

function lstat(file) {
  try { return fs.lstatSync(file); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function readGuardConfig() {
  try { return JSON.parse(fs.readFileSync(opts.guardConfig, 'utf8')); } catch { return null; }
}

// Two installs of the same extension load it twice (Pi suffixes duplicate commands). Check the other flow explicitly.
function installedAsPackage() {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
    const entries = [...(settings.packages ?? []), ...(settings.extensions ?? [])];
    return entries.some(entry => {
      if (typeof entry !== 'string' || /^(npm|git):|^https?:/.test(entry)) return false;
      return path.resolve(agentDir, entry) === packageRoot;
    });
  } catch { return false; }
}

if (Number(process.versions.node.split('.')[0]) < 22) {
  fail('Node >= 22 is required (running ' + process.versions.node + ')');
}

// The documented package flow: `pi install <dir>` writes the settings entry itself, so no symlink and no manual edit.
function runPi(piArgs) {
  const res = spawnSync(opts.pi, piArgs, { encoding: 'utf8' });
  if (res.error?.code === 'ENOENT') fail('pi binary not found (' + opts.pi + '); install Pi or drop --package to use the symlink flow');
  if (res.status !== 0) fail('pi ' + piArgs.join(' ') + ' failed: ' + (((res.stderr || '') + (res.stdout || '')).trim() || 'exit ' + res.status));
  const out = ((res.stdout || '') + (res.stderr || '')).trim();
  if (out) process.stdout.write(out + '\n');
}

if (opts.uninstall) {
  if (opts.package) {
    if (opts.dryRun) action('pi remove ' + packageRoot);
    else {
      runPi(['remove', packageRoot]);
      note('removed the Pi package ' + packageRoot + '; models.json routes were not changed (use make pi-off)');
    }
    process.exit(0);
  }
  const stat = lstat(target);
  if (!stat) {
    note('nothing to remove: ' + target + ' does not exist');
    process.exit(0);
  }
  if (!stat.isSymbolicLink()) fail(target + ' is not a symlink; remove it manually if it is the extension');
  if (opts.dryRun) action('unlink ' + target);
  else fs.unlinkSync(target);
  note('removed ' + target + '; models.json routes were not changed (use make pi-off)');
  process.exit(0);
}

if (opts.package) {
  const stat = lstat(target);
  if (stat?.isSymbolicLink() && fs.realpathSync(target) === fs.realpathSync(opts.source)) {
    process.stderr.write('pi-install: warning: a symlink install exists (' + target + '); remove it with make pi-uninstall to avoid loading the extension twice\n');
  }
  if (opts.dryRun) action('pi install ' + packageRoot);
  else {
    runPi(['install', packageRoot]);
    note('installed as a Pi package: ' + packageRoot + ' (check with `pi list`)');
  }
} else {
if (installedAsPackage()) process.stderr.write('pi-install: warning: ' + packageRoot + ' is already configured as a Pi package in settings.json; remove it with `pi remove` to avoid loading the extension twice\n');

// Refuse to guess: a real directory here is somebody's extension (or an old copy), not ours to overwrite.
const existing = lstat(target);
if (existing) {
  if (!existing.isSymbolicLink()) fail(target + ' exists and is not a symlink; remove it manually and re-run');
  const current = fs.realpathSync(target);
  const wanted = fs.realpathSync(opts.source);
  if (current !== wanted) fail(target + ' already points at ' + current + '; remove it to install ' + wanted);
  note('extension already installed: ' + target + ' -> ' + current);
} else {
  if (opts.dryRun) action('mkdir -p ' + path.dirname(target) + ' && symlink ' + opts.source + ' -> ' + target);
  else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 'dir' so Windows creates a junction; on POSIX the target type is informational.
    fs.symlinkSync(fs.realpathSync(opts.source), target, 'dir');
    note('symlink ' + target + ' -> ' + fs.realpathSync(opts.source));
  }
}
}

// Generated config carries only the source dir: the port comes from the guard config, so the two cannot drift apart.
const extensionConfig = path.join(opts.source, 'config.json');
const guardCfg = readGuardConfig();
if (lstat(extensionConfig)) {
  note('extension config kept: ' + extensionConfig);
} else {
  const content = JSON.stringify({ dir: fs.realpathSync(opts.source), manage: true }, null, 2) + '\n';
  if (opts.dryRun) action('write ' + extensionConfig + ' (' + JSON.stringify({ dir: fs.realpathSync(opts.source) }) + ')');
  else {
    fs.writeFileSync(extensionConfig, content, { mode: 0o600 });
    note('wrote ' + extensionConfig + ' (port follows the guard config)');
  }
}

const warnings = [];
if (!lstat(path.join(opts.source, '..', 'src', 'server.js'))) {
  warnings.push('guard sources not found next to the extension (' + path.join(opts.source, '..', 'src', 'server.js') + '); the extension can start only from its own package directory');
}
if (!guardCfg) {
  warnings.push('guard config not found: ' + opts.guardConfig + ' — create it: copy config.example.json to config.json, or ask the agent for llm_guard action=init-config');
} else if (!Number.isInteger(Number(guardCfg.port)) || Number(guardCfg.port) < 1) {
  warnings.push('guard config has no fixed port; the plugin rejects port 0 — set port in ' + opts.guardConfig);
}
const extensionPort = Number(JSON.parse(lstat(extensionConfig) ? fs.readFileSync(extensionConfig, 'utf8') : '{}').port);
if (guardCfg && Number.isInteger(extensionPort) && extensionPort > 0 && extensionPort !== Number(guardCfg.port)) {
  warnings.push('extension config pins port ' + extensionPort + ' but ' + opts.guardConfig + ' has port ' + guardCfg.port + '; routes written by make pi-on will target the guard config port');
}
const routes = guardCfg?.routes && typeof guardCfg.routes === 'object'
  ? Object.entries(guardCfg.routes).filter(([, route]) => route && typeof route.piProvider === 'string' && route.piProvider)
  : [];
if (!routes.length) warnings.push('no routes with piProvider in ' + opts.guardConfig + ' — /guard on has nothing to bind');
if (!lstat(modelsPath)) warnings.push('Pi models.json not found: ' + modelsPath + ' (start Pi once)');

for (const warning of warnings) process.stderr.write('pi-install: warning: ' + warning + '\n');

if (guardCfg && routes.length) {
  process.stdout.write([
    '',
    'Next steps:',
    '  1. make pi-on        # point ' + routes.map(([, route]) => route.piProvider).join(', ') + ' at the guard',
    '  2. start Pi and run /guard setup',
    '  3. after editing config.json run /guard restart',
    '',
  ].join('\n'));
}
