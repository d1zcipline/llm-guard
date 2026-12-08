import { createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { AGENT_ENV, GUARDED_AGENTS, guardDirFor } from './worker'
import { guardStatus } from './fixture'

function workspaceList(id = 'w1') {
  return {
    workspaces: [
      { id, kind: 'folder', name: 'w', project: null, projectId: null, path: '/tmp/w', branch: null, hostId: 'local' },
    ],
    truncated: false,
  }
}



async function fakeGuard(options: { tokenMode?: number; body?: string; mode?: 'mask' | 'audit' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-orca-fake-guard-'))
  const token = randomBytes(32).toString('hex')
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'llm-guard' }))
  writeFileSync(join(dir, 'scripts', 'orca-install.mjs'), '')
  const server = createServer((req, res) => {
    const challenge = String(req.headers['x-guard-challenge'] ?? '')
    const proof = challenge ? createHmac('sha256', token).update(challenge).digest('hex') : null
    res.setHeader('content-type', 'application/json')
    res.end(
      options.body ??
        JSON.stringify({
          ok: true,
          guard: 'llm-guard',
          mode: options.mode ?? 'mask',
          version: '2.7.0',
          authProof: proof,
        }),
    )
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port }))
  writeFileSync(join(dir, '.guard-token'), token + '\n', { mode: options.tokenMode ?? 0o600 })
  return {
    dir,
    port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('agent env points only at loopback guard routes', () => {
  assert.deepEqual(AGENT_ENV.claude(8787), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8787' })
  assert.deepEqual(AGENT_ENV.codex(8787), { OPENAI_BASE_URL: 'http://127.0.0.1:8787/v1' })
  assert.deepEqual(GUARDED_AGENTS, ['claude', 'codex'])
})

test('status reports a broken guard directory instead of guessing', async () => {
  const host = mockHost({ settings: { guardDir: '/definitely/missing/llm-guard' } })
  const worker = await mountWorker(main, { host })
  const bars = host.callsOf('statusBar.update') as { text?: string; tone?: string }[]
  assert.equal(bars.at(-1)?.text, 'guard: off')
  assert.equal(bars.at(-1)?.tone, 'neutral')
  const answer = await worker.request('status.get')
  assert.equal(answer.status.ok, false)
  assert.equal(answer.status.code, 'guard-dir-invalid')
  assert.equal(answer.status.enabled, false)
  assert.deepEqual(answer.status.findings.map(finding => finding.code), ['guard-dir-invalid'])
  await worker.deactivate()
})



test('a directory that is not a guard checkout is rejected before running it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-orca-fake-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'orca-install.mjs'), 'process.stdout.write("{}")\n')
  const host = mockHost({ settings: { guardDir: dir } })
  const worker = await mountWorker(main, { host })
  const answer = await worker.request('status.get')
  assert.equal(answer.status.ok, false)
  assert.equal(answer.status.code, 'guard-dir-invalid')
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})

test('a local Claude launch is denied when the guard cannot be verified', async () => {
  const host = mockHost({
    settings: { enabled: true, guardDir: '/definitely/missing/llm-guard' },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'w1',
    workspaceKind: 'folder',
    command: 'claude',
    env: {},
  })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.kind === 'deny' ? decision.reason : '', /llm-guard/)
  await worker.deactivate()
})

test('an unmapped agent is left unchanged, so the panel never overclaims coverage', async () => {
  const host = mockHost({
    settings: { enabled: true, guardDir: '/definitely/missing/llm-guard' },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'gemini',
    workspaceId: 'w1',
    workspaceKind: 'folder',
    command: 'gemini',
    env: {},
  })
  assert.equal(decision.kind, 'continue')
  await worker.deactivate()
})

test('a verified guard adds the provider base URL to a local launch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-orca-plugin-'))
  const token = randomBytes(32).toString('hex')
  writeFileSync(join(dir, '.guard-token'), token + '\n', { mode: 0o600 })
  const server = createServer((req, res) => {
    const challenge = String(req.headers['x-guard-challenge'] ?? '')
    const proof = challenge ? createHmac('sha256', token).update(challenge).digest('hex') : null
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        ok: true,
        guard: 'llm-guard',
        mode: 'mask',
        version: '2.7.0',
        authProof: proof,
      }),
    )
  })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port }))

  const host = mockHost({
    settings: { enabled: true, guardDir: dir, coverAgents: true, strictAgentLaunch: true },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'w1',
    workspaceKind: 'folder',
    command: 'claude',
    env: { KEEP: '1' },
  })
  assert.equal(decision.kind, 'continue')
  if (decision.kind === 'continue') {
    assert.deepEqual(decision.event.env, {
      KEEP: '1',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port,
    })
  }
  const bars = host.callsOf('statusBar.update') as { text?: string; tone?: string }[]
  assert.equal(bars.at(-1)?.text, 'guard')
  assert.equal(bars.at(-1)?.tone, 'success')
  await worker.deactivate()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true })
})

