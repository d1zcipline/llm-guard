import { defineCheck } from 'orca/testing'
import { guardStatus } from './fixture'

// `orca plugin check` draws each scenario without touching the real guard: the panel requests below
// are answered by the mock host, so these are visual states, not live diagnostics.
export default defineCheck({
  guarded: {
    requests: {
      'status.get': () => ({ status: guardStatus() }),
    },
  },
  down: {
    requests: {
      'status.get': () => ({
        status: guardStatus({
          health: { state: 'down', mode: null, version: null, configHash: null },
          findings: [
            {
              code: 'guard-down',
              severity: 'error',
              message: 'Маршрут Orca указывает на guard, но guard не отвечает.',
              remedy: 'Нажмите «Проверить» или запустите make start в каталоге llm-guard.',
            },
          ],
        }),
      }),
    },
  },
  audit: {
    requests: {
      'status.get': () => ({
        status: guardStatus({
          health: { state: 'verified', mode: 'audit', version: '2.7.0', configHash: 'x' },
          coverage: { dshApi: false, dshAccount: false, accountReason: '', agents: ['claude'], agentsEnabled: true, pi: null },
        }),
      }),
    },
  },
  disabled: {
    requests: {
      'status.get': () => ({
        status: guardStatus({
          enabled: false,
          coverage: { dshApi: true, dshAccount: false, accountReason: '', agents: [], agentsEnabled: true, pi: null },
        }),
      }),
    },
  },
  unconfigured: {
    requests: {
      'status.get': () => ({
        status: guardStatus({
          ok: false,
          code: 'guard-dir-missing',
          message: 'Каталог llm-guard не найден.',
          dir: null,
          findings: [{ code: 'guard-dir-missing', severity: 'error', message: 'Каталог llm-guard не найден.' }],
        }),
      }),
    },
  },
})
