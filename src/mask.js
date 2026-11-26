import { maskText, restoreText } from './detect.js';

export function mapLeaves(node, fn, keys = false) {
  if (typeof node === 'string') return fn(node);
  if (Array.isArray(node)) return node.map(n => mapLeaves(n, fn, keys));
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) o[keys ? fn(k) : k] = mapLeaves(v, fn, keys);
    return o;
  }
  return node;
}

// replacing string literal contents keeps numbers, key order and duplicate keys byte-identical; parse/stringify would round 19-digit ids and turn 1e400 into null
function transformJsonStrings(raw, fn) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] !== '"') { out += raw[i]; i++; continue; }
    let j = i + 1;
    while (j < raw.length && raw[j] !== '"') j += raw[j] === '\\' ? 2 : 1;
    if (j >= raw.length) { out += raw.slice(i); break; }
    const inner = raw.slice(i + 1, j);
    let value;
    try { value = JSON.parse('"' + inner + '"'); } catch { out += raw.slice(i, j + 1); i = j + 1; continue; }
    const next = fn(value);
    out += '"' + (next === value ? inner : JSON.stringify(next).slice(1, -1)) + '"';
    i = j + 1;
  }
  return out;
}
function maskArgs(raw, vault, cfg, det) {
  try { JSON.parse(raw); return transformJsonStrings(raw, s => maskText(s, vault, cfg, det)); }
  catch { return maskText(raw, vault, cfg, det); }
}
function restoreArgs(raw, vault) {
  try { JSON.parse(raw); return transformJsonStrings(raw, s => restoreText(s, vault)); }
  catch { return restoreText(raw, vault); }
}
const maskStr = (s, vault, cfg, det) => typeof s === 'string' ? maskText(s, vault, cfg, det) : s;
const restStr = (s, vault) => typeof s === 'string' ? restoreText(s, vault) : s;

export function maskOpenAIRequest(body, vault, cfg, det) {
  const b = structuredClone(body);
  for (const msg of b.messages || []) {
    if (typeof msg.content === 'string') msg.content = maskText(msg.content, vault, cfg, det);
    else if (Array.isArray(msg.content)) {
      for (let i = 0; i < msg.content.length; i++) {
        const part = msg.content[i];
        if (part && typeof part === 'object' && !Array.isArray(part)) {
          if (part.type === 'text' && typeof part.text === 'string') { part.text = maskText(part.text, vault, cfg, det); continue; }
          if (part.type === 'image_url') {
            // an https image_url can carry a token in its query; data: URLs are binary payloads that masking would corrupt
            const url = part.image_url?.url;
            if (typeof url === 'string' && !url.startsWith('data:')) part.image_url = { ...part.image_url, url: maskText(url, vault, cfg, det) };
            continue;
          }
          // input_audio data is base64 binary; masking it would corrupt the payload without hiding a secret
          if (part.type === 'input_audio') continue;
        }
        msg.content[i] = mapLeaves(part, s => maskText(s, vault, cfg, det));
      }
    } else if (msg.content && typeof msg.content === 'object') {
      msg.content = mapLeaves(msg.content, s => maskText(s, vault, cfg, det));
    }
    msg.reasoning_content = maskStr(msg.reasoning_content, vault, cfg, det);
    msg.refusal = maskStr(msg.refusal, vault, cfg, det);
    msg.name = maskStr(msg.name, vault, cfg, det);
    if (msg.function_call?.arguments) msg.function_call.arguments = maskArgs(msg.function_call.arguments, vault, cfg, det);
    if (typeof msg.function_call?.name === 'string') msg.function_call.name = maskText(msg.function_call.name, vault, cfg, det);
    for (const tc of msg.tool_calls || []) {
      if (typeof tc.id === 'string') tc.id = maskText(tc.id, vault, cfg, det);
      if (tc.function?.arguments) tc.function.arguments = maskArgs(tc.function.arguments, vault, cfg, det);
      if (typeof tc.function?.name === 'string') tc.function.name = maskText(tc.function.name, vault, cfg, det);
    }
    if (typeof msg.tool_call_id === 'string') msg.tool_call_id = maskText(msg.tool_call_id, vault, cfg, det);
  }
  for (const k of ['tools', 'functions', 'metadata', 'response_format', 'tool_choice', 'model', 'stop', 'audio', 'prediction', 'service_tier']) {
    if (b[k] !== undefined) b[k] = mapLeaves(b[k], s => maskText(s, vault, cfg, det), k === 'metadata');
  }
  if (typeof b.user === 'string') b.user = maskText(b.user, vault, cfg, det);
  return b;
}

