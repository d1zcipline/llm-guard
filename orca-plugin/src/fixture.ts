import type { GuardStatus } from './protocol'

const base: GuardStatus = {
  ok: true,
  code: null,
  message: null,
  enabled: true,
  dir: '/tmp/llm-guard',
  port: 8787,
  health: { state: 'verified', mode: 'mask', version: '2.7.0', configHash: '3f2a91' },
  profile: {
    exists: true,
    managed: true,
    guarded: true,
    baseURL: 'http://127.0.0.1:8787',
    path: '/tmp/dsh/profiles/acp/cordis.patch.yml',
  },
  coverage: {
    dshApi: true,
    dshAccount: false,
    accountReason: 'DeepSeek Account uses its own account endpoint',
    agents: ['claude', 'codex'],
    agentsEnabled: true,
    pi: null,
  },
  autostart: { exists: true, loaded: true, stale: false, path: '/tmp/dev.llm-guard.proxy.plist' },
  audit: {
    path: '/tmp/llm-guard/audit.jsonl',
    recent: [
      {
        at: '2026-12-08T12:05:00.000Z',
        route: 'anthropic',
        upstream: null,
        mode: 'mask',
        detections: 2,
        types: ['API_KEY', 'AWS_KEY'],
        blocked: false,
      },
    ],
  },
  findings: [],
  version: '2.7.0',
  checkedAt: '2026-12-08T12:05:01.000Z',
}

export function guardStatus(overrides: Partial<GuardStatus> = {}): GuardStatus {
  return {
    ...base,
    ...overrides,
    health: { ...base.health, ...(overrides.health ?? {}) },
    profile: { ...base.profile, ...(overrides.profile ?? {}) },
    coverage: { ...base.coverage, ...(overrides.coverage ?? {}) },
    audit: { ...base.audit, ...(overrides.audit ?? {}) },
    autostart: overrides.autostart === undefined ? base.autostart : overrides.autostart,
  }
}
