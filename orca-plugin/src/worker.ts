// The Orca side of llm-guard: a status bar, a panel and an agent-launch hook. The guard itself
// stays in the llm-guard repository: this worker only calls scripts/orca-install.mjs and probes
// the loopback health endpoint. Keeping the CLI as the contract means the plugin cannot drift
// from what `make doctor` and `make test` already verify.
import type { OrcaWorkerApi } from 'orca/worker'
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  GuardAuditEntry,
  GuardFinding,
  GuardState,
  GuardStatus,
  StatusAnswer,
} from './protocol'

export const AGENT_ENV: Record<string, (port: number) => Record<string, string>> = {
  claude: port => ({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port }),
  codex: port => ({ OPENAI_BASE_URL: 'http://127.0.0.1:' + port + '/v1' }),
}

export const GUARDED_AGENTS = Object.keys(AGENT_ENV)

type Health = {
  state: GuardState
  mode: 'mask' | 'audit' | null
  version: string | null
  configHash: string | null
}

type WorkspaceRow = {
  id: string
  path: string
  hostId: string | null
}

type WorkspaceList = { rows: WorkspaceRow[]; truncated: boolean }
type LocalVerdict = 'local' | 'remote' | 'unknown'

type PluginSettings = {
  enabled: boolean
  guardDir: string
  coverAgents: boolean
  strictAgentLaunch: boolean
}

type Runtime = {
  orca: OrcaWorkerApi
  settings: PluginSettings
  dir: string | null
  port: number
  enabled: boolean
  coverAgents: boolean
  strict: boolean
  health: Health
  healthAt: number
  healthKey: string | null
  healthPromise: Promise<Health> | null
  lastBar: string
  lastHealth: GuardState | null
  lastMode: Health['mode']
  downNotified: boolean
  timer: ReturnType<typeof setInterval> | null
  applying: boolean
  workspaces: WorkspaceList | null
  workspacesAt: number
  workspacesPromise: Promise<WorkspaceList | null> | null
}

const DEFAULTS: PluginSettings = {
  enabled: false,
  guardDir: '',
  coverAgents: true,
  strictAgentLaunch: true,
}

const BAR_ID = 'status'
const DOWN_TEXT = 'guard: down'
const DENY_REASON =
  'llm-guard недоступен: запрос не будет отправлен без маскирования. Откройте панель llm-guard → Проверить/Починить или отключите плагин в Settings.'

function asSettings(raw: Record<string, unknown>): PluginSettings {
  return {
    enabled: raw.enabled === true,
    guardDir: typeof raw.guardDir === 'string' ? raw.guardDir.trim() : '',
    coverAgents: raw.coverAgents !== false,
    strictAgentLaunch: raw.strictAgentLaunch !== false,
  }
}

function isGuardRoot(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return pkg?.name === 'llm-guard' && existsSync(join(dir, 'scripts', 'orca-install.mjs'))
  } catch {
    return false
  }
}

