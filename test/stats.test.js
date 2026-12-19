import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeAudit } from '../src/stats.js';
import { guardToolDefinition } from '../index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = path.join(here, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const id = `${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
const file = path.join(tmp, `${id}-stats.jsonl`);
const lines = [
  { dir: 'req', route: 'anthropic', mode: 'mask', detections: 2, types: ['AWS', 'EMAIL'], markers: [{ type: 'VAULT_EVICT', count: 3 }] },
  { dir: 'req', route: 'openai', mode: 'mask', detections: 0, types: [] },
  { dir: 'req', route: 'anthropic', mode: 'mask', rejected: 400 },
  { dir: 'req', route: 'anthropic', mode: 'mask', detections: 1, types: ['GITHUB'], blocked: true },
  { dir: 'egress', route: 'anthropic', streamed: true, aborted: true, reason: 'client_stalled' },
  { dir: 'egress', route: 'openai', streamed: true },
];
fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

test('summarizeAudit counts metadata without exposing values', () => {
  const s = summarizeAudit(file);
  assert.equal(s.available, true);
  assert.equal(s.parsedLines, 6);
  assert.equal(s.requests, 2);
  assert.equal(s.detections, 3);
  assert.equal(s.rejected, 1);
  assert.equal(s.blocked, 1);
  assert.equal(s.types.AWS, 1);
  assert.equal(s.types.EMAIL, 1);
  assert.equal(s.markers.VAULT_EVICT, 1);
  assert.equal(s.streams, 2);
  assert.equal(s.aborted, 1);
  assert.equal(s.abortReasons.client_stalled, 1);
  assert.equal('secret' in s, false);
});

test('summarizeAudit reports a missing file without throwing', () => {
  const s = summarizeAudit(path.join(tmp, `${id}-missing.jsonl`));
  assert.equal(s.available, false);
  assert.equal(s.requests, 0);
});

test('llm_guard action=stats returns the audit summary', async () => {
  const cfg = path.join(tmp, `${id}-stats-config.json`);
  fs.writeFileSync(cfg, JSON.stringify({
    port: 65530, mode: 'mask',
    upstreams: { openai: { baseURL: 'http://127.0.0.1:1' }, anthropic: { baseURL: 'http://127.0.0.1:1' } },
    auditFile: file,
  }));
  const tool = guardToolDefinition({ configPath: cfg, readConfigs: () => null, tokenFile: path.join(tmp, `${id}-token`) });
  const res = await tool.execute({ action: 'stats' });
  assert.equal(res.available, true);
  assert.equal(res.requests, 2);
  assert.equal(res.detections, 3);
});