export function maskAnthropicRequest(body, vault, cfg, det) {
  const b = structuredClone(body);
  const maskContent = c => {
    if (typeof c === 'string') return maskText(c, vault, cfg, det);
    if (Array.isArray(c)) return c.map(block => {
      if (block.type === 'text' && typeof block.text === 'string') return { ...block, text: maskText(block.text, vault, cfg, det) };
      if (block.type === 'thinking' && typeof block.thinking === 'string') return { ...block, thinking: maskText(block.thinking, vault, cfg, det) };
      if (block.type === 'tool_result') return { ...block, tool_use_id: maskStr(block.tool_use_id, vault, cfg, det), content: maskContent(block.content) };
      if (block.type === 'tool_use' && block.input && typeof block.input === 'object') return { ...block, id: maskStr(block.id, vault, cfg, det), name: maskStr(block.name, vault, cfg, det), input: mapLeaves(block.input, s => maskText(s, vault, cfg, det)) };
      if ((block.type === 'image' || block.type === 'document') && block.source && typeof block.source === 'object' && !Array.isArray(block.source)) {
        // source.data is base64 binary; masking it would corrupt the block without hiding a secret
        const { data, ...rest } = block.source;
        const out = mapLeaves({ ...block, source: rest }, s => maskText(s, vault, cfg, det));
        out.source.data = data;
        return out;
      }
      return mapLeaves(block, s => maskText(s, vault, cfg, det));
    });
    return c;
  };
  if (b.system !== undefined) b.system = maskContent(b.system);
  for (const msg of b.messages || []) msg.content = maskContent(msg.content);
  for (const k of ['tools', 'metadata', 'tool_choice', 'mcp_servers', 'output_format']) {
    if (b[k] !== undefined) b[k] = mapLeaves(b[k], s => maskText(s, vault, cfg, det), k === 'metadata');
  }
  return b;
}

function restErr(b, vault) {
  if (b.error && typeof b.error.message === 'string') b.error = { ...b.error, message: restoreText(b.error.message, vault) };
  return b;
}

export function restoreOpenAIResponse(body, vault) {
  const b = structuredClone(body);
  const restContent = c => {
    if (typeof c === 'string') return restoreText(c, vault);
    if (Array.isArray(c)) return c.map(block => {
      if (!block || typeof block !== 'object') return block;
      if (typeof block.text === 'string') return { ...block, text: restoreText(block.text, vault) };
      if (typeof block.refusal === 'string') return { ...block, refusal: restoreText(block.refusal, vault) };
      return block;
    });
    return c;
  };
  for (const ch of b.choices || []) {
    const m = ch.message;
    if (!m) continue;
    m.content = restContent(m.content);
    m.reasoning_content = restStr(m.reasoning_content, vault);
    m.refusal = restStr(m.refusal, vault);
    m.name = restStr(m.name, vault);
    if (m.function_call?.name) m.function_call.name = restoreText(m.function_call.name, vault);
    if (m.function_call?.arguments) m.function_call.arguments = restoreArgs(m.function_call.arguments, vault);
    for (const tc of m.tool_calls || []) {
      if (typeof tc.id === 'string') tc.id = restoreText(tc.id, vault);
      if (typeof tc.function?.name === 'string') tc.function.name = restoreText(tc.function.name, vault);
      if (tc.function?.arguments) tc.function.arguments = restoreArgs(tc.function.arguments, vault);
    }
  }
  return restErr(b, vault);
}

export function restoreAnthropicResponse(body, vault) {
  const b = structuredClone(body);
  const rc = c => {
    if (typeof c === 'string') return restoreText(c, vault);
    if (Array.isArray(c)) return c.map(bl => {
      if (bl.type === 'text' && typeof bl.text === 'string') return { ...bl, text: restoreText(bl.text, vault) };
      if (bl.type === 'thinking' && typeof bl.thinking === 'string') return { ...bl, thinking: restoreText(bl.thinking, vault) };
      if (bl.type === 'tool_use' && bl.input && typeof bl.input === 'object') return { ...bl, id: restStr(bl.id, vault), name: restStr(bl.name, vault), input: mapLeaves(bl.input, s => restoreText(s, vault)) };
      return bl;
    });
    return c;
  };
  if (b.content) b.content = rc(b.content);
  return restErr(b, vault);
}