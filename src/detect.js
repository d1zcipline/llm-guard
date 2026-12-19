import { RULES } from './rules.js';
import { PLACEHOLDER_RE, MIN_GLOBAL_SECRET_LEN, SpanLimitError } from './vault.js';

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

// Every detection is an object, and a span-dense leaf legitimately produces millions of tiny
// matches (8 MB of minimal emails measured ~470 MB RSS). Over the cap findSpans signals, maskText
// degrades to chunk masking: never drop spans, or a decoy flood would hide a real secret (R2-CORE-05).
const MAX_SPANS = 100000;
// A single hostile token (unterminated PEM, huge email local part) must not be registered as one
// multi-megabyte value: masking it in bounded pieces keeps memory proportional to the body.
export const MAX_SPAN_CHUNK = 64 * 1024;
// Chunk size for the span-dense fallback.
const MAX_CHUNK = 64 * 1024;
// Cap for vault matches protected globally in the span-dense fallback (the rest is matched per chunk).
const MAX_PROTECTED_VAULT = 4096;

// NFKC folds any non-ASCII char into ASCII (fullwidth, mathematical alphanumerics, enclosed forms),
// so the trigger is "any non-ASCII"; the run fast path keeps plain ASCII bodies free (RT2-02).
const NORM_TRIGGER = /[^\x00-\x7F]/u;
const CF_RE = /\p{Cf}/u;
const MAX_NORM_INPUT = 4 * 1024 * 1024;
const MAX_NORM_CLEANED = 4 * 1024 * 1024;
// Expansion chars (U+FDFA folds to 18 units) can blow the cleaned budget on a small body; such a
// body is normalized per source chunk instead of falling back to a raw scan (RT2-02a). Bodies over
// MAX_NORM_INPUT with any non-ASCII take the same path: a raw scan would let a fullwidth/ZWSP/math
// obfuscated secret through (R3-REV-11).
const MAX_NORM_CHUNK = 128 * 1024;
const NORM_CHUNK = 1 << 16;
// Windows scan [core chunk + lookahead tail], so a rule token straddling the core boundary is seen
// whole by one window; the next window starts at the boundary, so nothing is masked twice.
const MAX_NORM_CARRY = 64 * 1024;
// Degraded chunk masking needs only short lookahead: bounded rule spans are ≤512 chars (CONNSTRING),
// phones ≤24; only oversized tokens on a forced boundary stay a documented residual. Kept small so
// dense bodies pay only a few percent of extra scanning (4 KiB lookahead over a 64 KiB chunk).
const MAX_CHUNK_CARRY = 4 * 1024;

// PEM END search budget: a real key fits well under this; past it the unterminated tail is masked
// entirely, so no key material leaks past a fixed window (R2-CORE-06).
const PEM_END_BUDGET = 256 * 1024;

// Compiling allowlist regexes per span dominated the filter cost; cache by source string (M-3).
const allowRegexCache = new Map();
function allowRegex(entry) {
  // findSpans is exported and can be called without normalizeConfig, so a missing regex must fail closed
  // instead of compiling to /(?:)/ and allowlisting every detections (C-10).
  if (!entry || typeof entry.regex !== 'string' || !entry.regex) throw new Error('allowlist entry must have a non-empty regex string');
  let re = allowRegexCache.get(entry.regex);
  if (re === undefined) { re = new RegExp(entry.regex); allowRegexCache.set(entry.regex, re); }
  return re;
}

export function isAllowlisted(value, cfg) {
  for (const a of cfg?.allowlist || []) {
    if (typeof a === 'string' ? value.includes(a) : allowRegex(a).test(value)) return true;
  }
  return false;
}

const normCharCache = new Map();
function normalizedChar(cp) {
  if (cp >= 0xff01 && cp <= 0xff5e) return String.fromCharCode(cp - 0xfee0);
  let n = normCharCache.get(cp);
  if (n === undefined) {
    const ch = String.fromCodePoint(cp);
    n = CF_RE.test(ch) ? '' : ch.normalize('NFKC');
    normCharCache.set(cp, n);
  }
  return n;
}

