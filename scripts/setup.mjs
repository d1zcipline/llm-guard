#!/usr/bin/env node
// Interactive/flag-driven config.json writer: the schema is validated before anything is written, the previous file is
// backed up, and secret files are only named (never read). Avoids hand-editing JSON and half-broken configs.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const args = process.argv.slice(2);
const given = {};
let target = path.join(repoRoot, 'config.json');
let yes = false;
let force = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--yes' || arg === '-y') { yes = true; continue; }
  if (arg === '--force') { force = true; continue; }
  if (arg === '--no-tools') { given.tools = ''; continue; }
  if (arg === '--clear-secret-files') { given.secretFiles = []; continue; }
  if (arg === '--help' || arg === '-h') { usage(); process.exit(0); }
  const keys = { '--port': 'port', '--mode': 'mode', '--openai': 'openai', '--anthropic': 'anthropic', '--tools': 'tools', '--config': 'config' };
  if (keys[arg]) {
    const value = args[++i];
    if (!value) fail(arg + ' needs a value');
    if (arg === '--config') target = path.resolve(value);
    else given[keys[arg]] = value;
    continue;
  }
  if (arg === '--secret-file') {
    const value = args[++i];
    if (!value) fail('--secret-file needs a value');
    if (!given.secretFiles) given.secretFiles = [];
    given.secretFiles.push(path.resolve(value));
    continue;
  }
  fail('unknown option ' + arg);
}

function usage() {
  process.stdout.write([
    'Usage: node scripts/setup.mjs [options]',
    '',
    'Writes config.json after validating it; the previous file is backed up. Secret files are only named.',
    '',
    '  --port <n>            proxy port (default 8787)',
    '  --mode mask|audit     mask (default) or audit',
    '  --openai <url>        OpenAI-compatible upstream base URL',
    '  --anthropic <url>     Anthropic upstream base URL',
    '  --tools <url>         upstream for /v1/tools/* (optional)',
    '  --no-tools            clear upstreams.tools (disables /v1/tools/* passthrough)',
    '  --secret-file <path>  secret file to load (repeatable; never read by this script)',
    '  --clear-secret-files  clear secretFiles',
    '  --config <path>       target config.json (default: <repo>/config.json)',
    '  --yes                 no prompts: use flags and defaults',
    '  --force               overwrite without asking (still backs up)',
  ].join('\n') + '\n');
}

function fail(message) {
  process.stderr.write('setup: ' + message + '\n');
  process.exit(1);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Start from the existing config when there is one, otherwise from the bundled example: unknown keys of a working
// install (routes, limits, auditFile) must survive a wizard run.
const existing = readJson(target);
if (existing === null && fs.existsSync(target)) process.stderr.write('setup: warning: ' + target + ' is not valid JSON; the wizard starts from config.example.json and keeps the broken file as a backup\n');
const baseConfig = existing ?? readJson(path.join(repoRoot, 'config.example.json'));
if (!baseConfig) fail('cannot read ' + path.join(repoRoot, 'config.example.json'));

const answers = {
  port: given.port,
  mode: given.mode,
  openai: given.openai,
  anthropic: given.anthropic,
  tools: given.tools,
  secretFiles: given.secretFiles,
};

if (!yes) {
  if (!process.stdin.isTTY) fail('no TTY for prompts; pass --yes with flags');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question, fallback) => {
    const value = (await rl.question(question + ' [' + fallback + ']: ')).trim();
    return value || String(fallback);
  };
  const askClearable = async question => (await rl.question(question + ': ')).trim();
  answers.port = await ask('proxy port', baseConfig.port ?? 8787);
  answers.mode = await ask('mode (mask|audit)', baseConfig.mode ?? 'mask');
  answers.openai = await ask('OpenAI-compatible upstream baseURL', baseConfig.upstreams?.openai?.baseURL ?? 'https://api.openai.com/v1');
  answers.anthropic = await ask('Anthropic upstream baseURL', baseConfig.upstreams?.anthropic?.baseURL ?? 'https://api.anthropic.com');
  answers.tools = await askClearable('upstream for /v1/tools/* (empty = disabled; current: ' + (baseConfig.upstreams?.tools?.baseURL || 'none') + ')');
  const secretFiles = await askClearable('secret files (comma-separated, empty = none; current: ' + ((baseConfig.secretFiles ?? []).join(',') || 'none') + ')');
  answers.secretFiles = secretFiles.split(',').map(s => s.trim()).filter(Boolean).map(s => path.resolve(s));
  const shown = ['port=' + answers.port, 'mode=' + answers.mode, 'openai=' + answers.openai, 'anthropic=' + answers.anthropic];
  if (answers.tools) shown.push('tools=' + answers.tools);
  if (answers.secretFiles.length) shown.push('secretFiles=' + answers.secretFiles.join(','));
  const confirm = (await rl.question('write ' + target + ' with ' + shown.join(', ') + '? [Y/n]: ')).trim().toLowerCase();
  rl.close();
  if (confirm && confirm !== 'y' && confirm !== 'yes') {
    process.stdout.write('setup: nothing written\n');
    process.exit(0);
  }
} else if (fs.existsSync(target) && !force) {
  fail(target + ' already exists; pass --force to replace it (a backup is kept)');
}

// Missing flags mean "keep what the existing config has", not "erase it": a wizard run must not drop routes or secrets.
const port = Number(answers.port ?? baseConfig.port ?? 8787);
const mode = answers.mode ?? baseConfig.mode ?? 'mask';
const openai = answers.openai ?? baseConfig.upstreams?.openai?.baseURL;
const anthropic = answers.anthropic ?? baseConfig.upstreams?.anthropic?.baseURL;
const tools = answers.tools ?? baseConfig.upstreams?.tools?.baseURL ?? '';
const secretFiles = answers.secretFiles ?? (baseConfig.secretFiles ?? []);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('port must be an integer 1..65535');
if (!['mask', 'audit'].includes(mode)) fail('mode must be mask or audit');

const config = {
  ...baseConfig,
  port,
  mode,
  upstreams: {
    ...(baseConfig.upstreams ?? {}),
    openai: { baseURL: openai },
    anthropic: { baseURL: anthropic },
  },
  secretFiles,
};
if (tools) config.upstreams.tools = { baseURL: tools };
else delete config.upstreams.tools;

// Validate the exact bytes that will be written: a rejected URL must not leave a config that fails at activation.
const tmp = target + '.tmp-' + process.pid;
try {
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  loadConfig(tmp);
} catch (error) {
  fs.rmSync(tmp, { force: true });
  fail('config rejected: ' + (error?.message ?? error));
}

let backup = null;
if (fs.existsSync(target)) {
  backup = target + '.bak-' + Date.now();
  fs.copyFileSync(target, backup);
  fs.chmodSync(backup, 0o600);
}
fs.renameSync(tmp, target);
fs.chmodSync(target, 0o600);

process.stdout.write('setup: wrote ' + target + ' (port ' + port + ', mode ' + mode + ')' + (backup ? '; backup ' + backup : '') + '\n');
process.stdout.write('setup: next — make doctor; restart the proxy to apply (DSH: toggle the plugin or make start)\n');