test('a verified guard leaves WSL launches alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-orca-plugin-'))
  writeFileSync(join(dir, '.guard-token'), randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 8787 }))
  const host = mockHost({
    settings: { enabled: true, guardDir: dir },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'wsl', kind: 'folder', name: 'w', project: null, projectId: null, path: '\\\\wsl.localhost\\Ubuntu\\w', branch: null, hostId: 'local' },
        ],
        truncated: false,
      },
    },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'wsl',
    workspaceKind: 'folder',
    command: 'codex',
    env: {},
  })
  assert.equal(decision.kind, 'continue')
  await worker.deactivate()
  rmSync(dir, { recursive: true, force: true })
})





test('strict mode denies a launch it cannot tie to a workspace', async () => {
  const host = mockHost({
    settings: { enabled: true, guardDir: '/definitely/missing/llm-guard' },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: null,
    workspaceKind: null,
    command: 'claude',
    env: {},
  })
  assert.equal(decision.kind, 'deny')
  assert.match(decision.kind === 'deny' ? decision.reason : '', /workspace/)
  await worker.deactivate()
})

test('strict mode denies an unknown workspace instead of passing it through', async () => {
  const host = mockHost({
    settings: { enabled: true, guardDir: '/definitely/missing/llm-guard' },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'codex',
    workspaceId: 'not-in-the-list',
    workspaceKind: 'worktree',
    command: 'codex',
    env: {},
  })
  assert.equal(decision.kind, 'deny')
  await worker.deactivate()
})

test('a remote workspace is left unchanged, not denied', async () => {
  const host = mockHost({
    settings: { enabled: true, guardDir: '/definitely/missing/llm-guard' },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'remote', kind: 'folder', name: 'r', project: null, projectId: null, path: '/srv/w', branch: null, hostId: 'ssh:box' },
        ],
        truncated: false,
      },
    },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'claude',
    workspaceId: 'remote',
    workspaceKind: 'folder',
    command: 'claude',
    env: {},
  })
  assert.equal(decision.kind, 'continue')
  await worker.deactivate()
})

test('an inherited property name is not treated as a known agent', async () => {
  const host = mockHost({
    settings: { enabled: true, guardDir: '/definitely/missing/llm-guard' },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  const decision = await worker.hooks.fire('agent.launch.before', {
    agent: 'constructor',
    workspaceId: 'w1',
    workspaceKind: 'worktree',
    command: 'whatever',
    env: {},
  })
  assert.equal(decision.kind, 'continue')
  await worker.deactivate()
})

test('audit mode never injects a guard URL, even when health is verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-orca-audit-'))
  const token = randomBytes(32).toString('hex')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'llm-guard' }))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'orca-install.mjs'), '')
  writeFileSync(join(dir, '.guard-token'), token + '\n', { mode: 0o600 })
  const server = createServer((req, res) => {
    const challenge = String(req.headers['x-guard-challenge'] ?? '')
    const proof = challenge ? createHmac('sha256', token).update(challenge).digest('hex') : null
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, guard: 'llm-guard', mode: 'audit', version: '2.7.0', authProof: proof }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port }))
  const host = mockHost({
    settings: { enabled: true, guardDir: dir, coverAgents: true, strictAgentLaunch: true },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  try {
    const decision = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'w1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {},
    })
    assert.equal(decision.kind, 'deny')
    assert.match(decision.kind === 'deny' ? decision.reason : '', /audit/)
  } finally {
    await worker.deactivate()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adopts an existing CLI-managed route instead of showing protection off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'llm-guard-orca-adopt-'))
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'llm-guard' }))
  const payload = {
    port: 8787,
    state: 'verified',
    profile: { exists: true, managed: true, route: { route: 'dsh:acp', baseURL: 'http://127.0.0.1:8787', guarded: true } },
    health: { up: true, verified: true, mode: 'mask', version: '2.7.0', configHash: 'x' },
    coverage: { dshApi: true, dshAccount: false, accountReason: 'account' },
    autostart: { path: '/tmp/plist', exists: true, loaded: true, stale: false },
    audit: { path: '/tmp/audit.jsonl', recent: [] },
    findings: [],
    checkedAt: '2026-12-08T12:00:00.000Z',
  }
  writeFileSync(
    join(dir, 'scripts', 'orca-install.mjs'),
    'process.stdout.write(' + JSON.stringify(JSON.stringify(payload)) + ')\n',
  )
  const host = mockHost({ settings: { guardDir: dir } })
  const worker = await mountWorker(main, { host })
  await worker.deactivate()
  assert.equal(host.data().settings.enabled, true, 'existing managed route is adopted')
  const bars = host.callsOf('statusBar.update') as { text?: string; tone?: string }[]
  assert.equal(bars.at(-1)?.text, 'guard')
  assert.equal(bars.at(-1)?.tone, 'success')
  rmSync(dir, { recursive: true, force: true })
})





