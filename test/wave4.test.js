import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overridePlan, routeSummary } from '../src/overrides.js';

const ROOT = 'http://127.0.0.1:8787';
const catalog = { deepseek: 'openai', anthropic: 'anthropic', openai: 'unsupported', openrouter: 'mixed' };

test('catalog protocol resolves pi-ai routes that omit api', () => {
  const rows = [{
    id: 'llm-pi-ai',
    config: { providers: {
      deepseek: { baseURL: 'https://api.deepseek.com/v1' },
      anthropic: { baseURL: 'https://api.anthropic.com' },
      openai: { baseURL: 'https://api.openai.com/v1' },
      openrouter: { baseURL: 'https://openrouter.ai/api/v1' },
    } },
    override: {},
  }];
  const plan = overridePlan(rows, 8787, null, catalog);
  const by = Object.fromEntries(plan.map(p => [p.route, p]));
  assert.equal(by['llm-pi-ai:deepseek'].url, ROOT + '/v1');
  assert.equal(by['llm-pi-ai:deepseek'].protocol, 'openai');
  assert.equal(by['llm-pi-ai:anthropic'].url, ROOT);
  assert.equal(by['llm-pi-ai:anthropic'].protocol, 'anthropic');
  assert.match(by['llm-pi-ai:openai'].skip, /protocol/);
  assert.match(by['llm-pi-ai:openrouter'].skip, /multiple protocols/);
});

test('routeSummary uses catalog protocol for an api-less catalog route', () => {
  const rows = [{
    id: 'llm-pi-ai',
    config: { providers: {
      deepseek: { baseURL: ROOT + '/v1' },
      anthropic: { baseURL: ROOT },
      openrouter: { baseURL: ROOT },
    } },
  }];
  const by = Object.fromEntries(routeSummary(rows, 8787, catalog).map(r => [r.route, r]));
  assert.equal(by['llm-pi-ai:deepseek'].guarded, true);
  assert.equal(by['llm-pi-ai:anthropic'].guarded, true);
  assert.equal(by['llm-pi-ai:openrouter'].guarded, false, 'mixed catalog protocols cannot be called guarded');
});

test('catalog protocol also resolves a provider row that omits api', () => {
  const row = {
    id: 'llm-pi-ai-deepseek', name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { provider: 'deepseek', baseURL: 'https://api.deepseek.com/v1' }, override: {},
  };
  const plan = overridePlan([row], 8787, null, catalog);
  assert.equal(plan[0].skip, undefined);
  assert.equal(plan[0].url, ROOT + '/v1');
  assert.equal(plan[0].protocol, 'openai');
});
