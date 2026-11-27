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
// The hot vault (global matcher + AC index) is process-global and used to grow without bound: a single
// request can inflate it with thousands of common substrings, and every inflation makes later automaton
// rebuilds cheaper to trigger for an attacker (LIVE-1, R2-CORE-02). Over the cap a value is demoted to
// the cold store instead of being dropped: it stops matching (no global pollution) but its placeholder
// still restores, so one huge request no longer loses restore for earlier values (R3-REV-09).
export const MAX_VAULT_ENTRIES = 10000;
export const MAX_VAULT_CHARS = 8 * 1024 * 1024;
// Cold restore-only store: bounded so a session cannot grow it forever. 200k entries cover the
// worst single-body case review measured (120k unique secrets in one request) with headroom;
// 64 MiB caps the cold value bytes independently (values can be up to 512 KiB each).
export const MAX_COLD_ENTRIES = 200000;
export const MAX_COLD_CHARS = 64 * 1024 * 1024;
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
  // Cold caps are overridable in tests only: production always uses the exported constants.
  constructor({ maxColdEntries = MAX_COLD_ENTRIES, maxColdChars = MAX_COLD_CHARS } = {}) {
    this._maxColdEntries = maxColdEntries;
    this._maxColdChars = maxColdChars;
    this.byPlaceholder = new Map();
    this.byValue = new Map();
    this.loadWarnings = [];
    this.runtimeWarnings = [];
    this.evictions = 0;
    this.coldEvictions = 0;
    this._ac = null;
    this._acValues = 0;
    this._acChars = 0;
    this._delta = [];
    this._inline = new Set();
    this._evictedPending = 0;
    // Pinned values (explicit secretFiles) are never demoted: an operator-declared secret must keep
    // matching, otherwise a traffic flood could silently stop masking it upstream (R4-REV-01).
    this._pinned = new Set();
    this._unpinned = new Map(); // value -> ph, LRU order of demotable hot values
    this._unpinnedChars = 0;
    this._pinnedChars = 0;
    this._cold = new Map(); // ph -> value length; insertion order is the cold LRU order
    this._coldByValue = new Map(); // value -> ph, so a re-detected value is promoted instead of duplicated
    this._coldChars = 0;
  }
  get size() { return this.byValue.size; }
  get coldSize() { return this._cold.size; }
  get coldChars() { return this._coldChars; }
  get pinnedSize() { return this._pinned.size; }
  // Random ids leave no value fingerprint across restarts; stability within one vault comes
  // from byValue dedup. Overridable seam so tests can force the collision ladder deterministically.
  _newId(len) { return randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len); }
  // Map insertion order is the LRU order: re-inserting a used value moves it to the young end.
  _touch(value) {
    const ph = this.byValue.get(value);
    if (ph === undefined) return;
    this.byValue.delete(value);
    this.byValue.set(value, ph);
    if (this._unpinned.has(value)) {
      this._unpinned.delete(value);
      this._unpinned.set(value, ph);
    }
  }
  _pin(value, type) {
    // A later explicit registration (secretFiles seam) pins a value that was sniffed before.
    const ph = this.byValue.get(value);
    if (ph === undefined || this._pinned.has(value)) return;
    this._unpinned.delete(value);
    this._unpinnedChars -= value.length;
    this._inline.delete(value);
    this._pinned.add(value);
    this._pinnedChars += value.length;
    this._delta.push(value);
    this._evictedPending += 1;
  }
  // Demotion keeps the placeholder (restore/known-placeholder clip/id collisions still work) while
  // dropping the value from the matcher: byValue, the delta scan and the AC index only ever see hot
  // values, so a demoted value cannot poison unrelated text (LIVE-1).
  _demote(value, ph) {
    this.byValue.delete(value);
    this._inline.delete(value);
    this._unpinned.delete(value);
    this._unpinnedChars -= value.length;
    const entry = this.byPlaceholder.get(ph);
    if (entry) entry.cold = true;
    this._coldByValue.set(value, ph);
    this._cold.set(ph, value.length);
    this._coldChars += value.length;
    this.evictions++;
  }
  _touchCold(ph) {
    const len = this._cold.get(ph);
    if (len === undefined) return;
    this._cold.delete(ph);
    this._cold.set(ph, len);
  }
  _evict() {
    let evicted = 0;
    // Pinned values are exempt from demotion: the cap applies to the demotable (sniffed) part, so
    // operator-declared secrets keep masking no matter how much unique traffic passes through.
    // Pinned size is bounded by the operator's secretFiles config, not by traffic.
    while (this._unpinned.size > MAX_VAULT_ENTRIES || this._unpinnedChars > MAX_VAULT_CHARS) {
      const first = this._unpinned.keys().next();
      if (first.done) break;
      const value = first.value;
      this._demote(value, this._unpinned.get(value));
      evicted++;
    }
    if (evicted) {
      // Rebuilding the automaton right here would let every registration past the cap pay a rebuild
      // (and a request could pay thousands of them); stale entries are skipped by exactSpans instead,
      // and the rebuild happens lazily once enough values went away.
      this._evictedPending += evicted;
      if (this.runtimeWarnings.length < 100) this.runtimeWarnings.push({ reason: 'vault-capacity', evicted, size: this.byValue.size, cold: this._cold.size });
    }
    // The cold store is bounded too: past its cap the oldest placeholder really is lost, which the
    // audit sees as VAULT_COLD_DROP (only counts are ever recorded).
    let dropped = 0;
    while (this._cold.size > this._maxColdEntries || this._coldChars > this._maxColdChars) {
      const first = this._cold.keys().next();
      if (first.done) break;
      const ph = first.value;
      const len = this._cold.get(ph);
      const entry = this.byPlaceholder.get(ph);
      this._cold.delete(ph);
      if (entry) { this.byPlaceholder.delete(ph); this._coldByValue.delete(entry.value); }
      this._coldChars -= len;
      this.coldEvictions++;
      dropped++;
    }
    if (dropped && this.runtimeWarnings.length < 100) this.runtimeWarnings.push({ reason: 'vault-cold-capacity', dropped, cold: this._cold.size });
  }
  register(value, type, inline = false, pinned = false) {
    if (typeof value !== 'string' || value.length < 1) return null;
    if (value.length > MAX_VAULT_VALUE_LEN) return null;
    // Explicit secretFiles entries arrive as SECRET and stay pinned; everything sniffed from traffic
    // is demotable (restore survives, global matching does not).
    const pin = pinned || type === 'SECRET';
    const existing = this.byValue.get(value);
    if (existing) {
      this._touch(value);
      if (pin) this._pin(value, type);
      // promotion from inline to global: the value was sniffed in-context before, so add it to the delta scan.
      if (!inline && this._inline.delete(value)) this._delta.push(value);
      return existing;
    }
    // A demoted value re-detected in traffic goes back to hot under its old placeholder instead of
    // stacking a duplicate id and an extra cold record.
    const coldPh = this._coldByValue.get(value);
    if (coldPh !== undefined) {
      const len = this._cold.get(coldPh) ?? value.length;
      this._cold.delete(coldPh);
      this._coldChars -= len;
      this._coldByValue.delete(value);
      const entry = this.byPlaceholder.get(coldPh);
      if (entry) entry.cold = false;
      this.byValue.set(value, coldPh);
      if (pin) { this._pinned.add(value); this._pinnedChars += value.length; }
      else { this._unpinned.set(value, coldPh); this._unpinnedChars += value.length; }
      if (inline) this._inline.add(value);
      else this._delta.push(value);
      if (this._unpinned.size > MAX_VAULT_ENTRIES || this._unpinnedChars > MAX_VAULT_CHARS) this._evict();
      return coldPh;
    }
    for (const len of ID_LENGTHS) {
      const ph = `[[GUARD_${type}_${this._newId(len)}]]`;
      if (this.byPlaceholder.has(ph)) continue; // occupied by another value: longer id, fresh randomness
      this.byValue.set(value, ph);
      this.byPlaceholder.set(ph, { value, type });
      if (pin) { this._pinned.add(value); this._pinnedChars += value.length; }
      else { this._unpinned.set(value, ph); this._unpinnedChars += value.length; }
      // Short sniffed secrets stay out of the global matcher: masking every occurrence of one character would poison unrelated text (A-1).
      if (inline) this._inline.add(value);
      else this._delta.push(value);
      if (this._unpinned.size > MAX_VAULT_ENTRIES || this._unpinnedChars > MAX_VAULT_CHARS) this._evict();
      return ph;
    }
    return null; // every id length collides with another value: skip rather than overwrite
  }
  restore(ph) {
    const entry = this.byPlaceholder.get(ph);
    if (entry === undefined) return undefined;
    if (entry.cold) this._touchCold(ph);
    else this._touch(entry.value);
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
        this.register(value, 'SECRET', false, true);
        n++;
      }
      // Counts only, never values: previously a short or comment-suffixed line was dropped without any signal (B-2).
      if (skippedShort || skippedComment || skippedLong) this.loadWarnings.push({ file: p, skippedShort, skippedComment, skippedLong });
    }
    return n;
  }
}