import { maskText, restoreText } from './detect.js';

export function mapLeaves(node, fn) {
  if (typeof node === 'string') return fn(node);
  if (Array.isArray(node)) return node.map(n => mapLeaves(n, fn));
  if (node && typeof node === 'object') {
    const o = {};
    for (const [k, v] of Object.entries(node)) o[k] = mapLeaves(v, fn);
    return o;
  }
  return node;
}

function maskArgs(raw, vault, cfg, det) {
  try { return JSON.stringify(mapLeaves(JSON.parse(raw), s => maskText(s, vault, cfg, det))); }
  catch { return maskText(raw, vault, cfg, det); }
}
function restoreArgs(raw, vault) {
  try { return JSON.stringify(mapLeaves(JSON.parse(raw), s => restoreText(s, vault))); }
  catch { return restoreText(raw, vault); }
}
const maskStr = (s, vault, cfg, det) => typeof s === 'string' ? maskText(s, vault, cfg, det) : s;
const restStr = (s, vault) => typeof s === 'string' ? restoreText(s, vault) : s;

export function maskOpenAIRequest(body, vault, cfg, det) {
  const b = structuredClone(body);
  for (const msg of b.messages || []) {
    if (typeof msg.content === 'string') msg.content = maskText(msg.content, vault, cfg, det);
    else if (Array.isArray(msg.content)) for (let i = 0; i < msg.content.length; i++) {
      const part = msg.content[i];
      if (part && typeof part === 'object' && !Array.isArray(part)) {
        if (part.type === 'text' && typeof part.text === 'string') { part.text = maskText(part.text, vault, cfg, det); continue; }
        // image_url/input_audio embed binary payloads; masking base64 corrupts them and cannot hide a secret
        if (part.type === 'image_url' || part.type === 'input_audio') continue;
      }
      msg.content[i] = mapLeaves(part, s => maskText(s, vault, cfg, det));
    }
    msg.reasoning_content = maskStr(msg.reasoning_content, vault, cfg, det);
    msg.refusal = maskStr(msg.refusal, vault, cfg, det);
    msg.name = maskStr(msg.name, vault, cfg, det);
    if (msg.function_call?.arguments) msg.function_call.arguments = maskArgs(msg.function_call.arguments, vault, cfg, det);
    if (typeof msg.function_call?.name === 'string') msg.function_call.name = maskText(msg.function_call.name, vault, cfg, det);
    for (const tc of msg.tool_calls || []) if (tc.function?.arguments) tc.function.arguments = maskArgs(tc.function.arguments, vault, cfg, det);
  }
  for (const k of ['tools', 'functions', 'metadata', 'response_format', 'tool_choice']) {
    if (b[k] !== undefined) b[k] = mapLeaves(b[k], s => maskText(s, vault, cfg, det));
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
      if (block.type === 'tool_result') return { ...block, content: maskContent(block.content) };
      if (block.type === 'tool_use' && block.input && typeof block.input === 'object') return { ...block, input: mapLeaves(block.input, s => maskText(s, vault, cfg, det)) };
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
  for (const k of ['tools', 'metadata', 'tool_choice']) {
    if (b[k] !== undefined) b[k] = mapLeaves(b[k], s => maskText(s, vault, cfg, det));
  }
  return b;
}

function restErr(b, vault) {
  if (b.error && typeof b.error.message === 'string') b.error = { ...b.error, message: restoreText(b.error.message, vault) };
  return b;
}

export function restoreOpenAIResponse(body, vault) {
  const b = structuredClone(body);
  for (const ch of b.choices || []) {
    const m = ch.message;
    if (!m) continue;
    m.content = restStr(m.content, vault);
    m.reasoning_content = restStr(m.reasoning_content, vault);
    m.refusal = restStr(m.refusal, vault);
    if (m.function_call?.arguments) m.function_call.arguments = restoreArgs(m.function_call.arguments, vault);
    for (const tc of m.tool_calls || []) if (tc.function?.arguments) tc.function.arguments = restoreArgs(tc.function.arguments, vault);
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
      if (bl.type === 'tool_use' && bl.input && typeof bl.input === 'object') return { ...bl, input: mapLeaves(bl.input, s => restoreText(s, vault)) };
      return bl;
    });
    return c;
  };
  if (b.content) b.content = rc(b.content);
  return restErr(b, vault);
}