// The panel is intentionally read-mostly: it shows what the worker proved and offers the few
// actions that change guard state. No secret values ever reach this file.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  Heading,
  Input,
  plugin,
  read,
  Row,
  set,
  settings,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext,
} from 'orca'
import type { GuardStatus } from './protocol'

const statusAtom = atom<GuardStatus | null>(null)
const errorAtom = atom<string | null>(null)
const busyAtom = atom(false)
const confirmOffAtom = atom(false)
const dirInputAtom = atom('')

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function load(): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const answer = await plugin.request('status.get')
    set(statusAtom, answer.status)
    if (!read(dirInputAtom) && answer.status.dir) set(dirInputAtom, answer.status.dir)
  } catch (error) {
    set(errorAtom, messageOf(error))
  } finally {
    set(busyAtom, false)
  }
}

async function run(name: 'guard.enable' | 'guard.disable' | 'guard.repair'): Promise<void> {
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    const answer = await plugin.request(name, {}, { timeoutMs: 60000 })
    set(statusAtom, answer.status)
    set(confirmOffAtom, false)
  } catch (error) {
    set(errorAtom, messageOf(error))
  } finally {
    set(busyAtom, false)
  }
}

export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    plugin.on('status.changed', payload => {
      set(statusAtom, payload.status)
      set(busyAtom, false)
    }),
  )
  void load()
  return () => undefined
}

function toneOf(status: GuardStatus): 'neutral' | 'success' | 'warning' | 'danger' {
  if (!status.ok) return 'danger'
  if (!status.enabled) return 'neutral'
  if (status.health.state === 'verified' && status.health.mode === 'mask') return 'success'
  if (status.health.state === 'down') return 'danger'
  return 'warning'
}

function labelOf(status: GuardStatus): string {
  if (!status.ok) return 'Ошибка'
  if (!status.enabled) return 'Выключено'
  if (status.health.state === 'verified' && status.health.mode === 'mask') return 'Защищено'
  if (status.health.state === 'verified' && status.health.mode === 'audit') return 'Только журнал'
  if (status.health.state === 'verified') return 'Режим неизвестен'
  if (status.health.state === 'foreign') return 'Чужой процесс'
  if (status.health.state === 'unverified') return 'Не подтверждено'
  return 'Guard не отвечает'
}

function timeOf(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value.slice(11, 16) || '—'
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
}

function FindingList({ items }: { items: GuardStatus['findings'] }) {
  const important = items.filter(item => item.severity !== 'info')
  if (important.length === 0) return null
  return (
    <Stack gap="xs">
      {important.map(item => (
        <Callout
          key={item.code}
          tone={item.severity === 'error' ? 'danger' : 'warning'}
          title={item.code}
        >
          <Text size="xs">{item.message}</Text>
          {item.remedy ? <Text size="xs" muted>{item.remedy}</Text> : null}
        </Callout>
      ))}
    </Stack>
  )
}

function Coverage({ status }: { status: GuardStatus }) {
  const coverage = status.coverage
  return (
    <Stack gap="xs">
      <Row justify="between">
        <Text>Orca chat · DeepSeek API</Text>
        <Badge tone={coverage.dshApi ? 'success' : 'warning'}>
          {coverage.dshApi ? 'защищено' : status.enabled ? 'не маскирует' : 'не покрыто'}
        </Badge>
      </Row>
      <Row justify="between">
        <Text>Терминальные агенты</Text>
        <Badge tone={coverage.agents.length ? 'success' : 'neutral'}>
          {coverage.agents.length ? coverage.agents.join(', ') : 'выключено'}
        </Badge>
      </Row>
    </Stack>
  )
}

function Activity({ status }: { status: GuardStatus }) {
  const recent = status.audit.recent.slice(0, 5)
  return (
    <Stack gap="xs">
      {recent.length === 0 ? (
        <Text size="xs" muted>Пока нет запросов.</Text>
      ) : (
        recent.map((entry, index) => (
          <Stack key={String(index)} gap="none">
            <Row justify="between">
              <Text size="xs">
                {timeOf(entry.at)} · {entry.route ?? '?'}
              </Text>
              <Text size="xs" muted>
                {entry.detections === 0 ? 'без маскирования' : entry.detections + ' масок'}
              </Text>
            </Row>
            <Text size="xs" muted truncate>
              {entry.types.length ? entry.types.slice(0, 4).join(', ') : '—'}
            </Text>
          </Stack>
        ))
      )}
      <Text size="xs" muted>
        audit: {status.audit.path ?? 'путь не определён'} · значения не показываются
      </Text>
    </Stack>
  )
}

