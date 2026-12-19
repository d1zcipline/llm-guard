// DSH API compatibility layer for the plugin bundle. DSH registries and the config editor are optional host
// services: a profile may lack them, and their API may change. Every helper degrades to a no-op/null instead of
// throwing, so the proxy core (server lifecycle) never depends on host features being present.

// ctx.get is the documented service accessor; a missing/renamed service throws in some DSH builds and returns
// undefined in others.
export function safeGet(ctx, name) {
  try { return ctx.get(name); } catch { return null; }
}

function noop() {}

// Degraded registrations keep their reason on the disposer so apply() can report one integration note.
function degradedDisposer(reason) {
  const dispose = () => {};
  dispose.reason = reason;
  return dispose;
}

function toolDefinitionProblem(definition) {
  if (!definition || typeof definition !== 'object') return 'definition is not an object';
  if (typeof definition.name !== 'string' || !definition.name) return 'name must be a non-empty string';
  if (!definition.parameters || typeof definition.parameters !== 'object' || Array.isArray(definition.parameters)) return 'parameters must be an object';
  if (typeof definition.execute !== 'function') return 'execute must be a function';
  return null;
}

function skillDefinitionProblem(definition) {
  if (!definition || typeof definition !== 'object') return 'definition is not an object';
  if (typeof definition.name !== 'string' || !definition.name) return 'name must be a non-empty string';
  return null;
}

export function registerTool(ctx, definition, logger) {
  const problem = toolDefinitionProblem(definition);
  if (problem) {
    logger?.warn?.('llm-guard: tool definition rejected (' + problem + '); llm_guard tool is not registered');
    return degradedDisposer('tool definition invalid: ' + problem);
  }
  const tools = safeGet(ctx, 'tools');
  if (!tools || typeof tools.register !== 'function') {
    logger?.warn?.('llm-guard: dsh tools service is unavailable; llm_guard tool is not registered');
    return degradedDisposer('tools service missing');
  }
  try {
    const dispose = tools.register(definition);
    return typeof dispose === 'function' ? dispose : noop;
  } catch (e) {
    logger?.warn?.('llm-guard: tools.register failed: ' + (e?.message ?? String(e)));
    return degradedDisposer('tools.register threw');
  }
}

export function registerSkill(ctx, definition, logger) {
  const problem = skillDefinitionProblem(definition);
  if (problem) {
    logger?.warn?.('llm-guard: skill definition rejected (' + problem + '); llm-guard-setup skill is not registered');
    return degradedDisposer('skill definition invalid: ' + problem);
  }
  const skills = safeGet(ctx, 'skills');
  if (!skills || typeof skills.register !== 'function') {
    logger?.warn?.('llm-guard: dsh skills service is unavailable; llm-guard-setup skill is not registered');
    return degradedDisposer('skills service missing');
  }
  try {
    const dispose = skills.register(definition);
    return typeof dispose === 'function' ? dispose : noop;
  } catch (e) {
    logger?.warn?.('llm-guard: skills.register failed: ' + (e?.message ?? String(e)));
    return degradedDisposer('skills.register threw');
  }
}

// Live provider-row configs for routeSummary; null when the profile has no config editor.
export function readRowConfigs(ctx) {
  try {
    const editor = ctx.get('configEditor');
    if (!editor) return null;
    // configuration() separates the profile's own override from inherited layers - overridePlan needs both.
    if (typeof editor.configuration === 'function') return editor.configuration().map(c => ({ id: c.entry.options.id, name: c.entry.options.name, config: c.entry.options.config, override: c.override }));
    return editor.entries().map(e => ({ id: e.options.id, name: e.options.name, config: e.options.config, override: e.options.config }));
  } catch { return null; }
}

// entries() is the newer editor API; configuration() keeps older DSH builds working.
export function editorEntries(editor) {
  if (!editor) return [];
  if (typeof editor.entries === 'function') return editor.entries();
  if (typeof editor.configuration === 'function') return editor.configuration().map(c => c.entry);
  return [];
}

export function editorEdit(editor, entry, fn) {
  if (!editor || typeof editor.edit !== 'function') throw new Error('config editor does not support edit()');
  return editor.edit(entry, fn);
}

// One line per activation tells the operator whether agent-facing integration is complete.
export function integrationNote(logger, degraded) {
  const reasons = (Array.isArray(degraded) ? degraded : degraded ? [degraded] : []).filter(Boolean);
  if (reasons.length) {
    logger?.warn?.('llm-guard: dsh integration=degraded: ' + reasons.join(', '));
    return;
  }
  logger?.info?.('llm-guard: dsh integration=full');
}
