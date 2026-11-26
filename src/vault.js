import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const PLACEHOLDER_RE = /\[\[GUARD_[A-Z_]+_[0-9a-f]{8,16}\]\]/g;
export const MAX_PLACEHOLDER_LEN = 64;
export const MIN_GLOBAL_SECRET_LEN = 6;

// Id length grows on placeholder collision with a different value (M-13).
const ID_LENGTHS = [8, 10, 12, 16];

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
    this._ac = null;
    this._acValues = 0;
    this._delta = [];
    this._inline = new Set();
  }
  get size() { return this.byValue.size; }
  // Random ids leave no value fingerprint across restarts; stability within one vault comes
  // from byValue dedup. Overridable seam so tests can force the collision ladder deterministically.
  _newId(len) { return randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len); }
  register(value, type, inline = false) {
    if (typeof value !== 'string' || value.length < 1) return null;
    const existing = this.byValue.get(value);
    if (existing) {
      // promotion from inline to global: the value was sniffed in-context before, so add it to the delta scan.
      if (!inline && this._inline.delete(value)) this._delta.push(value);
      return existing;
    }
    for (const len of ID_LENGTHS) {
      const ph = `[[GUARD_${type}_${this._newId(len)}]]`;
      if (this.byPlaceholder.has(ph)) continue; // occupied by another value: longer id, fresh randomness
      this.byValue.set(value, ph);
      this.byPlaceholder.set(ph, { value, type });
      // Short sniffed secrets stay out of the global matcher: masking every occurrence of one character would poison unrelated text (A-1).
      if (inline) this._inline.add(value);
      else this._delta.push(value);
      return ph;
    }
    return null; // every id length collides with another value: skip rather than overwrite
  }
  restore(ph) { return this.byPlaceholder.get(ph)?.value; }
  exactSpans(text) {
    const globalCount = this.byValue.size - this._inline.size;
    if (globalCount === 0) return [];
    // Full automaton rebuilds are O(S); a delta scan and geometrically growing rebuild threshold keep registration amortized O(S) instead of O(S) on every scan (B-1).
    if (this._ac === null || this._delta.length >= Math.max(64, this._acValues >> 2)) {
      const values = [];
      for (const value of this.byValue.keys()) if (!this._inline.has(value)) values.push(value);
      this._ac = buildAutomaton(values);
      this._acValues = values.length;
      this._delta.length = 0;
    }
    const root = this._ac;
    const spans = [];
    const lastEnd = new Map(); // per value: keep leftmost non-overlapping occurrences, as indexOf did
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
        const type = this.byPlaceholder.get(this.byValue.get(value)).type;
        spans.push({ start, end: start + value.length, type, value });
      }
    }
    for (const value of this._delta) {
      const type = this.byPlaceholder.get(this.byValue.get(value)).type;
      let i = text.indexOf(value);
      while (i !== -1) {
        const prev = lastEnd.get(value);
        if (prev === undefined || i >= prev) {
          lastEnd.set(value, i + value.length);
          spans.push({ start: i, end: i + value.length, type, value });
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
      let skippedShort = 0, skippedComment = 0;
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
        value = value.replace(/^["']|["']$/g, '');
        if (value.length < MIN_GLOBAL_SECRET_LEN) { skippedShort++; continue; }
        if (this.byValue.has(value)) continue;
        this.register(value, 'SECRET');
        n++;
      }
      // Counts only, never values: previously a short or comment-suffixed line was dropped without any signal (B-2).
      if (skippedShort || skippedComment) this.loadWarnings.push({ file: p, skippedShort, skippedComment });
    }
    return n;
  }
}