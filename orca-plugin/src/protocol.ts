// The panel <-> worker contract, declared once. Both sides import this file so a request name and
// its payload are checked by the same declaration.
export type GuardState = 'verified' | 'down' | 'foreign' | 'unverified'

export type GuardFinding = {
  code: string
  severity: 'info' | 'warn' | 'error'
  message: string
  remedy?: string
}

export type GuardAuditEntry = {
  at: string | null
  route: string | null
  upstream: string | null
  mode: string | null
  detections: number
  types: string[]
  blocked: boolean
}

export type GuardStatus = {
  ok: boolean
  code: string | null
  message: string | null
  enabled: boolean
  dir: string | null
  port: number
  health: {
    state: GuardState
    mode: 'mask' | 'audit' | null
    version: string | null
    configHash: string | null
  }
  profile: {
    exists: boolean
    managed: boolean
    guarded: boolean
    baseURL: string | null
    path: string | null
  }
  coverage: {
    dshApi: boolean
    dshAccount: boolean
    accountReason: string
    agents: string[]
    agentsEnabled: boolean
    pi: boolean | null
  }
  autostart: {
    exists: boolean
    loaded: boolean
    stale: boolean
    path: string | null
  } | null
  audit: {
    path: string | null
    recent: GuardAuditEntry[]
  }
  findings: GuardFinding[]
  version: string | null
  checkedAt: string | null
}

export type StatusAnswer = { status: GuardStatus }

declare module 'orca' {
  interface PluginRequests {
    'status.get': { input?: Record<string, never>; output: StatusAnswer }
    'guard.enable': { input?: Record<string, never>; output: StatusAnswer }
    'guard.disable': { input?: Record<string, never>; output: StatusAnswer }
    'guard.repair': { input?: Record<string, never>; output: StatusAnswer }
    'guard.check': { input?: Record<string, never>; output: StatusAnswer }
  }
  interface PluginPanelEvents {
    'status.changed': StatusAnswer
  }
}
