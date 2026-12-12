// Orca integration: Orca runs DSH on the shared harness home, so the DeepSeek API route is redirected by the `acp`
// profile patch, not by DEEPSEEK_BASE_URL. The env var also moves the account route and breaks it; the profile row
// `llm-deepseek` is API-only. The proxy itself is kept alive by launchd, never spawned by Orca.
import fs from 'node:fs';
import path from 'node:path';

export const ORCA_PROFILE = 'acp';
export const ORCA_LABEL = 'dev.llm-guard.proxy';
export const ORCA_MARKER_START = '# llm-guard: orca start';
export const ORCA_MARKER_END = '# llm-guard: orca end';

function finish(text) {
  return text === '' || text.endsWith('\n') ? text : text + '\n';
}

// Model listing only follows baseURL while its origin is the official DeepSeek API. A local guard URL turns that
// listing off, so the catalog has to be explicit; otherwise Orca's picker falls back to the single default model.
const ORCA_MODELS = [
  { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash', contextWindow: 1048576 },
  {
    id: 'deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    contextWindow: 1048576,
    inputModalities: ['text', 'image'],
    systemPromptUpdate: 'in-history',
    toolUpdate: 'addition-only',
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    description: 'Stronger agentic coding, knowledge, and difficult reasoning.',
    contextWindow: 1048576,
  },
];

function modelLines(model) {
  const lines = ['      - id: ' + model.id, '        name: ' + model.name];
  if (model.description) lines.push('        description: ' + JSON.stringify(model.description));
  lines.push('        contextWindow: ' + model.contextWindow);
  if (model.inputModalities) lines.push('        inputModalities: [' + model.inputModalities.join(', ') + ']');
  if (model.systemPromptUpdate) lines.push('        systemPromptUpdate: ' + model.systemPromptUpdate);
  if (model.toolUpdate) lines.push('        toolUpdate: ' + model.toolUpdate);
  return lines;
}

function blockLines(baseURL) {
  return [
    ORCA_MARKER_START,
    '- id: llm-deepseek',
    '  config:',
    '    baseURL: ' + baseURL,
    '    models:',
    ...ORCA_MODELS.flatMap(modelLines),
    ORCA_MARKER_END,
  ];
}

function markerRange(lines) {
  const start = lines.indexOf(ORCA_MARKER_START);
  const end = lines.indexOf(ORCA_MARKER_END);
  return start !== -1 && end > start ? { start, end } : null;
}

const ROW_ID_RE = /^(\s*)-\s+id:\s*['"]?([^'"\s#]+)['"]?/;

// The Account row must stay direct. A baseURL on it (from an older profile or a manual edit) breaks its auth flow,
// so install must refuse instead of appending a second route next to it. A row at the same or a shallower indent
// ends the block, and only the row's own config level counts: a nested providers map may itself carry baseURL.
export function accountBaseURLInPatch(text) {
  const lines = String(text ?? '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const row = ROW_ID_RE.exec(lines[i]);
    if (!row || !/account/i.test(row[2])) continue;
    const indent = row[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const next = ROW_ID_RE.exec(lines[j]);
      if (next && next[1].length <= indent) break;
      const base = /^(\s*)baseURL\s*:/.exec(lines[j]);
      // config sits two spaces under the row and its fields four: anything deeper belongs to a nested map.
      if (base && base[1].length > indent && base[1].length <= indent + 6) return true;
    }
  }
  return false;
}

function meaningful(lines) {
  return lines.some(line => {
    const text = line.trim();
    return text !== '' && !text.startsWith('#') && text !== '[]';
  });
}

function withEmptyArray(lines) {
  const kept = lines.filter(line => line.trim() !== '[]');
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  kept.push('[]');
  return finish(kept.join('\n'));
}

export function hasOrcaPatch(text) {
  return markerRange(String(text ?? '').split('\n')) !== null;
}

export function profileBaseURL(text) {
  const lines = String(text ?? '').split('\n');
  const range = markerRange(lines);
  if (!range) return null;
  for (let i = range.start; i <= range.end; i++) {
    const match = /^\s*baseURL:\s*(.+?)\s*$/.exec(lines[i]);
    if (match) {
      const raw = match[1].trim();
      const quoted = /^(['"])(.*)\1$/.exec(raw);
      return quoted ? quoted[2] : raw.replace(/\s+#.*$/, '');
    }
  }
  return null;
}

// Appends the managed block to an array patch, or replaces the block in place. A pre-existing `llm-deepseek` row is a
// conflict: appending a second row would make the effective baseURL depend on loader order.
export function setProfilePatch(text, baseURL) {
  const source = String(text ?? '');
  if (accountBaseURLInPatch(source)) return { conflict: true, accountConflict: true, text: source };
  const lines = source.split('\n');
  const range = markerRange(lines);
  if (range) {
    const previous = profileBaseURL(source);
    const currentBlock = lines.slice(range.start, range.end + 1).join('\n');
    const nextBlock = blockLines(baseURL).join('\n');
    lines.splice(range.start, range.end - range.start + 1, ...blockLines(baseURL));
    return { text: finish(lines.join('\n')), previous, changed: currentBlock !== nextBlock };
  }
  const foreign = lines.some(line => /^\s*-\s*id:\s*['"]?llm-deepseek['"]?\s*(?:#.*)?$/.test(line) || /^llm-deepseek\s*:/.test(line.trim()));
  if (foreign) return { conflict: true, text: source };
  if (!meaningful(lines)) {
    // Comments plus an empty `[]` are the shipped acp patch; replace the empty array with the managed block.
    const index = lines.findIndex(line => line.trim() === '[]');
    if (index !== -1) {
      lines.splice(index, 1, ...blockLines(baseURL));
      return { text: finish(lines.join('\n')), previous: null, changed: true };
    }
  }
  let prefix = source;
  if (prefix !== '' && !prefix.endsWith('\n')) prefix += '\n';
  if (prefix.trim() !== '') prefix += '\n';
  return { text: finish(prefix + blockLines(baseURL).join('\n') + '\n'), previous: null, changed: true };
}

export function removeProfilePatch(text) {
  const source = String(text ?? '');
  const lines = source.split('\n');
  const range = markerRange(lines);
  if (!range) return { text: source, removed: false };
  lines.splice(range.start, range.end - range.start + 1);
  return { text: meaningful(lines) ? finish(lines.join('\n')) : withEmptyArray(lines), removed: true };
}

export function profileRoute(text, port = 8787) {
  const baseURL = profileBaseURL(text);
  if (!baseURL) return null;
  const root = new RegExp('^http://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):' + Number(port) + '$');
  return { route: 'dsh:' + ORCA_PROFILE, baseURL, guarded: root.test(baseURL.replace(/\/+$/, '')) };
}

export const ORCA_ACCOUNT_REASON = 'DeepSeek Account uses its own account endpoint; the llm-deepseek row does not move it';

// `route` is the `profileRoute` result (or null). Account coverage is not configurable through this profile.
export function orcaCoverage(route) {
  return { dshApi: Boolean(route?.guarded), dshAccount: false, accountReason: ORCA_ACCOUNT_REASON };
}

// The status bar must not guess: each finding names the one thing a person can act on. `enabled` is the plugin's
// wish; the CLI only reports what is true right now, so it stays useful when the plugin is not installed.
export function orcaFindings({ route, profileExists = true, plist = null, health = null, accountRoutes = [] } = {}) {
  const findings = [];
  if (accountRoutes.length) {
    findings.push({
      code: 'account-guard-override',
      severity: 'error',
      message: 'the DeepSeek Account route has a baseURL override: ' + accountRoutes.map(r => r.route).join(', ') + '; account traffic must go direct',
      remedy: 'remove baseURL from the DeepSeek Account row (it is not guarded)',
    });
  }
  const state = healthState(health);
  if (!profileExists) {
    findings.push({ code: 'profile-missing', severity: 'error', message: 'DSH profile acp was not found; run Orca once first' });
    return findings;
  }
  if (!route) {
    findings.push({ code: 'route-unmanaged', severity: 'warn', message: 'the acp profile has no llm-guard managed block', remedy: 'make orca-install' });
  } else if (!route.guarded) {
    findings.push({ code: 'route-direct', severity: 'warn', message: 'the llm-deepseek row does not point at the guard: ' + route.baseURL, remedy: 'make orca-install' });
  }
  if (state === 'foreign') {
    findings.push({ code: 'guard-foreign', severity: 'error', message: 'the guard port answers but cannot prove it owns .guard-token', remedy: 'stop the process on the port, or change config.port' });
  } else if (state === 'down' && route?.guarded) {
    findings.push({ code: 'guard-down', severity: 'error', message: 'the route points at the guard, but it is not running; requests will fail closed', remedy: 'make start (or make orca-install)' });
  }
  if (route?.guarded && plist) {
    if (!plist.exists || !plist.loaded) {
      findings.push({ code: 'autostart-missing', severity: 'warn', message: 'no loaded launchd job keeps the guard alive; it may be down at the next login', remedy: 'make orca-install' });
    } else if (plist.stale) {
      findings.push({ code: 'autostart-stale', severity: 'warn', message: 'the launchd job points at a different src/server.js', remedy: 'make orca-install' });
    }
  }
  if (route?.guarded) findings.push({ code: 'account-uncovered', severity: 'info', message: ORCA_ACCOUNT_REASON });
  return findings;
}

export function healthState(health) {
  if (!health || health.up !== true) return 'down';
  if (health.verified === true) return 'verified';
  if (health.foreign) return 'foreign';
  return 'unverified';
}

// Audit lines are metadata only (types/counters/placeholders), so the panel can show them without touching secrets.
// A tail read keeps a long audit.jsonl out of memory; a partial first line is dropped.
export function readAuditTail(file, { maxBytes = 64 * 1024, limit = 20 } = {}) {
  if (typeof file !== 'string' || !file) return [];
  let fd = null;
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const size = stat.size - start;
    if (size <= 0) return [];
    const buf = Buffer.alloc(size);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, size, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      if (newline === -1) return [];
      text = text.slice(newline + 1);
    }
    const recent = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || entry.dir !== 'req' || entry.rejected) continue;
      recent.push({
        at: typeof entry.ts === 'string' ? entry.ts : null,
        route: typeof entry.route === 'string' ? entry.route : null,
        upstream: typeof entry.upstream === 'string' ? entry.upstream : null,
        mode: typeof entry.mode === 'string' ? entry.mode : null,
        detections: Number.isInteger(entry.detections) ? entry.detections : 0,
        types: Array.isArray(entry.types) ? entry.types.filter(t => typeof t === 'string').slice(0, 12) : [],
        blocked: entry.blocked === true,
      });
    }
    return recent.slice(-limit).reverse();
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* best effort */ }
  }
}

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// Status must follow the port the job actually runs on: an install with `--port` writes it into the job, while
// config.port may still be the old value. A missing/zero value falls back to config.port.
export function launchAgentPort(text) {
  const match = /<string>--port<\/string>\s*<string>(\d+)<\/string>/.exec(String(text ?? ''));
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

export function launchAgentPlist({ label = ORCA_LABEL, nodePath, repoRoot, logPath, port }) {
  const server = path.join(repoRoot, 'src', 'server.js');
  const args = [nodePath, server];
  // --port must be in the job itself: the profile URL uses it, and the setter is not necessarily config.port.
  if (Number.isInteger(port) && port > 0) args.push('--port', String(port));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>' + xml(label) + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map(arg => '    <string>' + xml(arg) + '</string>'),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    '  <string>' + xml(repoRoot) + '</string>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>StandardOutPath</key>',
    '  <string>' + xml(logPath) + '</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>' + xml(logPath) + '</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}
