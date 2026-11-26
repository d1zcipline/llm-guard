import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const PLACEHOLDER_RE = /\[\[GUARD_[A-Z_]+_[0-9a-f]{8,16}\]\]/g;
export const MAX_PLACEHOLDER_LEN = 64;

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
    this._acDirty = false;
  }
  get size() { return this.byValue.size; }
  // Random ids leave no value fingerprint across restarts; stability within one vault comes
  // from byValue dedup. Overridable seam so tests can force the collision ladder deterministically.
  _newId(len) { return randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len); }
  register(value, type) {
    if (typeof value !== 'string' || value.length < 1) return null;
    const existing = this.byValue.get(value);
    if (existing) return existing;
    for (const len of ID_LENGTHS) {
      const ph = `[[GUARD_${type}_${this._newId(len)}]]`;
      if (this.byPlaceholder.has(ph)) continue; // occupied by another value: longer id, fresh randomness
      this.byValue.set(value, ph);
      this.byPlaceholder.set(ph, { value, type });
      this._acDirty = true;
      return ph;
    }
    return null; // every id length collides with another value: skip rather than overwrite
  }
  restore(ph) { return this.byPlaceholder.get(ph)?.value; }
  exactSpans(text) {
    if (this.byValue.size === 0) return [];
    if (this._acDirty) { this._ac = buildAutomaton(this.byValue.keys()); this._acDirty = false; }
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
    return spans;
  }
  loadSecretFiles(paths) {
    let n = 0;
    for (const p of paths) {
      let raw;
      try { raw = readFileSync(p, 'utf8'); } catch (e) { this.loadWarnings.push({ file: p, reason: e.message }); continue; }
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#') || t.startsWith('[')) continue;
        const eq = t.indexOf('=');
        let value = eq > 0 ? t.slice(eq + 1).trim() : t;
        value = value.replace(/^["']|["']$/g, '');
        if (value.length >= 6 && !this.byValue.has(value)) { this.register(value, 'SECRET'); n++; }
      }
    }
    return n;
  }
}