// NFKC per code point with Cf dropped. The old version stored 8 bytes of Uint32 mapping per cleaned
// unit, so a 4 MB ASCII body with one ZWSP cost ~0.6 s and ~270 MB (R2-CORE-14). A segment per shape
// change maps cleaned indices back to source ranges instead: ASCII/identity runs are merged 1:1,
// expansions and astral pairs keep their (source units, cleaned units per source unit) ratio.
function normalizeForDetect(text) {
  const parts = [];
  const segs = [];
  let buf = '', cleanedLen = 0, run = null, i = 0;
  const flush = () => { if (buf.length >= NORM_CHUNK) { parts.push(buf); buf = ''; } };
  const append = (n) => { buf += n; flush(); };
  const segment = (src, count, step, srcUnits, per) => {
    if (step === 1 && run !== null && run.step === 1 && run.src + run.n === src && run.start + run.n === cleanedLen) {
      run.n += count;
      return;
    }
    if (step === 0 && run !== null && run.step === 0 && run.srcUnits === srcUnits && run.per === per
      && run.src + (run.n / per) * srcUnits === src) {
      run.n += count;
      return;
    }
    run = { src, start: cleanedLen, n: count, step, srcUnits, per };
    segs.push(run);
  };
  const changed = [];
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c < 0x80) {
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) < 0x80) j++;
      if (cleanedLen + (j - i) > MAX_NORM_CLEANED) return null;
      segment(i, j - i, 1, 1, 1);
      append(text.slice(i, j));
      cleanedLen += j - i;
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < text.length && text.charCodeAt(j) >= 0x80) j++;
    const runText = text.slice(i, j);
    // Most non-ASCII runs (Cyrillic, CJK, emoji) are NFKC-stable: normalize the run once instead of
    // per code point. Per-char normalization stays the fallback for runs that actually change.
    const normalized = runText.normalize('NFKC');
    if (normalized === runText && !CF_RE.test(runText)) {
      if (cleanedLen + runText.length > MAX_NORM_CLEANED) return null;
      segment(i, runText.length, 1, 1, 1);
      append(runText);
      cleanedLen += runText.length;
      i = j;
      continue;
    }
    while (i < j) {
      const code = text.charCodeAt(i);
      const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < j && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
      const srcUnits = pair ? 2 : 1;
      const n = normalizedChar(pair ? text.codePointAt(i) : code);
      const src = i;
      i += srcUnits;
      if (n === '') { run = null; continue; } // dropped Cf shifts source vs cleaned indices
      if (cleanedLen + n.length > MAX_NORM_CLEANED) return null;
      if (n.length === 1 && srcUnits === 1) segment(src, 1, 1, 1, 1);
      else segment(src, n.length, 0, srcUnits, n.length);
      changed.push(n);
      cleanedLen += n.length;
      if (changed.length >= 8192) { append(changed.join('')); changed.length = 0; }
    }
    if (changed.length) { append(changed.join('')); changed.length = 0; }
  }
  if (buf) parts.push(buf);
  return { cleaned: parts.join(''), segs };
}

function segAt(segs, idx) {
  let lo = 0, hi = segs.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (segs[mid].start <= idx) lo = mid; else hi = mid - 1; }
  return segs[lo];
}
function normSourceStart(segs, idx) {
  const s = segAt(segs, idx);
  return s.step === 1 ? s.src + (idx - s.start) : s.src + Math.floor((idx - s.start) / s.per) * s.srcUnits;
}
function normSourceEnd(segs, idx) {
  const s = segAt(segs, idx);
  return s.step === 1 ? s.src + (idx - s.start) + 1 : normSourceStart(segs, idx) + s.srcUnits;
}

