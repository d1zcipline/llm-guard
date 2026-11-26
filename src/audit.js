import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export class Audit {
  constructor(file) {
    this.file = file;
    mkdirSync(path.dirname(file), { recursive: true });
  }
  log(entry) {
    appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  }
}