test('a world-readable token file is not trusted', async () => {
  const fake = await fakeGuard({ tokenMode: 0o644 })
  const host = mockHost({
    settings: { enabled: true, guardDir: fake.dir },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  try {
    const decision = await worker.hooks.fire('agent.launch.before', {
      agent: 'claude',
      workspaceId: 'w1',
      workspaceKind: 'worktree',
      command: 'claude',
      env: {},
    })
    assert.equal(decision.kind, 'deny')
    const bars = host.callsOf('statusBar.update') as { text?: string }[]
    assert.equal(bars.at(-1)?.text, 'guard: ?')
  } finally {
    await worker.deactivate()
    await fake.close()
  }
})

test('an oversized health body is treated as down', async () => {
  const fake = await fakeGuard({ body: 'x'.repeat(20 * 1024) })
  const host = mockHost({
    settings: { enabled: true, guardDir: fake.dir },
    results: { 'workspace.list': workspaceList() },
  })
  const worker = await mountWorker(main, {
    host,
    hooks: [{ event: 'agent.launch.before', onError: 'deny' }],
  })
  try {
    const decision = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex',
      workspaceId: 'w1',
      workspaceKind: 'worktree',
      command: 'codex',
      env: {},
    })
    assert.equal(decision.kind, 'deny')
    const bars = host.callsOf('statusBar.update') as { text?: string }[]
    assert.equal(bars.at(-1)?.text, 'guard: down')
  } finally {
    await worker.deactivate()
    await fake.close()
  }
})

test('finds the guard checkout for a dev folder and for an installed copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'llm-guard-orca-dir-'))
  try {
    const repo = join(root, 'repo')
    mkdirSync(join(repo, 'scripts'), { recursive: true })
    mkdirSync(join(repo, 'orca-plugin', 'src'), { recursive: true })
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'llm-guard' }))
    writeFileSync(join(repo, 'scripts', 'orca-install.mjs'), '')
    writeFileSync(join(repo, 'orca-plugin', 'orca-plugin.json'), '{}')
    const devWorker = join(repo, 'orca-plugin', 'src', 'worker.ts')
    writeFileSync(devWorker, '')
    assert.equal(guardDirFor('', pathToFileURL(devWorker).href), repo)

    const hash = 'abc123'
    const pluginRoot = join(root, 'plugins', 'local.llm-guard', hash)
    mkdirSync(join(pluginRoot, 'src'), { recursive: true })
    writeFileSync(join(pluginRoot, 'orca-plugin.json'), '{}')
    const installedWorker = join(pluginRoot, 'src', 'worker.ts')
    writeFileSync(installedWorker, '')
    mkdirSync(join(root, 'plugins', 'local.llm-guard', '.install-provenance'), { recursive: true })
    writeFileSync(
      join(root, 'plugins', 'local.llm-guard', '.install-provenance', hash + '.json'),
      JSON.stringify({ version: 1, entry: { source: { kind: 'local-path', path: join(repo, 'orca-plugin') } } }),
    )
    assert.equal(guardDirFor('', pathToFileURL(installedWorker).href), repo)
    assert.equal(guardDirFor(join(repo, 'explicit'), pathToFileURL(installedWorker).href), join(repo, 'explicit'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('fixture stays a complete GuardStatus for the panel tests', () => {
  const status = guardStatus()
  assert.equal(status.profile.guarded, true)
  assert.equal(status.audit.recent[0].detections, 2)
})
