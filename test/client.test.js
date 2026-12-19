import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = fs.readFileSync(path.join(root, 'client.js'), 'utf8');

function loadClient(clipboard = []) {
  let definition;
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def; } } },
    navigator: { clipboard: { writeText: async text => { clipboard.push(text); } } },
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  assert.equal(definition.id, 'llm-guard');
  const state = { harness: null };
  const fakeReact = {
    createElement(type, props, ...children) {
      const next = { ...(props ?? {}) };
      if (children.length === 1) next.children = children[0];
      else if (children.length) next.children = children;
      return { type, props: next };
    },
    Fragment: Symbol('Fragment'),
    useState(initial) { return state.harness.useState(initial); },
    useEffect(fn, deps) { return state.harness.useEffect(fn, deps); },
    useSyncExternalStore(subscribe, getSnapshot) { return state.harness.useSyncExternalStore(subscribe, getSnapshot); },
  };
  const client = definition.factory(name => { assert.equal(name, 'react'); return fakeReact; });
  return { client, state };
}

function createHarness(Component, initialProps, state) {
  const hooks = [];
  let hookIndex = 0;
  let pendingEffects = [];
  let dirty = false;
  let props = initialProps;
  const harness = {
    useState(initial) {
      const i = hookIndex++;
      if (!hooks[i]) hooks[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [hooks[i].value, value => { hooks[i].value = typeof value === 'function' ? value(hooks[i].value) : value; dirty = true; }];
    },
    useEffect(fn, deps) {
      const i = hookIndex++;
      const slot = hooks[i] ??= {};
      const changed = !('deps' in slot) || !deps || !slot.deps || deps.length !== slot.deps.length || deps.some((d, j) => !Object.is(d, slot.deps[j]));
      if (changed) { slot.deps = deps; pendingEffects.push(fn); }
    },
    useSyncExternalStore(subscribe, getSnapshot) { hookIndex++; return getSnapshot(); },
  };
  function resolve(node) {
    if (Array.isArray(node)) return node.map(resolve);
    if (!node || typeof node !== 'object') return node;
    if (typeof node.type === 'function') return resolve(node.type(node.props));
    const next = { ...node, props: { ...node.props } };
    if (next.props.children !== undefined) next.props.children = resolve(next.props.children);
    return next;
  }
  function render() {
    let guard = 0;
    do {
      hookIndex = 0; dirty = false; pendingEffects = []; state.harness = harness;
      resolve({ type: Component, props });
      for (const fn of pendingEffects) fn();
      if (++guard > 20) throw new Error('too many rerenders');
    } while (dirty);
    return resolve({ type: Component, props });
  }
  return { render, setProps(next) { props = next; } };
}

function collect(node, out = []) {
  if (Array.isArray(node)) { for (const n of node) collect(n, out); return out; }
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (node.props?.children !== undefined) collect(node.props.children, out);
  return out;
}

test('client.js loads and degrades to a no-op without UI host services', () => {
  const { client } = loadClient();
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale', 'configForms']);
  assert.doesNotThrow(() => client.apply({}));
  assert.doesNotThrow(() => client.apply({ slots: {} }));
});

test('client.js registers settings and plugin row slots when host services exist', () => {
  const { client } = loadClient();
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

test('client.js page saves configPath and copies URLs with the entered port', async () => {
  const clipboard = [];
  const { client, state } = loadClient(clipboard);
  const calls = [];
  const form = {
    subscribe() { return () => {}; },
    getSnapshot() { return { status: 'ready', value: { configPath: '/tmp/old.json' } }; },
    async set(key, value) { calls.push(['set', key, value]); return true; },
    async unset() { calls.push(['unset']); return true; },
    writable: true,
  };
  const registrations = [];
  const ctx = {
    locale: { register() {}, bind() { return key => key; } },
    configForms: { get() { return form; } },
    slots: { inject(name, body) { return body(); }, register(definition, component) { registrations.push({ definition, component }); return () => {}; } },
    effect(body) { return body(); },
  };
  client.apply(ctx);
  const harness = createHarness(registrations[0].component, { view: 'full' }, state);
  let tree = harness.render();
  let nodes = collect(tree);
  const cfgInput = nodes.find(n => n.props?.['aria-label'] === 'cfgLabel');
  assert.equal(cfgInput?.props.value, '/tmp/old.json');
  cfgInput.props.onChange({ target: { value: '/tmp/new.json' } });
  harness.render();
  nodes = collect(harness.render());
  const save = nodes.find(n => n.type === 'button' && n.props?.children === 'save');
  await save.props.onClick();
  harness.render();
  assert.deepEqual(calls, [['set', 'configPath', '/tmp/new.json']]);
  nodes = collect(harness.render());
  const copyAnthropic = nodes.find(n => n.type === 'button' && n.props?.children === 'copyAnthropic');
  await copyAnthropic.props.onClick();
  assert.equal(clipboard.at(-1), 'http://127.0.0.1:8787');
  const portInput = nodes.find(n => n.props?.['aria-label'] === 'portLabel');
  portInput.props.onChange({ target: { value: '9000' } });
  harness.render();
  nodes = collect(harness.render());
  const copyOpenai = nodes.find(n => n.type === 'button' && n.props?.children === 'copyOpenai');
  await copyOpenai.props.onClick();
  assert.equal(clipboard.at(-1), 'http://127.0.0.1:9000/v1');
});
