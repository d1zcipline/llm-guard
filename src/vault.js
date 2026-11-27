import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const PLACEHOLDER_RE = /\[\[GUARD_[A-Z_]+_[0-9a-f]{8,16}\]\]/g;
export const PLACEHOLDER_PREFIX_RE = /^\[\[GUARD_[A-Z_]*_?[0-9a-f]{0,16}\]{0,2}$/;
export const MAX_PLACEHOLDER_LEN = 64;
// Short values are masked inline only: one common short substring in the global matcher poisons
// the text of every request and distorts how models see ordinary code (LIVE-1).
export const MIN_GLOBAL_SECRET_LEN = 8;
// Explicit secretFiles entries are operator-declared secrets, not common substrings sniffed from
// traffic: they keep the round-1 floor of 6 so a 6-7 char password from a file stays protected.
export const MIN_SECRET_FILE_LEN = 6;
// The vault is process-global and used to grow without bound: a single request can inflate it with
// thousands of common substrings, and every inflation also makes later automaton rebuilds cheaper to
// trigger for an attacker (LIVE-1, R2-CORE-02). LRU eviction bounds memory; an evicted placeholder
// stops restoring - that trade-off is documented in docs/security.md.
export const MAX_VAULT_ENTRIES = 10000;
export const MAX_VAULT_CHARS = 8 * 1024 * 1024;
// A single span value longer than this is never registered whole: detect.js masks long tokens in
// bounded pieces, so the vault never holds a multi-megabyte value (R2-CORE-05/06).
export const MAX_VAULT_VALUE_LEN = 512 * 1024;

// Detection over a span-dense leaf can produce millions of matches; the cap is signalled to the
// caller instead of silently dropping spans, so masking can degrade (chunk mode) but no secret can
// hide behind a decoy flood (R2-CORE-05).
export class SpanLimitError extends Error {
  constructor(where) {
    super('detection span limit exceeded (' + where + ')');
    this.name = 'SpanLimitError';
  }
}

// Id length grows on placeholder collision with a different value (M-13).
const ID_LENGTHS = [8, 10, 12, 16];

// Rebuild the automaton only when a delta scan would cost more than the rebuild itself. Measured on
// this codebase: indexOf over the text runs ~40 GB/s, automaton build ~25 Mvalue-chars/s.
const REBUILD_COST_RATIO = 3400;

// One automaton pass over the text replaces a scan per registered value (M-5).
function buildAutomaton(values) {
  const root = { next: new Map(), fail: null, out: [] };
  for (const value of values) {
    let node = root;
    for (let j = 0; j < value.length; j++) {
      // exactSpans advances by UTF-16 code units; the trie must be keyed the same way,
      // otherwise values with astral chars (surrogate pairs) stop matching.
      const ch = value[j];
      let child = node.next.get(ch);
      if (!child) { child = { next: new Map(), fail: null, out: [] }; node.next.set(ch, child); }
      node = child;
    }
    node.out.push(value);
  }
  const queue = [];
  for (const child of root.next.values()) { child.fail = root; queue.push(child); }
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    for (const [ch, child] of node.next) {
      queue.push(child);
      let fail = node.fail;
      while (fail !== null && !fail.next.has(ch)) fail = fail.fail;
      child.fail = fail !== null ? fail.next.get(ch) ?? root : root;
      for (const value of child.fail.out) if (!child.out.includes(value)) child.out.push(value);
    }
  }
  return root;
}

