// DSH API compatibility: the plugin bundle must keep loading when host registries/editor are absent or change shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  safeGet, registerTool, registerSkill, readRowConfigs, editorEntries, editorEdit, integrationNote,
} from '../src/dsh-compat.js';

function fakeLogger() {
  const logs = [];
  const record = level => (...args) => logs.push({ level, args });
  return { logs, info: record('info'), warn: record('warn'), error: record('error') };
}

function ctxWith(services = {}) {
  return { get: name => services[name] };
}

const tool = () => ({ name: 'llm_guard', parameters: { type: 'object' }, execute() {} });

test('safeGet returns null when ctx.get throws', () => {
  const ctx = { get() { throw new Error('unknown service'); } };
  assert.equal(safeGet(ctx, 'tools'), null);
});

test('registerTool does not throw when tools.register throws', () => {
  const logger = fakeLogger();
  const ctx = ctxWith({ tools: { register() { throw new Error('registry boom'); } } });
  let dispose;
  assert.doesNotThrow(() => { dispose = registerTool(ctx, tool(), logger); });
  assert.equal(typeof dispose, 'function');
  assert.doesNotThrow(() => dispose());
  assert.ok(logger.logs.some(l => l.level === 'warn' && String(l.args[0]).includes('tools.register failed')));
});

test('registerTool and registerSkill tolerate absent services', () => {
  const logger = fakeLogger();
  const ctx = ctxWith();
  assert.equal(typeof registerTool(ctx, tool(), logger), 'function');
  assert.equal(typeof registerSkill(ctx, { name: 'llm-guard-setup' }, logger), 'function');
  assert.equal(logger.logs.filter(l => l.level === 'warn').length, 2);
});

test('invalid definitions are a warned no-op', () => {
  const logger = fakeLogger();
  let calls = 0;
  const ctx = ctxWith({ tools: { register() { calls += 1; } }, skills: { register() { calls += 1; } } });
  const badTools = [undefined, {}, { name: 1, parameters: {}, execute() {} }, { name: 'x', parameters: null, execute() {} }, { name: 'x', parameters: {}, execute: 1 }];
  for (const definition of badTools) assert.equal(typeof registerTool(ctx, definition, logger), 'function');
  assert.equal(typeof registerSkill(ctx, { name: '' }, logger), 'function');
  assert.equal(typeof registerSkill(ctx, null, logger), 'function');
  assert.equal(calls, 0);
  assert.ok(logger.logs.filter(l => l.level === 'warn').length >= badTools.length + 2);
});

test('readRowConfigs maps configuration() rows', () => {
  const editor = {
    configuration: () => [
      { entry: { options: { id: 'llm-deepseek', name: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:8787' } } }, override: { baseURL: 'http://127.0.0.1:8787' } },
    ],
  };
  assert.deepEqual(readRowConfigs(ctxWith({ configEditor: editor })), [
    { id: 'llm-deepseek', name: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:8787' }, override: { baseURL: 'http://127.0.0.1:8787' } },
  ]);
});

test('readRowConfigs maps entries() rows when configuration() is absent', () => {
  const editor = {
    entries: () => [{ options: { id: 'llm-pi-ai:demo', name: 'llm-pi-ai', config: { baseURL: 'http://127.0.0.1:8787/v1' } } }],
  };
  assert.deepEqual(readRowConfigs(ctxWith({ configEditor: editor })), [
    { id: 'llm-pi-ai:demo', name: 'llm-pi-ai', config: { baseURL: 'http://127.0.0.1:8787/v1' }, override: { baseURL: 'http://127.0.0.1:8787/v1' } },
  ]);
});

test('readRowConfigs carries the plugin name of a pi-ai provider row', () => {
  const editor = {
    configuration: () => [{
      entry: { options: { id: 'llm-pi-ai-team-gateway', name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: { provider: 'team-gateway', api: 'openai-completions', baseURL: 'https://gateway.team.example/v1' } } },
      override: { provider: 'team-gateway', api: 'openai-completions', baseURL: 'https://gateway.team.example/v1' },
    }],
  };
  assert.deepEqual(readRowConfigs(ctxWith({ configEditor: editor })), [{
    id: 'llm-pi-ai-team-gateway',
    name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { provider: 'team-gateway', api: 'openai-completions', baseURL: 'https://gateway.team.example/v1' },
    override: { provider: 'team-gateway', api: 'openai-completions', baseURL: 'https://gateway.team.example/v1' },
  }]);
});

test('readRowConfigs returns null when ctx.get throws or the editor is absent', () => {
  assert.equal(readRowConfigs({ get() { throw new Error('no service'); } }), null);
  assert.equal(readRowConfigs(ctxWith()), null);
});

test('editorEntries prefers entries(), falls back to configuration(), then []', () => {
  const a = { options: { id: 'a' } };
  const b = { entry: { options: { id: 'b' } } };
  assert.deepEqual(editorEntries({ entries: () => [a], configuration: () => [b] }), [a]);
  assert.deepEqual(editorEntries({ configuration: () => [b] }), [b.entry]);
  assert.deepEqual(editorEntries({}), []);
  assert.deepEqual(editorEntries(null), []);
});

test('editorEdit throws when the editor has no edit()', () => {
  assert.throws(() => editorEdit({}, { id: 'x' }, () => {}), /config editor does not support edit\(\)/);
  let called = null;
  const editor = { edit(entry, fn) { called = { entry, fn }; return 'ok'; } };
  const fn = () => {};
  assert.equal(editorEdit(editor, { id: 'x' }, fn), 'ok');
  assert.deepEqual(called, { entry: { id: 'x' }, fn });
});

test('integrationNote logs full vs degraded integration', () => {
  const full = fakeLogger();
  integrationNote(full, []);
  assert.deepEqual(full.logs, [{ level: 'info', args: ['llm-guard: dsh integration=full'] }]);
  const degraded = fakeLogger();
  integrationNote(degraded, ['tools service missing', 'skills.register threw']);
  assert.deepEqual(degraded.logs, [{ level: 'warn', args: ['llm-guard: dsh integration=degraded: tools service missing, skills.register threw'] }]);
});
