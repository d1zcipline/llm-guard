// Metadata-only summary of the audit JSONL: no values, placeholder ids or auth data ever enter this module.
import fs from 'node:fs';

const EMPTY = () => ({ requests: 0, detections: 0, blocked: 0, rejected: 0, streams: 0, aborted: 0, types: {}, markers: {}, abortReasons: {}, byMode: {}, byRoute: {} });

export function summarizeAudit(file, { maxBytes = 1024 * 1024 } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch (e) {
    return { available: false, file, error: e?.code ?? 'read-error', ...EMPTY() };
  }
  let fd;
  let buf;
  try {
    fd = fs.openSync(file, 'r');
    const size = stat.size;
    const length = Math.min(size, maxBytes);
    buf = Buffer.alloc(length);
    if (length) fs.readSync(fd, buf, 0, length, size - length);
  } catch (e) {
    return { available: false, file, error: e?.code ?? 'read-error', ...EMPTY() };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  let text = buf.toString('utf8');
  if (stat.size > maxBytes) {
    const nl = text.indexOf('\n');
    if (nl !== -1) text = text.slice(nl + 1);
  }
  const out = { available: true, file, fileBytes: stat.size, windowBytes: Math.min(stat.size, maxBytes), truncated: stat.size > maxBytes, parsedLines: 0, ...EMPTY() };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    out.parsedLines++;
    if (e.dir === 'req') {
      if (e.rejected !== undefined) out.rejected++;
      if (e.blocked) out.blocked++;
      if (typeof e.detections === 'number' && !e.rejected) {
        if (!e.blocked) out.requests++;
        out.detections += e.detections;
        if (e.mode) out.byMode[e.mode] = (out.byMode[e.mode] ?? 0) + 1;
        if (e.route) out.byRoute[e.route] = (out.byRoute[e.route] ?? 0) + 1;
        for (const t of Array.isArray(e.types) ? e.types : []) if (typeof t === 'string') out.types[t] = (out.types[t] ?? 0) + 1;
      }
      for (const m of Array.isArray(e.markers) ? e.markers : []) if (m && typeof m.type === 'string') out.markers[m.type] = (out.markers[m.type] ?? 0) + 1;
    } else if (e.dir === 'egress') {
      if (e.streamed) out.streams++;
      if (e.aborted) { out.aborted++; const reason = typeof e.reason === 'string' ? e.reason : 'unknown'; out.abortReasons[reason] = (out.abortReasons[reason] ?? 0) + 1; }
    }
  }
  return out;
}