export class Vault {
  constructor() {
    this.byPlaceholder = new Map();
    this.byValue = new Map();
    this.loadWarnings = [];
    this.runtimeWarnings = [];
    this.evictions = 0;
    this._ac = null;
    this._acValues = 0;
    this._acChars = 0;
    this._delta = [];
    this._inline = new Set();
    this._valueChars = 0;
    this._evictedPending = 0;
  }
  get size() { return this.byValue.size; }
  // Random ids leave no value fingerprint across restarts; stability within one vault comes
  // from byValue dedup. Overridable seam so tests can force the collision ladder deterministically.
  _newId(len) { return randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len); }
  // Map insertion order is the LRU order: re-inserting a used value moves it to the young end.
  _touch(value) {
    const ph = this.byValue.get(value);
    if (ph === undefined) return;
    this.byValue.delete(value);
    this.byValue.set(value, ph);
  }
  _evict() {
    let evicted = 0;
    while (this.byValue.size > MAX_VAULT_ENTRIES || this._valueChars > MAX_VAULT_CHARS) {
      const first = this.byValue.keys().next();
      if (first.done) break;
      const value = first.value;
      const ph = this.byValue.get(value);
      this.byValue.delete(value);
      this.byPlaceholder.delete(ph);
      this._inline.delete(value);
      this._valueChars -= value.length;
      evicted++;
      this.evictions++;
    }
    if (!evicted) return;
    // Rebuilding the automaton right here would let every registration past the cap pay a rebuild
    // (and a request could pay thousands of them); stale entries are skipped by exactSpans instead,
    // and the rebuild happens lazily once enough values went away.
    this._evictedPending += evicted;
    if (this.runtimeWarnings.length < 100) this.runtimeWarnings.push({ reason: 'vault-capacity', evicted, size: this.byValue.size });
  }
  register(value, type, inline = false) {
    if (typeof value !== 'string' || value.length < 1) return null;
    if (value.length > MAX_VAULT_VALUE_LEN) return null;
    const existing = this.byValue.get(value);
    if (existing) {
      this._touch(value);
      // promotion from inline to global: the value was sniffed in-context before, so add it to the delta scan.
      if (!inline && this._inline.delete(value)) this._delta.push(value);
      return existing;
    }
    for (const len of ID_LENGTHS) {
      const ph = `[[GUARD_${type}_${this._newId(len)}]]`;
      if (this.byPlaceholder.has(ph)) continue; // occupied by another value: longer id, fresh randomness
      this.byValue.set(value, ph);
      this.byPlaceholder.set(ph, { value, type });
      this._valueChars += value.length;
      // Short sniffed secrets stay out of the global matcher: masking every occurrence of one character would poison unrelated text (A-1).
      if (inline) this._inline.add(value);
      else this._delta.push(value);
      if (this.byValue.size > MAX_VAULT_ENTRIES || this._valueChars > MAX_VAULT_CHARS) this._evict();
      return ph;
    }
    return null; // every id length collides with another value: skip rather than overwrite
  }
  restore(ph) {
    const entry = this.byPlaceholder.get(ph);
    if (entry === undefined) return undefined;
    this._touch(entry.value);
    return entry.value;
  }
  exactSpans(text, maxSpans = Infinity) {
    const globalCount = this.byValue.size - this._inline.size;
    if (globalCount === 0) return [];
    // Full automaton rebuilds are O(S); a delta scan plus a geometrically growing rebuild threshold keep
    // registration amortized O(S) (B-1). Scanning only the delta is additionally bounded by its own cost:
    // a drained vault plus one big leaf used to cost O(delta * L) (4 MB leaf, 16k pending values: ~1.8 s,
    // R2-CORE-02), so a rebuild wins as soon as it is the cheaper of the two.
    if (this._ac === null || this._delta.length >= Math.max(64, this._acValues >> 2)
      || this._evictedPending >= Math.max(64, this.byValue.size >> 2)
      || this._delta.length * text.length > this._acChars * REBUILD_COST_RATIO) {
      const values = [];
      let chars = 0;
      for (const value of this.byValue.keys()) if (!this._inline.has(value)) { values.push(value); chars += value.length; }
      this._ac = buildAutomaton(values);
      this._acValues = values.length;
      this._acChars = chars;
      this._delta.length = 0;
      this._evictedPending = 0;
    }
    const root = this._ac;
    const spans = [];
    const lastEnd = new Map(); // per value: keep leftmost non-overlapping occurrences, as indexOf did
    const emit = (start, value) => {
      // evicted values can still sit in the automaton until the next lazy rebuild: skip, never match
      const ph = this.byValue.get(value);
      if (ph === undefined) return;
      const type = this.byPlaceholder.get(ph).type;
      spans.push({ start, end: start + value.length, type, value });
      if (spans.length > maxSpans) throw new SpanLimitError('vault scan');
    };
    let node = root;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      let next = node.next.get(ch);
      while (next === undefined && node !== root) { node = node.fail; next = node.next.get(ch); }
      node = next ?? root;
      for (const value of node.out) {
        const start = i + 1 - value.length;
        const prev = lastEnd.get(value);
        if (prev !== undefined && start < prev) continue;
        lastEnd.set(value, start + value.length);
        emit(start, value);
      }
    }
    for (const value of this._delta) {
      let i = text.indexOf(value);
      while (i !== -1) {
        const prev = lastEnd.get(value);
        if (prev === undefined || i >= prev) {
          lastEnd.set(value, i + value.length);
          emit(i, value);
        }
        i = text.indexOf(value, i + value.length);
      }
    }
    return spans;
  }
  loadSecretFiles(paths) {
    let n = 0;
    for (const p of paths) {
      let raw;
      try { raw = readFileSync(p, 'utf8'); } catch (e) { this.loadWarnings.push({ file: p, reason: e.message }); continue; }
      let skippedShort = 0, skippedComment = 0, skippedLong = 0;
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#') || t.startsWith('[')) continue;
        const eq = t.indexOf('=');
        let value = eq > 0 ? t.slice(eq + 1).trim() : t;
        const quoted = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));
        if (!quoted && /\s+#/.test(value)) {
          value = value.split(/\s+#/, 1)[0].trim();
          skippedComment++;
        }
        // Strip only a matching pair: an unpaired quote is part of the value, and dropping it
        // silently truncated secrets (R2-CORE-13).
        if (quoted) value = value.slice(1, -1);
        if (value.length < MIN_SECRET_FILE_LEN) { skippedShort++; continue; }
        if (value.length > MAX_VAULT_VALUE_LEN) { skippedLong++; continue; }
        if (this.byValue.has(value)) continue;
        this.register(value, 'SECRET');
        n++;
      }
      // Counts only, never values: previously a short or comment-suffixed line was dropped without any signal (B-2).
      if (skippedShort || skippedComment || skippedLong) this.loadWarnings.push({ file: p, skippedShort, skippedComment, skippedLong });
    }
    return n;
  }
}