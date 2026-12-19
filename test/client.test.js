import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8');

function loadClient() {
  let definition;
  const sandbox = { window: { __ModuleLoader__: { load(def) { definition = def; } } } };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  assert.equal(definition.id, 'llm-guard');
  const fakeReact = { createElement: () => null, useState: () => [], useEffect: () => {}, useSyncExternalStore: () => null, Fragment: () => null };
  return definition.factory(name => { assert.equal(name, 'react'); return fakeReact; });
}

test('client.js loads and degrades to a no-op without UI host services', () => {
  const client = loadClient();
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale', 'configForms']);
  assert.doesNotThrow(() => client.apply({}));
  assert.doesNotThrow(() => client.apply({ slots: {} }));
});

test('client.js registers settings and plugin row slots when host services exist', () => {
  const client = loadClient();
  const registrations = [];
  const ctx = {
    locale: { register() {}, bind() { return key => key; } },
    configForms: { get() { return { subscribe() {}, getSnapshot() { return { status: 'ready', value: {} }; }, set() {}, unset() {}, writable: true }; } },
    slots: {
      inject(name, body) { return body(); },
      register(definition, component) { registrations.push({ definition, component }); return () => {}; },
    },
    effect(body) { return body(); },
  };
  assert.doesNotThrow(() => client.apply(ctx));
  assert.deepEqual(registrations.map(r => r.definition.name), ['settings.section', 'plugins.row.config']);
  assert.equal(typeof registrations[0].component, 'function');
  assert.equal(typeof registrations[1].component, 'function');
});
