import { RULES } from './rules.js';
import { PLACEHOLDER_RE } from './vault.js';

function shannon(s) {
  const f = new Map();
  for (const c of s) f.set(c, (f.get(c) || 0) + 1);
  let h = 0;
  for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}
function luhn(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = +digits[i];
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return sum % 10 === 0;
}

const PRIORITY = { PRIVATE_KEY: 0, CONNSTRING: 0, EMAIL: 2, PHONE: 2, ENTROPY: 3 };

// Normalization exists only for detection; without Cf/fullwidth chars the hot path scans text as-is (M-4).
const NORM_TRIGGER = /\p{Cf}|[\uFF00-\uFFEF]/u;
const CF_RE = /\p{Cf}/u;

// Per-codepoint NFKC with Cf chars dropped: starts/ends map every cleaned UTF-16 index back to
// the source range, so returned spans and values keep original bytes for byte-exact round-trip.
function normalizeForDetect(text) {
  const starts = [], ends = [];
  let cleaned = '';
  for (let i = 0; i < text.length; ) {
    const len = text.codePointAt(i) > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + len);
    i += len;
    if (CF_RE.test(ch)) continue;
    const n = ch.normalize('NFKC');
    cleaned += n;
    for (let k = 0; k < n.length; k++) { starts.push(i - len); ends.push(i); }
  }
  return { cleaned, starts, ends };
}

// Recompiling allowlist regexes per span dominated the filter cost; cache by source string (M-3).
const allowRegexCache = new Map();
function allowRegex(entry) {
  let re = allowRegexCache.get(entry.regex);
  if (re === undefined) { re = new RegExp(entry.regex); allowRegexCache.set(entry.regex, re); }
  return re;
}

function privateKeySpans(text) {
  const spans = [];
  const beginRe = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g;
  let m;
  while ((m = beginRe.exec(text))) {
    const start = m.index;
    let end = text.indexOf('-----END', start + m[0].length);
    if (end !== -1) {
      const close = text.indexOf('-----', end + 8);
      end = close !== -1 ? close + 5 : text.length;
    } else end = Math.min(text.length, start + 16384);
    spans.push({ start, end, type: 'PRIVATE_KEY', value: text.slice(start, end), priority: 0 });
  }
  return spans;
}

export function findSpans(text, vault, cfg) {
  const norm = NORM_TRIGGER.test(text) ? normalizeForDetect(text) : null;
  const detectText = norm ? norm.cleaned : text;
  const detected = privateKeySpans(detectText);
  for (const r of RULES) {
    // The gate char is required by the pattern itself; without it the rule cannot match,
    // and running EMAIL on gate-free input backtracks quadratically (H-3).
    if (r.gate && !detectText.includes(r.gate)) continue;
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(detectText))) {
      const g = r.group || 0;
      const idx = m.indices?.[g];
      if (!idx) continue;
      const value = m[g];
      if (r.type === 'CARD' && !luhn(value.replace(/\D/g, ''))) continue;
      detected.push({ start: idx[0], end: idx[1], type: r.type, value, priority: PRIORITY[r.type] ?? 1 });
      if (m.index === r.re.lastIndex) r.re.lastIndex++;
    }
  }
  if (cfg?.enableEntropy) {
  const ere = /[A-Za-z0-9+/_-]{20,}/gd;
  let m;
  while ((m = ere.exec(detectText))) {
    const tok = m[0];
    const start = m.indices[0][0];
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(tok)) continue;
    if (detectText.slice(Math.max(0, start - 40), start).includes('base64,')) continue;
    const hasL = /[a-z]/.test(tok), hasU = /[A-Z]/.test(tok), hasD = /[0-9]/.test(tok), hasB = /[+/=]/.test(tok);
    const mixed = (hasL && hasU && hasD) || (hasB && hasD && (hasL || hasU) && tok.length >= 32);
    if (!mixed || shannon(tok) < 3.5) continue;
    detected.push({ start, end: m.indices[0][1], type: 'ENTROPY', value: tok, priority: 3 });
  }
  }
  const spans = vault.exactSpans(text).map(s => ({ ...s, priority: 0 }));
  for (const s of detected) {
    if (!norm) { spans.push(s); continue; }
    const start = norm.starts[s.start], end = norm.ends[s.end - 1];
    spans.push({ ...s, start, end, value: text.slice(start, end) });
  }
  const allow = cfg?.allowlist || [];
  const filtered = spans.filter(s => !allow.some(a => typeof a === 'string' ? s.value.includes(a) : allowRegex(a).test(s.value)));
  filtered.sort((a, b) => (a.priority - b.priority) || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  return filterOverlaps(filtered);
}

// Spans arrive in acceptance-priority order; accepted stays sorted by start, so only the
// insertion-point neighbors can overlap — binary search instead of a scan per span (M-12).
export function filterOverlaps(spans) {
  const accepted = [];
  for (const s of spans) {
    let lo = 0, hi = accepted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (accepted[mid].start <= s.start) lo = mid + 1; else hi = mid; }
    const prev = accepted[lo - 1], next = accepted[lo];
    if ((prev !== undefined && prev.end > s.start) || (next !== undefined && next.start < s.end)) continue;
    accepted.splice(lo, 0, s);
  }
  return accepted;
}

export function maskText(text, vault, cfg, detections) {
  const spans = findSpans(text, vault, cfg);
  if (!spans.length) return text;
  let out = '', last = 0;
  for (const s of spans) {
    const ph = vault.register(s.value, s.type);
    if (!ph) continue;
    out += text.slice(last, s.start) + ph;
    last = s.end;
    detections?.push({ type: s.type, id: ph });
  }
  out += text.slice(last);
  return out;
}

export function restoreText(text, vault, { jsonEscape = false } = {}) {
  return text.replace(PLACEHOLDER_RE, ph => {
    const v = vault.restore(ph);
    if (v === undefined) return ph;
    return jsonEscape ? JSON.stringify(v).slice(1, -1) : v;
  });
}