export default function Panel() {
  const status = read(statusAtom)
  const error = read(errorAtom)
  const busy = read(busyAtom)
  const confirmOff = read(confirmOffAtom)
  const dirInput = read(dirInputAtom)

  const saveDir = () => {
    const value = dirInput.trim()
    set(errorAtom, null)
    void settings
      .set('guardDir', value)
      .then(() => load())
      .catch((problem: unknown) => set(errorAtom, messageOf(problem)))
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>llm-guard</Heading>
        {status ? <Badge tone={toneOf(status)}>{labelOf(status)}</Badge> : null}
      </Row>

      {status ? (
        <Text size="xs" muted>
          :{status.port} · {status.health.mode ?? 'режим неизвестен'} · {status.enabled ? 'защита включена' : 'защита выключена'}
          {status.version ? ' · v' + status.version : ''}
        </Text>
      ) : null}

      {error ? (
        <Callout tone="danger" title="Не удалось выполнить">
          <Text size="xs">{error}</Text>
        </Callout>
      ) : null}

      {busy && !status ? <Spinner label="Проверяю llm-guard" /> : null}

      {!status ? (
        <Text size="xs" muted>Загрузка статуса…</Text>
      ) : !status.ok ? (
        <Stack gap="sm">
          <EmptyState
            icon="wrench"
            title={status.code === 'guard-dir-missing' ? 'llm-guard не настроен' : 'llm-guard не готов'}
            description={status.message ?? 'Укажите каталог пакета llm-guard (там лежит config.json и scripts/orca-install.mjs).'}
          />
          <Input
            label="Каталог llm-guard"
            placeholder="/path/to/llm-guard"
            value={dirInput}
            onChange={value => set(dirInputAtom, value)}
            onSubmit={saveDir}
          />
          <Row gap="xs">
            <Button onPress={saveDir} disabled={busy}>Сохранить путь</Button>
            <Button variant="ghost" onPress={() => void load()} disabled={busy}>Проверить снова</Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap="md">
          <Switch
            label="Защищать Orca"
            checked={status.enabled}
            disabled={busy}
            onChange={next => {
              if (next) void run('guard.enable')
              else set(confirmOffAtom, true)
            }}
          />

          {confirmOff ? (
            <Callout tone="warning" title="Выключить защиту?">
              <Text size="xs">
                Новые запросы пойдут напрямую к провайдеру без маскирования. Открытые чаты не изменятся.
              </Text>
              <Row gap="xs">
                <Button tone="danger" onPress={() => void run('guard.disable')} disabled={busy}>
                  Да, выключить
                </Button>
                <Button variant="ghost" onPress={() => set(confirmOffAtom, false)} disabled={busy}>
                  Отмена
                </Button>
              </Row>
            </Callout>
          ) : null}

          <FindingList items={status.findings} />

          <Card title="Покрытие">
            <Coverage status={status} />
          </Card>

          <Card title="Маршрут Orca · профиль acp">
            <Stack gap="xs">
              <Row justify="between">
                <Text size="sm">llm-deepseek</Text>
                <Badge tone={status.profile.guarded ? 'success' : 'warning'}>
                  {status.profile.guarded ? 'guarded' : 'не применён'}
                </Badge>
              </Row>
              <Code>{status.profile.baseURL ?? 'base URL не задан'}</Code>
              <Text size="xs" muted>
                Действует в новых сессиях; открытые чаты патч не перечитывают.
              </Text>
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="outline"
                  onPress={() => void run('guard.repair')}
                  disabled={busy || !status.enabled}
                >
                  Переприменить
                </Button>
                <Button size="sm" variant="ghost" onPress={() => void load()} disabled={busy}>
                  Проверить
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title="Активность · audit">
            <Activity status={status} />
          </Card>

          {status.autostart && !status.autostart.exists && status.enabled ? (
            <Text size="xs" muted>
              Автозапуск не установлен: после перезагрузки guard не поднимется сам.
            </Text>
          ) : null}

          <Text size="xs" muted>
            Каталог: {status.dir ?? 'не найден'} · Настройки — Settings → Plugins → llm-guard
          </Text>
        </Stack>
      )}
    </Stack>
  )
}
