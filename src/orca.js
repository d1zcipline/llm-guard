// Orca integration: Orca runs DSH on the shared harness home, so the DeepSeek API route is redirected by the `acp`
// profile patch, not by DEEPSEEK_BASE_URL. The env var also moves the account route and breaks it; the profile row
// `llm-deepseek` is API-only. The proxy itself is kept alive by launchd, never spawned by Orca.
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

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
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
