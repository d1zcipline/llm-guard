export const RULES = [
  { type: 'ANTHROPIC', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/gd },
  { type: 'AWS', re: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/gd },
  { type: 'GITHUB', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{20,255})\b/gd },
  { type: 'GITLAB', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/gd },
  { type: 'SLACK', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gd },
  { type: 'STRIPE', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{20,}\b/gd },
  { type: 'OPENAI', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/gd },
  { type: 'GOOGLE', re: /\bAIza[0-9A-Za-z_-]{35}\b/gd },
  { type: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/gd, gate: 'eyJ' },
  // `_` is a word char, so a leading \b skipped .env-style names (DB_PASSWORD=, MY_API_KEY=): the
  // lookbehind only blocks a keyword preceded by a letter/digit, not by `_` or `-`.
  // An optional closing quote after the keyword covers JSON/JS keys like {"password": "..."} (F-04).
  { type: 'GENERIC_ASSIGN', re: /(?<![A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"',;]{8,})/gid, group: 1 },
  // Quoted values may contain spaces (`PASSWORD="my super secret pass"`). Separate double/single
  // branches stop the inner class at its own unescaped delimiter, so a short value cannot cross `"`
  // and swallow a later quoted phrase; the threshold still keeps short quoted prose out.
  { type: 'GENERIC_ASSIGN', re: /(?<![A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*"((?:\\.|[^"\\\r\n]){8,}?)"/gid, group: 1 },
  { type: 'GENERIC_ASSIGN', re: /(?<![A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*'((?:\\.|[^'\\\r\n]){8,}?)'/gid, group: 1 },
  // Passwords may contain '/' and '@' (percent-encoded too): the greedy class plus the host lookahead
  // masks the whole password instead of leaking the part before the separator (R2-CORE-12).
  { type: 'CONNSTRING', re: /\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https|http):\/\/[^:\s/?#]+:([^\s?#]{1,512})@(?=[A-Za-z0-9])/gid, group: 1, gate: '://' },
  // EMAIL is scanned in windows around '@' in detect.js: the body-wide regex was linear but cost
  // ~0.26 ms/KB (R2-CORE-03), and it truncated local parts longer than 64 (R2-CORE-08).
  { type: 'EMAIL', scan: 'email' },
  { type: 'PHONE', re: /(?:\+7|8)[ \t]?\(?\d{3}\)?[ \t]?\d{3}[ \t-]?\d{2}[ \t-]?\d{2}\b/gd },
  { type: 'CARD', re: /\b(?:\d{4}[ -]?){3}\d{1,4}\b|\b\d{13,19}\b/gd },
];

// Structured data (tool_use.input, JSON arguments) carries the credential keyword as an object key:
// the same keyword list decides whether a direct string value is assignment-shaped.
export const GENERIC_ASSIGN_KEY_RE = /(?<![A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*$/i;