// Spans are handed to the callback one by one: the caller can mask them on the fly, so a flood of
// 100k+ BEGIN/END markers never becomes an array nor trips the span cap inside the degraded path.
function walkPrivateKeySpans(text, onSpan) {
  const beginRe = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g;
  // noEndUntil remembers the prefix already verified to hold no END, so a flood of BEGIN markers
  // stays linear instead of rescanning the remainder for every marker (A-3).
  let noEndUntil = 0;
  let m;
  while ((m = beginRe.exec(text))) {
    const start = m.index;
    const winEnd = Math.min(text.length, start + PEM_END_BUDGET);
    const from = Math.max(noEndUntil, start + m[0].length);
    let end = -1;
    if (from < winEnd) {
      const rel = text.indexOf('-----END', from);
      if (rel !== -1 && rel < winEnd) end = rel;
      else noEndUntil = Math.max(noEndUntil, winEnd);
    }
    if (end === -1) {
      // No END inside the budget: an unclosed key has no trustworthy boundary, so mask the rest of
      // the document rather than leaking the tail of a truncated/big key (R2-CORE-06).
      onSpan({ start, end: text.length, type: 'PRIVATE_KEY', priority: 0, unterminated: true });
      break;
    }
    const closeRel = text.indexOf('-----', end + 8);
    if (closeRel !== -1 && closeRel < winEnd) end = closeRel + 5;
    else end = winEnd;
    onSpan({ start, end, type: 'PRIVATE_KEY', priority: 0 });
  }
}

function privateKeySpans(text, maxSpans = Infinity) {
  const spans = [];
  walkPrivateKeySpans(text, s => {
    spans.push(s);
    if (spans.length > maxSpans) throw new SpanLimitError('private key');
  });
  return spans;
}

function isAlnumCode(c) { return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122); }
function isLetterCode(c) { return (c >= 65 && c <= 90) || (c >= 97 && c <= 122); }
function isLocalCode(c) { return isAlnumCode(c) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45; }
function isDomainCode(c) { return isAlnumCode(c) || c === 46 || c === 45; }

// Matches /[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}/ anchored right after '@': the greedy class backtracks
// to the last dot that leaves a 2+ letter TLD. Pure charCode work, no regex engine.
function emailDomainEnd(text, at) {
  const start = at + 1;
  const maxRun = Math.min(text.length, start + 253);
  let runEnd = start;
  while (runEnd < maxRun && isDomainCode(text.charCodeAt(runEnd))) runEnd++;
  for (let p = runEnd; p > start; p--) {
    if (p >= text.length || text.charCodeAt(p) !== 46) continue;
    let q = p + 1;
    while (q < text.length && isLetterCode(text.charCodeAt(q))) q++;
    if (q - p - 1 >= 2) return q;
  }
  return -1;
}

// The body-wide EMAIL regex was linear but cost ~0.26 ms/KB (a 32 MB body blocked the loop ~9 s,
// R2-CORE-03). Scanning windows around '@' keeps it linear with a tiny constant; walking to the
// start of the local run also masks local parts longer than 64 instead of leaking their prefix
// (R2-CORE-08). Cursor semantics follow the old /g scan so overlapping matches do not appear.
function emailSpans(text, maxSpans = Infinity) {
  const spans = [];
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor);
    if (at === -1) break;
    const end = emailDomainEnd(text, at);
    if (end === -1) { cursor = at + 1; continue; }
    let start = at;
    while (start > cursor && isLocalCode(text.charCodeAt(start - 1))) start--;
    if (start === at) { cursor = end; continue; }
    spans.push({ start, end, type: 'EMAIL', priority: 2 });
    if (spans.length > maxSpans) throw new SpanLimitError('email');
    cursor = end;
  }
  return spans;
}