function findPluginRoot(from: string): string | null {
  let dir = dirname(from)
  for (let depth = 0; depth < 6; depth++) {
    if (existsSync(join(dir, 'orca-plugin.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

// A folder install is copied under Orca's data directory, so walking up from the worker finds the
// copy, not the llm-guard checkout. The copy's provenance file still records the folder the person
// installed from; use it as a fallback, never as a replacement for an explicit guardDir setting.
function installedSource(pluginRoot: string): string | null {
  const hash = basename(pluginRoot)
  const file = join(dirname(pluginRoot), '.install-provenance', hash + '.json')
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as {
      entry?: { source?: { kind?: string; path?: string } }
    }
    const source = record.entry?.source
    if (source?.kind !== 'local-path' || typeof source.path !== 'string') return null
    const repo = resolve(source.path, '..')
    return isGuardRoot(repo) ? repo : null
  } catch {
    return null
  }
}

function findRepoRoot(from: string): string | null {
  let dir = dirname(from)
  for (let depth = 0; depth < 6; depth++) {
    if (isGuardRoot(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const pluginRoot = findPluginRoot(from)
  if (!pluginRoot) return null
  const parent = dirname(pluginRoot)
  if (isGuardRoot(parent)) return parent
  return installedSource(pluginRoot)
}

export function guardDirFor(setting: string, fromUrl: string): string | null {
  if (setting) return resolve(setting)
  try {
    return findRepoRoot(fileURLToPath(fromUrl))
  } catch {
    return null
  }
}

function resolveDir(setting: string): string | null {
  return guardDirFor(setting, import.meta.url)
}

function configPort(dir: string | null): number {
  if (!dir) return 8787
  try {
    const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    const port = Number(cfg?.port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787
  } catch {
    return 8787
  }
}

function codeError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string }
  error.code = code
  return error
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return 'guard-error'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// The plugin worker is an Electron helper, not Node: process.execPath cannot run a script. Find the
// Node the rest of the machine uses (the guard already requires Node >= 22) and fall back to PATH.
function nodeBinary(): string {
  const own = basename(process.execPath).toLowerCase()
  if (own.startsWith('node')) return process.execPath
  const configured = process.env.LLM_GUARD_NODE
  if (configured && existsSync(configured)) return configured
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (existsSync(candidate)) return candidate
  }
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, 'node')
    if (existsSync(candidate)) return candidate
  }
  return 'node'
}

// Do not hand provider keys and other Orca secrets to an external guard checkout: the installer
// only needs the standard process context plus the DSH/token overrides.
function childEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const key of [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'DSH_HOME',
    'LLM_GUARD_TOKEN_FILE',
    'SystemRoot',
    'ComSpec',
    'PATHEXT',
    'WINDIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  return env
}

async function runCli(dir: string | null, command: string, timeout = 15000): Promise<Record<string, unknown>> {
  if (!dir) throw codeError('guard-dir-missing', 'Каталог llm-guard не найден. Укажите его в Settings → Plugins → llm-guard.')
  if (!isGuardRoot(dir)) {
    throw codeError('guard-dir-invalid', 'Каталог не похож на llm-guard (нужны package.json name=llm-guard и scripts/orca-install.mjs): ' + dir)
  }
  const script = join(dir, 'scripts', 'orca-install.mjs')
  const result = spawnSync(nodeBinary(), [script, command, '--json'], {
    cwd: dir,
    encoding: 'utf8',
    timeout,
    env: childEnv(),
  })
  if (result.error) {
    throw codeError('cli-spawn', 'Не удалось запустить orca-install: ' + (result.error.message ?? 'unknown error'))
  }
  const stdout = String(result.stdout ?? '')
  const stderr = String(result.stderr ?? '')
  if (result.status !== 0) {
    const line = stderr.trim().split('\n').filter(Boolean).slice(-1)[0] ?? stdout.trim().split('\n').filter(Boolean).slice(-1)[0] ?? ''
    throw codeError('cli-failed', 'orca-install ' + command + ' завершился с кодом ' + result.status + (line ? ': ' + line : ''))
  }
  const start = stdout.indexOf('{')
  if (start === -1) throw codeError('cli-output', 'orca-install не вернул JSON')
  try {
    return JSON.parse(stdout.slice(start)) as Record<string, unknown>
  } catch {
    throw codeError('cli-output', 'orca-install вернул невалидный JSON')
  }
}

function readToken(dir: string | null): string | null {
  const file = process.env.LLM_GUARD_TOKEN_FILE
    ? resolve(process.env.LLM_GUARD_TOKEN_FILE)
    : dir
      ? join(dir, '.guard-token')
      : null
  if (!file) return null
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return null
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) return null
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null
    }
    const token = readFileSync(file, 'utf8').trim()
    return /^[0-9a-f]{64}$/.test(token) ? token : null
  } catch {
    return null
  }
}

function proofMatches(expected: string, presented: unknown): boolean {
  if (typeof presented !== 'string') return false
  const encoder = new TextEncoder()
  const a = encoder.encode(expected)
  const b = encoder.encode(presented)
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readCapped(response: Response, limit = 16 * 1024): Promise<string | null> {
  const reader = response.body?.getReader()
  if (!reader) {
    const text = await response.text()
    return text.length > limit ? null : text
  }
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

async function probe(dir: string | null, port: number): Promise<Health> {
  const token = readToken(dir)
  const challenge = randomBytes(16).toString('hex')
  let response: Response
  let body: Record<string, unknown>
  try {
    response = await fetch('http://127.0.0.1:' + port + '/', {
      headers: token ? { 'x-guard-challenge': challenge } : {},
      signal: AbortSignal.timeout(900),
      redirect: 'error',
    })
    const text = await readCapped(response)
    if (text === null) return { state: 'down', mode: null, version: null, configHash: null }
    body = JSON.parse(text) as Record<string, unknown>
  } catch {
    return { state: 'down', mode: null, version: null, configHash: null }
  }
  if (!response.ok || body?.ok !== true) {
    return { state: 'down', mode: null, version: null, configHash: null }
  }
  if (body.guard !== 'llm-guard') {
    return { state: 'foreign', mode: null, version: null, configHash: null }
  }
  const mode = body.mode === 'mask' || body.mode === 'audit' ? body.mode : null
  const version = typeof body.version === 'string' ? body.version : null
  const configHash = typeof body.configHash === 'string' ? body.configHash : null
  if (!token) return { state: 'unverified', mode, version, configHash }
  const expected = createHmac('sha256', token).update(challenge).digest('hex')
  if (!proofMatches(expected, body.authProof)) {
    return { state: 'foreign', mode, version, configHash }
  }
  return { state: 'verified', mode, version, configHash }
}

function stateLabel(state: GuardState): string {
  if (state === 'verified') return 'защищено'
  if (state === 'foreign') return 'порт занят другим процессом'
  if (state === 'unverified') return 'не удалось подтвердить guard'
  return 'guard не отвечает'
}

function healthLabel(health: Health): string {
  return stateLabel(health.state) + (health.mode ? ' · ' + health.mode : '')
}

function coverageOf(raw: Record<string, unknown>, coverAgents: boolean, enabled: boolean, mode: Health['mode']) {
  const route = (raw.profile as { route?: { guarded?: unknown } } | undefined)?.route
  const rawCoverage = raw.coverage as { accountReason?: unknown } | undefined
  return {
    dshApi: route?.guarded === true && mode === 'mask',
    dshAccount: false,
    accountReason:
      typeof rawCoverage?.accountReason === 'string'
        ? rawCoverage.accountReason
        : 'DeepSeek Account uses its own account endpoint',
    agents: coverAgents && enabled ? GUARDED_AGENTS.slice() : [],
    agentsEnabled: coverAgents,
    pi: null as boolean | null,
  }
}

function pluginFindings(status: {
  enabled: boolean
  health: Health
  profile: GuardStatus['profile']
  coverAgents: boolean
}): GuardFinding[] {
  const findings: GuardFinding[] = []
  if (!status.enabled) {
    findings.push({
      code: 'protection-disabled',
      severity: 'info',
      message: 'Защита выключена: запросы идут напрямую.',
      remedy: 'Включите «Защищать Orca» в Settings → Plugins → llm-guard.',
    })
    return findings
  }
  if (status.profile.guarded && status.health.state === 'down') {
    findings.push({
      code: 'guard-down',
      severity: 'error',
      message: 'Маршрут Orca указывает на guard, но guard не отвечает; запросы завершатся ошибкой.',
      remedy: 'Панель → Проверить/Починить, или make start в каталоге llm-guard.',
    })
  }
  if (status.profile.guarded && status.health.state === 'unverified') {
    findings.push({
      code: 'guard-unverified',
      severity: 'warn',
      message: 'Порт guard отвечает, но личность процесса не подтверждена.',
      remedy: 'Проверьте .guard-token и что порт занимает llm-guard, а не другой процесс.',
    })
  }
  if (status.profile.guarded && status.health.state === 'foreign') {
    findings.push({
      code: 'guard-foreign',
      severity: 'error',
      message: 'Порт guard занят процессом, который не может подтвердить владение .guard-token.',
      remedy: 'Остановите чужой процесс или измените config.port.',
    })
  }
  if (status.profile.guarded && status.health.state === 'verified' && status.health.mode === 'audit') {
    findings.push({
      code: 'audit-mode',
      severity: 'error',
      message: 'Guard в audit-режиме: трафик логируется, но НЕ маскируется.',
      remedy: 'Смените mode на mask в config.json и перезапустите guard.',
    })
  } else if (status.profile.guarded && status.health.state === 'verified' && status.health.mode !== 'mask') {
    findings.push({
      code: 'mode-unknown',
      severity: 'error',
      message: 'Режим guard не подтверждён: нельзя гарантировать маскирование.',
      remedy: 'Проверьте /health и config.json, затем перезапустите guard.',
    })
  }
  if (!status.profile.guarded) {
    findings.push({
      code: 'route-not-applied',
      severity: 'warn',
      message: 'Маршрут Orca ещё не применён: новый чат пойдёт напрямую.',
      remedy: 'Нажмите «Включить защиту» или «Починить».',
    })
  }
  if (!status.coverAgents) {
    findings.push({
      code: 'agents-disabled',
      severity: 'info',
      message: 'Терминальные агенты (Claude/Codex) не защищены: env-инъекция выключена.',
    })
  }
  return findings
}

function normalize(
  raw: Record<string, unknown>,
  state: { enabled: boolean; dir: string | null; port: number; coverAgents: boolean },
): GuardStatus {
  const rawHealth = (raw.health ?? {}) as Record<string, unknown>
  const rawState = raw.state ?? (raw.health && typeof raw.health === 'object' ? rawHealth.state : undefined)
  const health: Health = {
    state:
      rawState === 'verified' || rawState === 'down' || rawState === 'foreign' || rawState === 'unverified'
        ? rawState
        : rawHealth.verified === true
          ? 'verified'
          : rawHealth.foreign
            ? 'foreign'
            : 'down',
    mode: rawHealth.mode === 'mask' || rawHealth.mode === 'audit' ? rawHealth.mode : null,
    version: typeof rawHealth.version === 'string' ? rawHealth.version : null,
    configHash: typeof rawHealth.configHash === 'string' ? rawHealth.configHash : null,
  }
  const rawProfile = (raw.profile ?? {}) as Record<string, unknown>
  const rawRoute = (rawProfile.route ?? null) as { guarded?: unknown; baseURL?: unknown } | null
  const profile: GuardStatus['profile'] = {
    exists: rawProfile.exists === true,
    managed: rawProfile.managed === true,
    guarded: rawRoute?.guarded === true,
    baseURL: typeof rawRoute?.baseURL === 'string' ? rawRoute.baseURL : null,
    path: typeof rawProfile.path === 'string' ? rawProfile.path : null,
  }
  const rawAutostart = raw.autostart as Record<string, unknown> | undefined
  const rawAudit = raw.audit as { path?: unknown; recent?: unknown } | undefined
  const recent: GuardAuditEntry[] = Array.isArray(rawAudit?.recent)
    ? rawAudit.recent.flatMap(entry => {
        if (!entry || typeof entry !== 'object') return []
        const row = entry as Record<string, unknown>
        return [{
          at: typeof row.at === 'string' ? row.at : null,
          route: typeof row.route === 'string' ? row.route : null,
          upstream: typeof row.upstream === 'string' ? row.upstream : null,
          mode: typeof row.mode === 'string' ? row.mode : null,
          detections: typeof row.detections === 'number' ? row.detections : 0,
          types: Array.isArray(row.types) ? row.types.filter(t => typeof t === 'string') : [],
          blocked: row.blocked === true,
        }]
      })
    : []
  const fromCli: GuardFinding[] = Array.isArray(raw.findings)
    ? raw.findings.flatMap(finding => {
        if (!finding || typeof finding !== 'object') return []
        const f = finding as Record<string, unknown>
        if (typeof f.code !== 'string' || typeof f.message !== 'string') return []
        return [{
          code: f.code,
          severity: f.severity === 'error' || f.severity === 'warn' ? f.severity : 'info',
          message: f.message,
          ...(typeof f.remedy === 'string' ? { remedy: f.remedy } : {}),
        }]
      })
    : []
  const status: GuardStatus = {
    ok: true,
    code: null,
    message: null,
    enabled: state.enabled,
    dir: state.dir,
    port: typeof raw.port === 'number' ? raw.port : state.port,
    health,
    profile,
    coverage: coverageOf(raw, state.coverAgents, state.enabled, health.mode),
    autostart: rawAutostart
      ? {
          exists: rawAutostart.exists === true,
          loaded: rawAutostart.loaded === true,
          stale: rawAutostart.stale === true,
          path: typeof rawAutostart.path === 'string' ? rawAutostart.path : null,
        }
      : null,
    audit: { path: typeof rawAudit?.path === 'string' ? rawAudit.path : null, recent },
    findings: [],
    version: health.version,
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : new Date().toISOString(),
  }
  const suppress = new Set(fromCli.map(finding => finding.code))
  const extra = pluginFindings({
    enabled: state.enabled,
    health,
    profile,
    coverAgents: state.coverAgents,
  }).filter(
    finding =>
      !suppress.has(finding.code) &&
      !(finding.code === 'route-not-applied' && (suppress.has('route-unmanaged') || suppress.has('route-direct'))),
  )
  status.findings = [...fromCli, ...extra]
  return status
}

function failedStatus(
  state: { enabled: boolean; dir: string | null; port: number; coverAgents: boolean },
  code: string,
  message: string,
): GuardStatus {
  return {
    ok: false,
    code,
    message,
    enabled: state.enabled,
    dir: state.dir,
    port: state.port,
    health: { state: 'down', mode: null, version: null, configHash: null },
    profile: { exists: false, managed: false, guarded: false, baseURL: null, path: null },
    coverage: {
      dshApi: false,
      dshAccount: false,
      accountReason: 'DeepSeek Account uses its own account endpoint',
      agents: state.coverAgents && state.enabled ? GUARDED_AGENTS.slice() : [],
      agentsEnabled: state.coverAgents,
      pi: null,
    },
    autostart: null,
    audit: { path: null, recent: [] },
    findings: [{ code, severity: 'error', message }],
    version: null,
    checkedAt: new Date().toISOString(),
  }
}

function formatStatus(status: GuardStatus): string {
  const lines: string[] = []
  if (!status.ok) {
    lines.push('llm-guard: ошибка — ' + (status.message ?? status.code ?? 'неизвестно'))
    if (status.dir) lines.push('каталог: ' + status.dir)
    return lines.join('\n')
  }
  lines.push(
    'llm-guard: ' +
      (status.health.state === 'verified' && status.health.mode !== 'mask'
        ? (status.health.mode === 'audit' ? 'ТОЛЬКО ЖУРНАЛ, НЕ МАСКИРУЕТ' : 'РЕЖИМ НЕ ПОДТВЕРЖДЁН')
        : stateLabel(status.health.state)) +
      (status.health.mode ? ' · ' + status.health.mode : '') +
      ' · :' +
      status.port,
  )
  lines.push('маршрут acp: ' + (status.profile.guarded ? 'guarded ' + (status.profile.baseURL ?? '') : 'не применён'))
  const coverage = status.coverage
  lines.push(
    'покрытие: DeepSeek API ' +
      (coverage.dshApi ? '✓' : '—') +
      ' · Account ' +
      (coverage.dshAccount ? '✓' : '—') +
      ' · агенты ' +
      (coverage.agents.length ? coverage.agents.join(', ') : '—'),
  )
  const masked = status.audit.recent.reduce((sum, entry) => sum + entry.detections, 0)
  lines.push('аудит: ' + status.audit.recent.length + ' запрос(ов), ' + masked + ' маскирований')
  const own = status.findings.filter(finding => finding.severity !== 'info')
  if (own.length) {
    for (const finding of own) lines.push('! ' + finding.code + ': ' + finding.message)
  } else {
    lines.push('находки: none')
  }
  return lines.join('\n')
}

async function notify(state: Runtime, body: string): Promise<void> {
  try {
    await state.orca.host.call('notifications.show', { title: 'llm-guard', body })
  } catch {
    /* a notification is helpful, never required for the decision */
  }
}

function barFor(state: Runtime, health: Health): { text: string; tone: string; icon: string; tooltip: string } {
  if (!state.enabled) {
    return { text: 'guard: off', tone: 'neutral', icon: 'close', tooltip: 'llm-guard: защита выключена, запросы идут напрямую' }
  }
  if (health.state === 'verified' && health.mode === 'mask') {
    return {
      text: 'guard',
      tone: 'success',
      icon: 'check',
      tooltip: 'llm-guard: ' + healthLabel(health) + ' · :' + state.port,
    }
  }
  if (health.state === 'verified' && health.mode === 'audit') {
    return {
      text: 'guard: audit',
      tone: 'warning',
      icon: 'warning',
      tooltip: 'llm-guard: только журнал, трафик НЕ маскируется · :' + state.port,
    }
  }
  if (health.state === 'verified') {
    return {
      text: 'guard: ?',
      tone: 'warning',
      icon: 'warning',
      tooltip: 'llm-guard: режим guard не подтверждён · :' + state.port,
    }
  }
  if (health.state === 'foreign' || health.state === 'unverified') {
    return {
      text: 'guard: ?',
      tone: 'warning',
      icon: 'warning',
      tooltip: 'llm-guard: ' + healthLabel(health) + ' · :' + state.port,
    }
  }
  return {
    text: DOWN_TEXT,
    tone: 'danger',
    icon: 'error',
    tooltip: 'llm-guard: guard не отвечает · запросы не уйдут (fail-closed)',
  }
}

async function updateBar(state: Runtime, health: Health, allowNotify: boolean): Promise<void> {
  const bar = barFor(state, health)
  const key = bar.text + '|' + bar.tone + '|' + bar.icon + '|' + bar.tooltip
  if (key !== state.lastBar) {
    state.lastBar = key
    try {
      await state.orca.host.call('statusBar.update', { id: BAR_ID, ...bar, visible: true })
    } catch {
      /* status bar is best-effort; the panel still shows the truth */
    }
  }
  const previousMasked = state.lastHealth === 'verified' && state.lastMode === 'mask'
  const nowMasked = health.state === 'verified' && health.mode === 'mask'
  state.lastHealth = health.state
  state.lastMode = health.mode
  if (
    allowNotify &&
    state.enabled &&
    previousMasked &&
    !nowMasked &&
    !state.downNotified
  ) {
    state.downNotified = true
    void notify(state, 'Guard перестал маскировать: audit-режим или недоступность. Запросы не должны уходить без защиты. Откройте панель llm-guard.')
  }
  if (nowMasked) state.downNotified = false
}

async function getHealth(state: Runtime, maxAge = 1500): Promise<Health> {
  const key = (state.dir ?? '') + '|' + state.port
  if (state.healthAt && state.healthKey === key && Date.now() - state.healthAt <= maxAge) return state.health
  if (state.healthPromise) return state.healthPromise
  state.healthPromise = probe(state.dir, state.port)
    .then(health => {
      state.health = health
      state.healthAt = Date.now()
      state.healthKey = key
      return health
    })
    .finally(() => {
      state.healthPromise = null
    })
  return state.healthPromise
}

async function refreshBar(state: Runtime, allowNotify = false): Promise<void> {
  if (!state.enabled) {
    state.health = { state: 'down', mode: null, version: null, configHash: null }
    state.healthAt = Date.now()
    await updateBar(state, state.health, false)
    return
  }
  const health = await getHealth(state, 1200)
  await updateBar(state, health, allowNotify)
}

function startTimer(state: Runtime): void {
  if (state.timer) return
  state.timer = setInterval(() => {
    void refreshBar(state, true)
  }, 2500)
}

function stopTimer(state: Runtime): void {
  if (state.timer) {
    clearInterval(state.timer)
    state.timer = null
  }
}

async function syncDir(state: Runtime): Promise<void> {
  try {
    const value = await state.orca.settings.get('guardDir')
    const setting = typeof value === 'string' ? value.trim() : state.settings.guardDir
    state.settings.guardDir = setting
    const dir = resolveDir(setting)
    if (dir !== state.dir) {
      state.dir = dir
      state.port = configPort(dir)
      state.healthAt = 0
    }
  } catch {
    /* the worker keeps the last known directory */
  }
}



// Older guard checkouts predate the v2 status JSON. The panel still needs an audit path and a tail:
// read them from the guard config here, metadata only, never values.
function auditPathFor(dir: string | null): string | null {
  if (!dir) return null
  try {
    const cfg = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as { auditFile?: unknown }
    if (typeof cfg.auditFile !== 'string' || !cfg.auditFile) return join(dir, 'audit.jsonl')
    return resolve(dir, cfg.auditFile)
  } catch {
    return null
  }
}

function readAuditFallback(dir: string | null): { path: string | null; recent: GuardAuditEntry[] } {
  const file = auditPathFor(dir)
  if (!file) return { path: null, recent: [] }
  let fd: number | null = null
  try {
    const stat = statSync(file)
    const start = Math.max(0, stat.size - 64 * 1024)
    const size = stat.size - start
    if (size <= 0) return { path: file, recent: [] }
    const buf = new Uint8Array(size)
    fd = openSync(file, 'r')
    readSync(fd, buf, 0, size, start)
    let text = new TextDecoder().decode(buf)
    if (start > 0) {
      const newline = text.indexOf('\n')
      if (newline === -1) return { path: file, recent: [] }
      text = text.slice(newline + 1)
    }
    const recent: GuardAuditEntry[] = []
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        const entry = JSON.parse(line) as Record<string, unknown>
        if (entry.dir !== 'req' || entry.rejected) continue
        recent.push({
          at: typeof entry.ts === 'string' ? entry.ts : null,
          route: typeof entry.route === 'string' ? entry.route : null,
          upstream: typeof entry.upstream === 'string' ? entry.upstream : null,
          mode: typeof entry.mode === 'string' ? entry.mode : null,
          detections: typeof entry.detections === 'number' ? entry.detections : 0,
          types: Array.isArray(entry.types) ? entry.types.filter((t): t is string => typeof t === 'string') : [],
          blocked: entry.blocked === true,
        })
      } catch {
        /* a partial last line is expected */
      }
    }
    return { path: file, recent: recent.slice(-20).reverse() }
  } catch {
    return { path: file, recent: [] }
  } finally {
    if (fd !== null) try { closeSync(fd) } catch { /* best effort */ }
  }
}

async function getStatus(state: Runtime): Promise<GuardStatus> {
  await syncDir(state)
  if (!state.dir) {
    return failedStatus(state, 'guard-dir-missing', 'Каталог llm-guard не найден. Укажите его в Settings → Plugins → llm-guard.')
  }
  try {
    const raw = await runCli(state.dir, 'status', 10000)
    const status = normalize(raw, state)
    if (!status.audit.path && status.audit.recent.length === 0) {
      status.audit = readAuditFallback(state.dir)
    }
    state.port = status.port
    return status
  } catch (error) {
    return failedStatus(state, errorCode(error), errorMessage(error))
  }
}

async function setEnabled(state: Runtime, want: boolean, notifyResult = true): Promise<GuardStatus> {
  if (state.applying) return getStatus(state)
  if (want === state.enabled) return getStatus(state)
  state.applying = true
  try {
    await runCli(state.dir, want ? 'install' : 'uninstall', 30000)
    state.enabled = want
    if (want) {
      state.healthAt = 0
      state.healthKey = null
    }
    await state.orca.settings.set('enabled', want)
    if (want) startTimer(state)
    else stopTimer()
    await refreshBar(state, false)
    if (notifyResult) {
      void notify(state, want ? 'Защита включена. Откройте новый чат, чтобы новый маршрут подхватился.' : 'Защита выключена: запросы идут напрямую.')
    }
    return getStatus(state)
  } catch (error) {
    state.orca.log('llm-guard: ' + (want ? 'enable' : 'disable') + ' failed: ' + errorMessage(error))
    // The settings toggle asked for a state the CLI could not reach: put the switch back so the
    // UI never claims protection that is not there.
    await state.orca.settings.set('enabled', state.enabled).catch(() => undefined)
    if (notifyResult) void notify(state, 'Не удалось изменить защиту: ' + errorMessage(error))
    throw error
  } finally {
    state.applying = false
  }
}

async function repair(state: Runtime): Promise<GuardStatus> {
  if (!state.enabled) {
    throw codeError('protection-disabled', 'Сначала включите защиту в Settings → Plugins → llm-guard.')
  }
  // `install` is idempotent and exists in older guard checkouts too; `repair` is only an alias.
  await runCli(state.dir, 'install', 30000)
  await refreshBar(state, false)
  return getStatus(state)
}

async function loadWorkspaces(state: Runtime): Promise<WorkspaceList | null> {
  if (state.workspaces && Date.now() - state.workspacesAt < 10000) return state.workspaces
  if (state.workspacesPromise) return state.workspacesPromise
  state.workspacesPromise = state.orca.host
    .call('workspace.list', {})
    .then(result => {
      const payload = result as { workspaces?: unknown; truncated?: unknown }
      if (!Array.isArray(payload.workspaces)) return { rows: [], truncated: true }
      const rows = payload.workspaces.flatMap(row => {
        if (!row || typeof row !== 'object') return []
        const r = row as Record<string, unknown>
        if (typeof r.id !== 'string' || typeof r.path !== 'string') return []
        return [{ id: r.id, path: r.path, hostId: typeof r.hostId === 'string' ? r.hostId : null }]
      })
      const list = { rows, truncated: payload.truncated === true }
      state.workspaces = list
      state.workspacesAt = Date.now()
      return list
    })
    .catch(() => null)
    .finally(() => {
      state.workspacesPromise = null
    })
  return state.workspacesPromise
}

async function localVerdict(state: Runtime, workspaceId: string | null): Promise<LocalVerdict> {
  // A launch we cannot tie to a workspace is unknown, not remote. In strict mode unknown must deny:
  // passing here is exactly the silent direct launch the plugin promises to prevent.
  if (!workspaceId) return 'unknown'
  const list = await loadWorkspaces(state)
  if (!list) return 'unknown'
  // Orca's hook may name the workspace by its row id (`identity:wt2:…`) or by the worktree id
  // (`<repoId>::<path>`); accept both, matching the path in the second form.
  const pathFromId = workspaceId.includes('::') ? workspaceId.slice(workspaceId.indexOf('::') + 2) : null
  const row = list.rows.find(item => item.id === workspaceId || (pathFromId !== null && item.path === pathFromId))
  if (!row) return 'unknown'
  if (row.hostId && row.hostId !== 'local') return 'remote'
  const path = row.path.toLowerCase()
  if (
    path.startsWith('\\\\wsl.localhost\\') ||
    path.startsWith('\\\\wsl$\\') ||
    path.startsWith('//wsl.localhost/') ||
    path.startsWith('//wsl$/')
  ) return 'remote'
  return 'local'
}

async function onLaunch(state: Runtime, event: {
  agent: string
  workspaceId: string | null
  command: string
  env: Record<string, string>
}, next: (event: {
  agent: string
  workspaceId: string | null
  command: string
  env: Record<string, string>
}) => unknown): Promise<unknown> {
  if (!state.enabled || !state.coverAgents) return
  if (!Object.hasOwn(AGENT_ENV, event.agent)) return
  const env = AGENT_ENV[event.agent]
  const verdict = await localVerdict(state, event.workspaceId)
  if (verdict === 'remote') return
  if (verdict === 'unknown') {
    if (state.strict) {
      return {
        deny:
          'llm-guard: не удалось подтвердить, что workspace локальный; запуск без маскирования запрещён. ' +
          'Откройте workspace в Orca или отключите «Не запускать агентов без guard».',
      }
    }
    return
  }
  const health = await getHealth(state, 1000)
  if (health.state !== 'verified' || health.mode !== 'mask') {
    if (state.strict) {
      const reason =
        health.state === 'verified' && health.mode === 'audit'
          ? 'llm-guard: guard в audit-режиме (только журнал, без маскирования); запуск запрещён. Переключите mode=mask и перезапустите guard.'
          : health.state === 'verified'
            ? 'llm-guard: режим guard не подтверждён; запуск без маскирования запрещён. Проверьте health и перезапустите guard.'
            : DENY_REASON
      return { deny: reason }
    }
    return
  }
  return next({ ...event, env: { ...event.env, ...env(state.port) } })
}

function register(state: Runtime): void {
  state.orca.panels.handle('status.get', async () => ({ status: await getStatus(state) }) as StatusAnswer)
  state.orca.panels.handle('guard.check', async () => {
    const status = await getStatus(state)
    await refreshBar(state, false)
    return { status } as StatusAnswer
  })
  state.orca.panels.handle('guard.enable', async () => {
    const status = await setEnabled(state, true)
    state.orca.panels.post('status.changed', { status })
    return { status } as StatusAnswer
  })
  state.orca.panels.handle('guard.disable', async () => {
    const status = await setEnabled(state, false)
    state.orca.panels.post('status.changed', { status })
    return { status } as StatusAnswer
  })
  state.orca.panels.handle('guard.repair', async () => {
    const status = await repair(state)
    state.orca.panels.post('status.changed', { status })
    return { status } as StatusAnswer
  })

  state.orca.commands.register('check', async () => formatStatus(await getStatus(state)))
  state.orca.commands.register('enable', async () => formatStatus(await setEnabled(state, true)))
  state.orca.commands.register('disable', async () => formatStatus(await setEnabled(state, false)))
  state.orca.commands.register('repair', async () => formatStatus(await repair(state)))

  state.orca.hooks.on('agent.launch.before', (event, next) => onLaunch(state, event, next))

  state.orca.events.on('workspace.changed', () => {
    state.workspaces = null
    state.workspacesAt = 0
  })

  state.orca.settings.onDidChange(({ key }) => {
    if (state.applying) return
    if (key === 'enabled') {
      void state.orca.settings
        .get('enabled')
        .then(value => {
          if (value === true && !state.enabled) return setEnabled(state, true)
          if (value === false && state.enabled) return setEnabled(state, false)
          return undefined
        })
        .catch(() => undefined)
      return
    }
    if (key === 'guardDir') {
      void state.orca.settings.get('guardDir').then(value => {
        state.settings.guardDir = typeof value === 'string' ? value.trim() : ''
        state.dir = resolveDir(state.settings.guardDir)
        state.port = configPort(state.dir)
        state.healthAt = 0
        void refreshBar(state, false)
      })
      return
    }
    if (key === 'coverAgents') {
      void state.orca.settings.get('coverAgents').then(value => {
        state.coverAgents = value !== false
        state.settings.coverAgents = state.coverAgents
        void refreshBar(state, false)
      })
      return
    }
    if (key === 'strictAgentLaunch') {
      void state.orca.settings.get('strictAgentLaunch').then(value => {
        state.strict = value !== false
        state.settings.strictAgentLaunch = state.strict
      })
    }
  })
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const state: Runtime = {
    orca,
    settings: { ...DEFAULTS },
    dir: resolveDir(''),
    port: 8787,
    enabled: false,
    coverAgents: true,
    strict: true,
    health: { state: 'down', mode: null, version: null, configHash: null },
    healthAt: 0,
    healthKey: null,
    healthPromise: null,
    lastBar: '',
    lastHealth: null,
    lastMode: null,
    downNotified: false,
    timer: null,
    applying: false,
    workspaces: null,
    workspacesAt: 0,
    workspacesPromise: null,
  }
  activeState = state
  register(state)
  try {
    const raw = await orca.settings.get()
    state.settings = asSettings(raw as Record<string, unknown>)
    state.enabled = state.settings.enabled
    state.coverAgents = state.settings.coverAgents
    state.strict = state.settings.strictAgentLaunch
    state.dir = resolveDir(state.settings.guardDir)
    state.port = configPort(state.dir)
  } catch {
    /* defaults are safe: protection off */
  }
  // One CLI status read learns the port from the launchd job (an install with --port may differ from
  // config.port) and adopts an existing managed route installed by `make orca-install`. After that the
  // status bar only probes loopback.
  const initial = await getStatus(state)
  if (initial.ok) {
    state.health = initial.health
    state.healthAt = Date.now()
    state.healthKey = (state.dir ?? '') + '|' + state.port
    if (!state.enabled && initial.profile.managed && initial.profile.guarded) {
      state.enabled = true
      await state.orca.settings.set('enabled', true).catch(() => undefined)
    }
  }
  if (state.enabled) startTimer(state)
  await refreshBar(state, false)
}

let activeState: Runtime | null = null

export function deactivate(): void {
  // The timer belongs to this worker run; Orca restarts the worker after a save.
  if (activeState) stopTimer(activeState)
  activeState = null
}
