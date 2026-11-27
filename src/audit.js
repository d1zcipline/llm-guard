import { appendFileSync, chmodSync, mkdirSync, statSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX_ByTES = 10 * 1024 * 1024;

export class Audit {
  constructor(file, { maxByBytes = DEFAULT_MAX_ByTES } = {}) {
    this.file = file;
    this.maxByBytes = maxByBytes;
    mkdirSync(path.dirname(file), { recursive: true });
    // mode: 0o600 only applies when appendFileSync creates the file; a pre-existing 0644 audit stays world-readable without this.
    try { chmodSync(file, 0o600); } catch { /* first write creates it with mode 0600 */ }
  }
  log(entry) {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
    try {
      let size = 0;
      try { size = statSync(this.file).size; } catch { /* first write */ }
      if (size + Buffer.byteLength(line) > this.maxByBytes) {
        try { rmSync(this.file + '.1', { force: true }); renameSync(this.file, this.file + '.1'); } catch { /* rotation is best-effort */ }
        // renameSync keeps the old mode: a pre-fix 0644 file would otherwise stay readable in the rotated copy.
        try { chmodSync(this.file + '.1', 0o600); } catch { /* best-effort */ }
      }
      appendFileSync(this.file, line, { mode: 0o600 });
    } catch (e) {
      // audit is diagnostic: a full disk or revoked permission must not take down the proxy
      try { process.stderr.write('audit: write failed: ' + (e && e.message ? e.message : String(e)) + '\n'); } catch { /* stderr closed */ }
    }
  }
}
