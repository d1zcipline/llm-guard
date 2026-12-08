import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { guardStatus } from './fixture'

test('shows verified coverage and the audit tail without secret values', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({ status: guardStatus() }),
    },
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Защищено' }), 'verified badge')
  assert.match(JSON.stringify(view.tree()), /2 масок/, 'masked count shown')
  assert.ok(view.find({ text: /DeepSeek API/ }), 'api coverage row')
  assert.match(JSON.stringify(view.tree()), /audit\.jsonl/, 'audit path shown')
  assert.ok(!JSON.stringify(view.tree()).includes('AKIA'), 'secret values never reach the panel')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('asks the worker to re-check when the person presses Проверить', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({ status: guardStatus() }),
    },
  })
  const view = await mount(panel, { host })
  await view.settled()
  const before = host.callsOf('plugin.request').length
  await view.press({ text: 'Проверить' })
  assert.ok(host.callsOf('plugin.request').length > before, 'status.get was requested again')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('switching protection off asks for confirmation before disabling', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({ status: guardStatus() }),
      'guard.disable': () => ({ status: guardStatus({ enabled: false }) }),
    },
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.toggle({ type: 'Switch' })
  await view.settled()
  assert.match(view.summary().join('\n'), /Выключить защиту/, 'confirmation callout')
  assert.equal(
    host.callsOf('plugin.request').some(call => (call as { params?: { name?: string } }).params?.name === 'guard.disable'),
    false,
  )
  await view.press({ text: 'Да, выключить' })
  assert.ok(view.find({ text: 'Выключено' }), 'disabled badge after confirmation')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})



test('audit mode is shown as a warning, not as protection', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({
        status: guardStatus({
          health: { state: 'verified', mode: 'audit', version: '2.7.0', configHash: 'x' },
          coverage: { dshApi: false, dshAccount: false, accountReason: '', agents: ['claude'], agentsEnabled: true, pi: null },
        }),
      }),
    },
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ text: 'Только журнал' }), 'warning label')
  assert.ok(view.find({ text: 'не маскирует' }), 'coverage is not called protected')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('unconfigured state offers the guard directory input', async () => {
  const host = mockHost({
    requests: {
      'status.get': () => ({
        status: guardStatus({
          ok: false,
          code: 'guard-dir-missing',
          message: 'Каталог llm-guard не найден.',
          dir: null,
        }),
      }),
    },
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(view.find({ type: 'EmptyState' }), 'onboarding empty state')
  assert.ok(view.find({ label: 'Каталог llm-guard' }), 'directory input')
  await view.unmount()
})