// One pass over the detection text: structural rules plus EMAIL windows. Values are not sliced here;
// finishSpans materialises them from the original text so byte-exact round-trip is preserved.
function rawSpans(detectText, cfg, includePem = true) {
  const detected = includePem ? privateKeySpans(detectText, MAX_SPANS) : [];
  for (const r of RULES) {
    if (r.scan) continue;
    // The gate char is required by the pattern itself; without it the rule cannot match,
    // and running EMAIL on gate-free input backtracks quadratically (H-3).
    if (r.gate && !detectText.includes(r.gate)) continue;
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(detectText))) {
      const g = r.group || 0;
      const idx = m.indices?.[g];
      if (!idx) continue;
      if (r.type === 'CARD' && !luhn(m[g].replace(/\D/g, ''))) continue;
      detected.push({ start: idx[0], end: idx[1], type: r.type, priority: PRIORITY[r.type] ?? 1 });
      if (detected.length > MAX_SPANS) throw new SpanLimitError('rule ' + r.type);
      if (m.index === r.re.lastIndex) r.re.lastIndex++;
    }
  }
  for (const s of emailSpans(detectText, MAX_SPANS - detected.length)) detected.push(s);
  if (cfg?.enableEntropy) {
    const ere = /[A-Za-z0-9+/_-]{20,}/gd;
    let m;
    while ((m = ere.exec(detectText))) {
      const tok = m[0];
      const start = m.indices[0][0];
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(tok)) continue;
      if (detectText.slice(Math.max(0, start - 40), start).includes('base64,')) continue;
      const hasL = /[a-z]/.test(tok), hasU = /[A-Z]/.test(tok), hasD = /[0-9]/.test(tok), hasB = /[+/=]/.test(tok);
      // A '/'-heavy token is usually a URL or path fragment; a real base64 body also carries a '+' or '='.
      // Requiring that sigil keeps entropy detection usable (audit G4) without masking documentation links.
      const pathLike = tok.includes('/') && !/[+=]/.test(tok);
      const mixed = !pathLike && ((hasL && hasU && hasD) || (hasB && hasD && (hasL || hasU) && tok.length >= 32));
      if (!mixed || shannon(tok) < 3.5) continue;
      detected.push({ start, end: m.indices[0][1], type: 'ENTROPY', priority: 3 });
      if (detected.length > MAX_SPANS) throw new SpanLimitError('entropy');
    }
  }
  return detected;
}

// Known placeholders are the only ranges a span may be clipped at: a fabricated [[GUARD_..]] must not
// cancel masking of the secret next to it (R2-CORE-04), and Cf/fullwidth obfuscation is handled by
// scanning the normalized text (R2-CORE-07).
function knownPlaceholderRanges(detectText, vault, segs, offset, out) {
  if (!detectText.includes('[[GUARD_')) return;
  PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_RE.exec(detectText))) {
    if (!vault.byPlaceholder.has(m[0])) continue;
    const start = segs ? normSourceStart(segs, m.index) : m.index;
    const end = segs ? normSourceEnd(segs, m.index + m[0].length - 1) : m.index + m[0].length;
    out.push({ start: start + offset, end: end + offset });
  }
}

function firstOverlap(ranges, pos) {
  let lo = 0, hi = ranges.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ranges[mid].start < pos) lo = mid + 1; else hi = mid; }
  while (lo > 0 && ranges[lo - 1].end > pos) lo--;
  return lo;
}

