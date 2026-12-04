#!/usr/bin/env node
// Proves masking end to end without API keys: a local mock upstream echoes whatever placeholder it receives, so the
// check is "the provider never saw the secret, the client got it back" on both protocols, streaming included.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { startServer } from '../src/server.js';
import { PLACEHOLDER_RE } from '../src/vault.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-guard-canary-'));
const secret = 'canary' + randomBytes(12).toString('hex');
const secretFile = path.join(tmp, 'secrets.env');
fs.writeFileSync(secretFile, 'CANARY_SECRET=' + secret + '\n', { mode: 0o600 });
const tokenFile = path.join(tmp, '.guard-token');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  process.stdout.write('  ' + (ok ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? ' — ' + detail : '') + '\n');
}
function firstPlaceholder(text) {
  PLACEHOLDER_RE.lastIndex = 0;
  return (text.match(PLACEHOLDER_RE) ?? [])[0] ?? null;
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// The mock sees exactly the bytes the provider would get, and answers with the placeholder it received — a model that
// returns the placeholder verbatim. Anything else (an unmasked secret) fails the check.
const seen = { openai: [], anthropic: [] };
const mock = http.createServer(async (req, res) => {
  const body = await readBody(req);
  let json = null;
  try { json = JSON.parse(body); } catch { /* the guard forwards valid JSON only */ }
  const protocol = req.url.startsWith('/v1/messages') ? 'anthropic' : 'openai';
  const stream = json?.stream === true;
  const placeholder = firstPlaceholder(body) ?? 'no-placeholder';
  seen[protocol].push({ body, placeholder, stream });

  if (protocol === 'openai') {
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 0, model: 'canary', choices: [{ index: 0, message: { role: 'assistant', content: placeholder }, finish_reason: 'stop' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: placeholder } }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
    return;
  }
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: 'canary', content: [{ type: 'text', text: placeholder }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', content: [], model: 'canary' } });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: placeholder } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'end_turn' } });
  event('message_stop', {});
  res.end();
});

await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
const mockBase = 'http://127.0.0.1:' + mock.address().port;
const guard = await startServer({
  port: 0,
  mode: 'mask',
  upstreams: { openai: { baseURL: mockBase + '/v1' }, anthropic: { baseURL: mockBase } },
  secretFiles: [secretFile],
  auditFile: path.join(tmp, 'audit.jsonl'),
}, { tokenFile });

const post = (route, body) => fetch('http://127.0.0.1:' + guard.port + route, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const userText = 'my canary value is ' + secret + ' ok';

try {
  // OpenAI-compatible protocol, non-streaming.
  const chat = await post('/v1/chat/completions', { model: 'canary', messages: [{ role: 'user', content: userText }] });
  const chatBody = await chat.text();
  const chatJson = JSON.parse(chatBody);
  const chatText = chatJson?.choices?.[0]?.message?.content;
  const openaiSeen = seen.openai.at(-1);
  check('openai request masked upstream', openaiSeen.placeholder !== 'no-placeholder' && !openaiSeen.body.includes(secret));
  check('openai response restored', chat.status === 200 && chatText === secret);

  // OpenAI-compatible protocol, SSE.
  const chatStream = await post('/v1/chat/completions', { model: 'canary', stream: true, messages: [{ role: 'user', content: userText }] });
  const chatSse = await chatStream.text();
  const streamSeen = seen.openai.at(-1);
  check('openai sse request masked upstream', streamSeen.placeholder !== 'no-placeholder' && !streamSeen.body.includes(secret));
  check('openai sse response restored', chatSse.includes(secret) && !chatSse.includes('GUARD_'));
  check('openai sse ends with [DONE]', /data: \[DONE\]\s*$/.test(chatSse));

  // Anthropic protocol, non-streaming.
  const message = await post('/v1/messages', { model: 'canary', max_tokens: 16, messages: [{ role: 'user', content: userText }] });
  const messageBody = await message.text();
  const messageJson = JSON.parse(messageBody);
  const messageText = messageJson?.content?.[0]?.text;
  const anthropicSeen = seen.anthropic.at(-1);
  check('anthropic request masked upstream', anthropicSeen.placeholder !== 'no-placeholder' && !anthropicSeen.body.includes(secret));
  check('anthropic response restored', message.status === 200 && messageText === secret);

  // Anthropic protocol, SSE: restoration must not break the event order.
  const messageStream = await post('/v1/messages', { model: 'canary', max_tokens: 16, stream: true, messages: [{ role: 'user', content: userText }] });
  const messageSse = await messageStream.text();
  const streamMessageSeen = seen.anthropic.at(-1);
  check('anthropic sse request masked upstream', streamMessageSeen.placeholder !== 'no-placeholder' && !streamMessageSeen.body.includes(secret));
  check('anthropic sse response restored', messageSse.includes(secret) && !messageSse.includes('GUARD_'));
  check('anthropic sse keeps message_stop last', messageSse.indexOf('content_block_stop') !== -1 && messageSse.indexOf('content_block_stop') < messageSse.indexOf('message_stop'));
} catch (error) {
  check('canary run', false, error?.message ?? String(error));
} finally {
  await guard.close();
  await new Promise(resolve => { mock.closeAllConnections?.(); mock.close(resolve); });
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
process.stdout.write('llm-guard canary: ' + (results.length - failed.length) + '/' + results.length + ' checks passed' + (failed.length ? ' — FAIL' : ' — masking verified on both protocols') + '\n');
process.exit(failed.length ? 1 : 0);