// Trim spans around known placeholder ranges instead of dropping them: the secret before/after a
// placeholder still gets masked, the placeholder itself is left untouched (B-3, R2-CORE-04).
function finishSpans(spans, text, vault, cfg, phRanges) {
  let list = spans;
  if (phRanges.length) {
    list = [];
    for (const s of spans) {
      let start = s.start;
      let clipped = false;
      for (let i = firstOverlap(phRanges, s.start); i < phRanges.length && phRanges[i].start < s.end; i++) {
        const r = phRanges[i];
        if (r.end <= start) continue;
        if (r.start > start) list.push({ start, end: Math.min(r.start, s.end), type: s.type, priority: s.priority });
        clipped = true;
        start = Math.max(start, r.end);
        if (start >= s.end) break;
      }
      if (!clipped) list.push(s);
      else if (start < s.end) list.push({ start, end: s.end, type: s.type, priority: s.priority });
    }
  }
  const filtered = [];
  for (const s of list) {
    s.value = text.slice(s.start, s.end);
    if (isAllowlisted(s.value, cfg)) continue;
    filtered.push(s);
  }
  filtered.sort((a, b) => (a.priority - b.priority) || (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  return filterOverlaps(filtered);
}

// Spans arrive in acceptance-priority order; accepted spans are pairwise disjoint, so only the
// predecessor and successor by start can overlap a candidate. A treap gives O(log n) neighbour
// lookup and insert; the previous binary-search plus splice version shifted the array tail on every
// middle insertion, i.e. O(n²) on alternating span lengths (2.4 MB of interleaved emails: ~3.7 s
// vs minutes at maxBodyBytes, R2-CORE-01).
function treapInsert(node, span) {
  const entry = { span, prio: Math.random(), left: null, right: null };
  if (node === null) return entry;
  if (span.start < node.span.start) {
    node.left = treapInsert(node.left, span);
    if (node.left.prio > node.prio) { const l = node.left; node.left = l.right; l.right = node; node = l; }
  } else {
    node.right = treapInsert(node.right, span);
    if (node.right.prio > node.prio) { const r = node.right; node.right = r.left; r.left = node; node = r; }
  }
  return node;
}

export function filterOverlaps(spans) {
  let root = null;
  for (const span of spans) {
    let prev = null, next = null, node = root;
    while (node !== null) {
      if (node.span.start <= span.start) { prev = node.span; node = node.right; }
      else { next = node.span; node = node.left; }
    }
    if ((prev !== null && prev.end > span.start) || (next !== null && next.start < span.end)) continue;
    root = treapInsert(root, span);
  }
  const accepted = [];
  const stack = [];
  let node = root;
  while (node !== null || stack.length) {
    while (node !== null) { stack.push(node); node = node.left; }
    node = stack.pop();
    accepted.push(node.span);
    node = node.right;
  }
  return accepted;
}

function vaultSpans(spans, text, vault, remaining) {
  if (remaining <= 0) throw new SpanLimitError('vault scan');
  for (const s of vault.exactSpans(text, remaining)) spans.push({ start: s.start, end: s.end, type: s.type, priority: 0 });
}

// Bodies over the whole-body normalization budget are normalized per source chunk: a raw scan would
// silently skip unicode-obfuscated secrets (RT2-02a, R3-REV-11). PEM and vault values may contain
// whitespace and straddle windows, so they are detected once over the body; rule spans are
// whitespace-free, hence a window core ending at a newline can never cut one. The lookahead tail
// covers tokens crossing a forced (no-newline) boundary, and spans starting past the core are left
// to the next window, so every token is masked exactly once.
function findSpansChunked(text, vault, cfg) {
  const spans = [];
  const phRanges = [];
  for (const s of privateKeySpans(text, MAX_SPANS)) spans.push(s);
  vaultSpans(spans, text, vault, MAX_SPANS - spans.length);
  let start = 0;
  while (start < text.length) {
    let cut = Math.min(text.length, start + MAX_NORM_CHUNK);
    if (cut < text.length) {
      const nl = text.lastIndexOf('\n', cut);
      if (nl > start + (MAX_NORM_CHUNK >> 1)) cut = nl + 1;
    }
    const windowEnd = Math.min(text.length, cut + MAX_NORM_CARRY);
    const chunk = text.slice(start, windowEnd);
    const norm = normalizeForDetect(chunk);
    const detectText = norm ? norm.cleaned : chunk;
    for (const s of rawSpans(detectText, cfg, false)) {
      const absStart = (norm ? normSourceStart(norm.segs, s.start) : s.start) + start;
      if (absStart >= cut) continue; // this token starts in the lookahead tail: the next window owns it
      const absEnd = (norm ? normSourceEnd(norm.segs, s.end - 1) : s.end) + start;
      spans.push({ start: absStart, end: absEnd, type: s.type, priority: s.priority });
      if (spans.length > MAX_SPANS) throw new SpanLimitError('chunked scan');
    }
    knownPlaceholderRanges(detectText, vault, norm ? norm.segs : null, start, phRanges);
    start = cut;
  }
  // Overlapping windows can report the same placeholder range twice; sorting keeps firstOverlap's
  // contract (ranges ascending by start).
  phRanges.sort((a, b) => a.start - b.start);
  return finishSpans(spans, text, vault, cfg, phRanges);
}

export function findSpans(text, vault, cfg) {
  const spans = [];
  const phRanges = [];
  // ASCII cannot be NFKC-obfuscated, so arbitrarily large plain bodies keep the cheap raw scan.
  if (!NORM_TRIGGER.test(text)) {
    for (const s of rawSpans(text, cfg)) spans.push(s);
    knownPlaceholderRanges(text, vault, null, 0, phRanges);
    vaultSpans(spans, text, vault, MAX_SPANS - spans.length);
    return finishSpans(spans, text, vault, cfg, phRanges);
  }
  if (text.length <= MAX_NORM_INPUT) {
    const norm = normalizeForDetect(text);
    if (norm !== null) {
      for (const s of rawSpans(norm.cleaned, cfg)) {
        spans.push({
          start: normSourceStart(norm.segs, s.start),
          end: normSourceEnd(norm.segs, s.end - 1),
          type: s.type,
          priority: s.priority,
        });
      }
      knownPlaceholderRanges(norm.cleaned, vault, norm.segs, 0, phRanges);
      vaultSpans(spans, text, vault, MAX_SPANS - spans.length);
      return finishSpans(spans, text, vault, cfg, phRanges);
    }
  }
  return findSpansChunked(text, vault, cfg);
}

// A GENERIC_ASSIGN hit on source code (a keyword assigned a call expression or a path) is a false
// positive: masked inline it costs nothing, but registered globally it rewrites that fragment in
// every later request (G5).
const CODE_LIKE_VALUE = /[()[\]{}./\\$`]/;
export function isCodeLikeAssign(type, value) {
  return type === 'GENERIC_ASSIGN' && CODE_LIKE_VALUE.test(value);
}

// A registered value is what restore returns; masking one huge token in bounded pieces keeps the
// vault and the output proportional to the body even for a 32 MB single-token leaf (R2-CORE-05/06).
function spanPlaceholders(text, span, vault, detections) {
  let out = '';
  for (let pos = span.start; pos < span.end; pos += MAX_SPAN_CHUNK) {
    const end = Math.min(pos + MAX_SPAN_CHUNK, span.end);
    const value = text.slice(pos, end);
    const inline = end - pos < MIN_GLOBAL_SECRET_LEN || isCodeLikeAssign(span.type, value);
    const ph = vault.register(value, span.type, inline);
    if (!ph) throw new Error('secret placeholder registration failed');
    out += ph;
    detections?.push({ type: span.type, id: ph });
  }
  // no END inside the PEM budget: the audit needs to see that the masking was open-ended (R2-CORE-06)
  if (span.unterminated) detections?.push({ type: 'PRIVATE_KEY_UNTERMINATED' });
  return out;
}

function applySpans(text, spans, vault, detections) {
  if (!spans.length) return text;
  let out = '', last = 0;
  for (const s of spans) {
    out += text.slice(last, s.start) + spanPlaceholders(text, s, vault, detections);
    last = s.end;
  }
  out += text.slice(last);
  return out;
}

// Span-dense fallback: memory stays proportional to one chunk instead of the whole body. Spans that
// may contain whitespace/newlines (PEM, vault values) are masked first; the rest is split at a
// whitespace boundary, where no rule span starts or ends except inside a phone number.
function maskChunked(text, vault, cfg, detections) {
  let out = '';
  let start = 0;
  while (start < text.length) {
    let cut = Math.min(text.length, start + MAX_CHUNK);
    if (cut < text.length) {
      for (let j = cut; j > start + MAX_CHUNK * 3 / 4; j--) {
        const c = text.charCodeAt(j);
        if (c === 32 || c === 10 || c === 9 || c === 13) { cut = j + 1; break; }
      }
    }
    // Scan past the cut: a phone or token straddling a forced/whitespace boundary is seen whole here,
    // while spans starting at/after the cut are left to the next window so nothing is masked twice.
    const windowEnd = Math.min(text.length, cut + MAX_CHUNK_CARRY);
    const windowText = text.slice(start, windowEnd);
    const spans = findSpans(windowText, vault, cfg);
    let last = 0;
    for (const s of spans) {
      if (s.start >= cut - start) break;
      out += windowText.slice(last, s.start) + spanPlaceholders(windowText, s, vault, detections);
      last = s.end;
    }
    const next = Math.max(cut - start, last);
    out += text.slice(start + last, start + next);
    start += next;
  }
  return out;
}

function maskDenseText(text, vault, cfg, detections) {
  // One detection object per masked span would re-create the very amplification this path exists to
  // avoid: count types into a sink and hand the audit one entry per type (types are what blockTypes
  // and the audit use; values are never recorded).
  const counts = new Map();
  const sink = { push: entry => counts.set(entry.type, (counts.get(entry.type) || 0) + 1) };
  // Values that may contain whitespace are protected globally only up to a bound: a dense hit list
  // must not become the next unbounded allocation. Beyond it, per-chunk findSpans still matches vault
  // values inside every chunk (only a value straddling a chunk boundary can be missed).
  const protectedVault = [];
  try {
    for (const s of vault.exactSpans(text, MAX_PROTECTED_VAULT)) protectedVault.push({ start: s.start, end: s.end, type: s.type });
  } catch (e) {
    if (!(e instanceof SpanLimitError)) throw e;
    protectedVault.length = 0;
  }
  protectedVault.sort((a, b) => a.start - b.start);
  let out = '', last = 0, vi = 0;
  const maskGap = to => {
    if (to > last) { out += maskChunked(text.slice(last, to), vault, cfg, sink); last = to; }
  };
  // Clipping on the left keeps a span tail covered even when a bigger protected span was emitted first.
  const maskProtected = s => {
    if (s.end <= last) return;
    const start = Math.max(s.start, last);
    maskGap(start);
    for (let pos = start; pos < s.end; pos += MAX_SPAN_CHUNK) {
      const end = Math.min(pos + MAX_SPAN_CHUNK, s.end);
      const value = text.slice(pos, end);
      const ph = vault.register(value, s.type, isCodeLikeAssign(s.type, value));
      if (!ph) throw new Error('secret placeholder registration failed');
      out += ph;
      sink.push({ type: s.type });
    }
    if (s.unterminated) sink.push({ type: 'PRIVATE_KEY_UNTERMINATED' });
    last = s.end;
  };
  walkPrivateKeySpans(text, pem => {
    while (vi < protectedVault.length && protectedVault[vi].start < pem.start) maskProtected(protectedVault[vi++]);
    maskProtected(pem);
  });
  while (vi < protectedVault.length) maskProtected(protectedVault[vi++]);
  maskGap(text.length);
  if (detections) {
    detections.push({ type: 'DETECT_LIMIT', degraded: true });
    for (const [type, count] of counts) detections.push({ type, count });
  }
  return out;
}

export function maskText(text, vault, cfg, detections) {
  const evictedBefore = vault.evictions || 0;
  const coldDroppedBefore = vault.coldEvictions || 0;
  let out;
  try {
    out = applySpans(text, findSpans(text, vault, cfg), vault, detections);
  } catch (e) {
    if (!(e instanceof SpanLimitError)) throw e;
    out = maskDenseText(text, vault, cfg, detections);
  }
  // VAULT_EVICT is a demotion: the value left the matcher but its placeholder still restores from the
  // cold store. VAULT_COLD_DROP means the cold cap forced an honest loss of restore (LIVE-1, R3-REV-09).
  const evicted = (vault.evictions || 0) - evictedBefore;
  if (detections && evicted > 0) detections.push({ type: 'VAULT_EVICT', evicted });
  const coldDropped = (vault.coldEvictions || 0) - coldDroppedBefore;
  if (detections && coldDropped > 0) detections.push({ type: 'VAULT_COLD_DROP', dropped: coldDropped });
  return out;
}

export function restoreText(text, vault, { jsonEscape = false } = {}) {
  return text.replace(PLACEHOLDER_RE, ph => {
    const v = vault.restore(ph);
    if (v === undefined) return ph;
    return jsonEscape ? JSON.stringify(v).slice(1, -1) : v;
  });
}
