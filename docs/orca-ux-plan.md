# План: UX-интеграция llm-guard в Orca

Статус: v1 реализован и слит (2026-12-08; ветка `feat/orca-ux-plugin`). Открыты только пункты фазы 6:
self-healing патча, `hideAccountModels`, Linux/Windows и прочие улучшения. Владелец: llm-guard.
База: Orca 1.4.299 (на момент v1), DSH 0.3.0-alpha.1; текущая интеграция — [docs/orca-integration.md](orca-integration.md).

## Статус реализации

| Часть | Статус |
|---|---|
| `orca-install status --json` v2 (`state`, `coverage`, `autostart`, `audit.recent`, `findings`), `repair` | сделано, тесты |
| Orca-плагин: manifest, settings, статус-бар, команды, уведомления | сделано, `orca plugin test` |
| Панель: покрытие, маршрут, audit, onboarding, подтверждение выключения | сделано, `orca plugin check` |
| Хук `agent.launch.before`: Claude/Codex, local-only, fail-closed | сделано, unit-тесты; живой E2E ещё нет |
| DeepSeek Account | снято: пользователь использует только DeepSeek API; строка Account убрана из панели |
| Self-healing патча, `hideAccountModels`, Linux/Windows | не сделано (фаза 6) |
| Плагин загружен в живой Orca и проверен глазами | сделано 2026-12-08: `local.llm-guard` установлен (не dev), статус-бар `guard` verified, панель и audit; hook проверен `orca plugin dev hook` |

## Границы v1

Ниже — целевой UX-дизайн. В v1 фактически реализованы 4 настройки (`enabled`, `guardDir`,
`coverAgents`, `strictAgentLaunch`), 4 команды (`check`, `enable`, `disable`, `repair`) и статус-бар
без `guard: fix`. `port`/`autostart` в v1 не настраиваются (порт берётся из `config.json`, autostart
всегда launchd), `restart`, `hideAccountModels`, fs.watch и авто-ремонт — план (фаза 6). Панель v1
показывает DeepSeek API и терминальных агентов; строка Account скрыта, Pi — целевой макет.

## Зачем

Механика уже работает: `make orca-install` поднимает launchd и переводит строку `llm-deepseek`
профиля `acp` на прокси. Проблема не в механике, а в том, что **вся интеграция живёт в терминале и
в документации**, а не в Orca:

| # | Боль | Следствие |
|---|------|-----------|
| 1 | Установка только командой `make orca-install` | пользователь Orca не знает, что защита вообще есть |
| 2 | Нет индикатора | нельзя отличить «защищено» от «guard упал» и «маршрут стёрт обновлением» |
| 3 | Покрытие только в README | DeepSeek Account молча идёт напрямую; статический список моделей неочевиден |
| 4 | Fail-closed без объяснения | при упавшем guard чат просто не отвечает; причина и рецепт — в доке |
| 5 | Правка профиля Orca не видна | Orca может перезаписать `acp`-патч, и никто не узнает |
| 6 | Смена `config.json` требует рестарта | нет кнопки «перезапустить guard», vault очищается незаметно |
| 7 | Терминальные агенты (Qwen; Claude/Codex закрывает hook v1) не покрыты | пользователь считает, что защищён весь Orca |
| 8 | macOS + launchd | на Linux/Windows интеграции нет |

Цель: **один переключатель в Orca, честный статус, явное покрытие, fail-closed с действием**.
Никакого fallback на прямой запрос: это решение из `docs/security.md` не меняется.

## Принципы UX

1. **Один тумблер.** «Защищать Orca» — и есть защита. Всё остальное (launchd, патч профиля,
   статический каталог моделей) пользователь не видит.
2. **Статус проверен, а не нарисован.** Зелёный — только verified health (challenge-response по
   `.guard-token`), а не «порт открыт». Не удалось доказать личность — жёлтый «не подтверждён».
3. **Покрытие показывается, а не подразумевается.** Таблица «что защищено / что нет / почему» в
   панели; непокрытое не прячется.
4. **Fail-closed, но с выходом.** Guard недоступен → запуск агента отклоняется с короткой причиной
   и ссылкой на панель/настройку. Пользователь всегда может выключить защиту осознанно.
5. **Self-healing (фаза 6).** Плагин сам возвращает managed-патч после обновления Orca, показывает STALE
   plist, предлагает «Починить» одной кнопкой.
6. **Секретов в UI нет.** Плагин не читает `secretFiles`, не показывает токен и значения; аудит —
   только типы/счётчики/статусы.

## Что делаем: Orca-плагин `llm-guard`

Плагин — тонкий UI и lifecycle-обвязка вокруг уже существующего CLI llm-guard. Логика остаётся в
репозитории guard и проверяется `make test`, а не дублируется в TypeScript.

```
Orca
 ├─ плагин llm-guard (trusted-worker)
 │    ├─ settings v1: enabled, guardDir, coverAgents, strictAgentLaunch (port/autostart — план)
 │    ├─ lifecycle: запуск/проверка/рестарт guard через scripts/orca-install.mjs
 │    ├─ route: managed-блок acp-профиля + model catalog
 │    ├─ hooks: agent.launch.before → env для терминальных агентов (fail-closed)
 │    ├─ status bar: verified health + тон
 │    └─ panel: покрытие, маршрут, аудит, действия
 └─ DSH acp: llm-deepseek.baseURL → 127.0.0.1:8787
```

Почему плагин, а не ещё один CLI-скрипт: только плагин даёт статус-бар, панель, настройки в UI,
хук на запуск агентов и уведомления. Orca 1.4.299 это умеет (plugin API 1.10):

- `trusted-worker` — отдельный Node-процесс с доступом пользователя (fs, spawn, localhost);
- `contributes.settings` — настройки в Settings → Plugins;
- `contributes.statusBarItems` + `statusBar.update` — статус-бар, воркер живёт, пока плагин включён;
- `contributes.hooks` → `agent.launch.before` (env/command, `onError: "deny"`) — покрытие
  терминальных агентов;
- `contributes.commands`, `notifications.show`, components-панель.

Ограничение API, которое надо учесть в макете: **команда и статус-бар не умеют открыть свою
панель** (в host API нет `panel.open`). Клик по статус-бару делает «Проверить сейчас» и показывает
итог уведомлением; сама панель открывается иконкой в сайдбаре. Не обещаем в UI обратное.

## Поверхности и состояния

### Статус-бар

| Состояние | Иконка/тон | Текст | Тултип |
|---|---|---|---|
| verified, mask, маршрут guarded | `check` / success | `guard` | `llm-guard: защищено · :8787` (счётчик маскирований — план) |
| verified, mode=audit | `warning` / warning | `guard: audit` | `только журнал, трафик НЕ маскируется` |
| foreign/unverified или режим не подтверждён | `warning` / warning | `guard: ?` | `порт занят без валидного .guard-token или режим не подтверждён` |
| guard down при включённой защите | `error` / danger | `guard: down` | `запросы не уйдут: fail-closed. Открыть панель` |
| защита выключена | `close` / neutral | `guard: off` | `запросы идут напрямую` |
| маршрут пропал / plist STALE | `warning` / warning | `guard: fix` | **план**: в v1 отдельного состояния нет, работает `guard: ?`/`guard: down` + findings панели |

Клик — команда `llm-guard.check`: короткий отчёт (порт, режим, маршрут, покрытие, что сделать) +
уведомление. Не чаще одного раза в 2 с.

### Панель (сайдбар, иконка-щит)

```
┌ llm-guard ─────────────────────────────── [● Защищено] ┐
│ :8787 · mask · v2.7.0 · config 3f2a91                   │
│                                                        │
│ Покрытие                                               │
│  Orca chat · DeepSeek API        ✓ защищено            │
│  Orca chat · DeepSeek Account    — не покрыто (скрыто) │
│    Account использует свой endpoint; выберите API-     │
│    модель или включите экспериментальное покрытие.     │
│  Терминальные агенты             ✓ Claude, Codex        │
│  Pi                              ✓ (pi-on) — план v2   │
│                                                        │
│ Маршрут Orca (профиль acp)                             │
│  llm-deepseek → http://127.0.0.1:8787                  │
│  применён 12:04 · действует в новых сессиях            │
│  [Переприменить]  Открытые сессии не изменятся.        │
│                                                        │
│ Активность (audit, без значений)                       │
│  12:05  anthropic  2 маскирования  API_KEY, AWS_KEY  200│
│  12:04  openai     0                                   200│
│  [Обновить] [Показать audit.jsonl]                     │
│                                                        │
│ [Проверить] [Переприменить] [Выключить]                │  # в v1 без «Перезапустить»
└────────────────────────────────────────────────────────┘
```

Пустое/первое состояние — не «ошибка», а onboarding: «llm-guard не настроен» → «Найти guard» →
«Включить защиту». Если `config.json` нет: одна кнопка «Скопировать команду `make setup`» (не
дублируем мастер настройки upstream'ов в плагине).

### Настройки (Settings → Plugins → llm-guard)

| Ключ | Тип | По умолчанию | Смысл |
|---|---|---|---|
| `enabled` | boolean | `false` | мастер-тумблер: патч + автозапуск + хук |
| `guardDir` | string | автопоиск | каталог пакета llm-guard |
| `port` | integer | `8787` | **не в v1**: порт берётся из `config.json`; поле — план фазы 6 |
| `autostart` | enum `launchd`/`reuse` | `launchd` | **не в v1**: autostart всегда launchd; режим `reuse` — план фазы 6 |
| `coverAgents` | boolean | `true` | env-инъекция терминальным агентам |
| `strictAgentLaunch` | boolean | `true` | guard недоступен → отклонить запуск агента |
| `hideAccountModels` | boolean | `false` | (фаза 6) спрятать незащищённые account-модели |

`mode` (mask/audit) плагин показывает, но не меняет в v1: это `config.json` guard и требует
рестарта. Кнопка «Перезапустить» — план фазы 6 (в v1 нет); при рестарте vault очищается.

### Команды в палитре

- `llm-guard.check` — «Проверить защиту»;
- `llm-guard.enable` / `llm-guard.disable` — включить/выключить (disable — с подтверждением в
  панели, не в команде);
- `llm-guard.repair` — переприменить managed-патч и autostart;
- `llm-guard.restart` — перезапустить guard (с предупреждением о vault); **не реализовано в v1**.

## Пользовательские сценарии

### Первый запуск

1. Пользователь ставит плагин (папка/каталог) и открывает панель.
2. Плагин сам находит `guardDir` (по `import.meta.url` для dev-папки, иначе — настройка), проверяет
   `config.json`, порт и наличие `.guard-token`.
3. «Включить защиту»: `orca-install install --json` → verified health → managed-патч → status bar
   зелёный → уведомление «Защита включена. Откройте новый чат» (открытые сессии патч не читают).
4. README/доке явно говорит про DeepSeek Account; панель v1 эту строку скрывает.

Терминала нет. Если чего-то не хватает — ровно одна проблема и одна кнопка, а не список советов.

### Guard упал во время работы

- Status bar краснеет в течение ~2 с (воркер опрашивает health; кэш не дольше 2 с).
- Новый запуск агента отклоняется с причиной `llm-guard недоступен; запрос не будет отправлен без
  маскирования. Панель llm-guard → Запустить/Починить, либо отключите плагин`.
- Одно уведомление на переход (не спамим). В панели — «Запустить» и лог.
- Чат Orca покажет ошибку прокси; в панели она уже объяснена.

### Orca обновился и стёр `acp`-патч

**План фазы 6.** Воркер будет следить за `~/.dsh/profiles/acp/cordis.patch.yml` (fs.watch +
проверка при старте). Пропал managed-блок при `enabled=true` → жёлтый `guard: fix`, уведомление,
«Починить». Автоповтор — только при отдельной настройке «Чинить автоматически» (в v1 её нет).
Сейчас есть ручная кнопка «Переприменить» и findings `route-direct`.

### Отключение

«Выключить защиту» → подтверждение с текстом «запросы пойдут напрямую, маскирования не будет» →
`orca-install uninstall` (bootout + удаление plist + managed-блок) → серый `guard: off` → уведомление.
Чужую строку `llm-deepseek` и чужие процессы не трогаем.

### DeepSeek Account

Сейчас — честное «не покрыто» и подсказка выбрать API-модель. Account-спайк в v1 не входит и
покрытие Account не делаем; предупреждение остаётся. Опция `hideAccountModels` (фаза 6) сможет
спрятать account-провайдера из пикера, чтобы нельзя было выбрать незащищённый маршрут по ошибке.

## Технические решения

### 1. Один источник правды — `orca-install status --json`

Плагин не переписывает YAML и не вызывает `launchctl` сам. Расширяем существующий
`scripts/orca-install.mjs`:

- `status --json` уже отдаёт `port`, `plist`, `profile.route`, `health`; добавляем
  `coverage`, `audit` (последние N записей: время/протокол/счётчики/статус, без значений) и
  `findings` с машинными кодами;
- `install|uninstall|status` используются как есть; добавляем `repair` (= `install` идемпотентно) и
  `--no-doctor` не нужно;
- (план) все ошибки — с кодом (`patch-conflict`, `port-busy`, `health-unverified`, `config-invalid`,
  `plist-stale`), чтобы плагин показывал рецепт, а не парсил текст. В v1 CLI отдаёт текст, плагин
  оборачивает его в `cli-failed`; машинные `findings` есть только у `status --json`.

Никаких секретов в JSON. Токен читается только для challenge-response и не печатается.

### 2. Managed-патч и каталог моделей

Оставляем текущий механизм (`src/orca.js`): маркеры `# llm-guard: orca start/end`, отказ при чужой
строке `llm-deepseek`. Улучшения:

- (план) **имена моделей** в `models` получают суффикс `· guard` (id не меняется), чтобы в пикере было
  видно, какая модель защищена; в v1 имена без суффикса;
- каталог обновляется тем же `orca-install`, поэтому не расходится с версией guard;
- (план) `status` сравнивает `configHash`/версию guard с тем, что записано в block, и показывает
  «каталог устарел»; в v1 такой проверки нет;
- при смене порта плагин делает `install` заново и предупреждает, что нужен новый чат.

### 3. Lifecycle: launchd остаётся в v1

Не переписываем автозапуск: `orca-install` уже умеет launchd + KeepAlive + rollback при неудачном
health. Плагин вызывает его и показывает состояние. Позже (фаза 6) — режим «guard как дочерний
процесс Orca» для Linux/Windows и для тех, кто не хочет login item. Это отдельное решение, не
блокирует UX.

### 4. Терминальные агенты: `agent.launch.before`

Хук с `"onError": "deny"` (fail-closed). Логика:

1. Если `enabled && coverAgents && strictAgentLaunch`.
2. Проверить, что хост локальный: `workspace.list` → `hostId` пустой/`local`, путь не
   `\\wsl.localhost\`, `\\wsl$\`, `//wsl.localhost/`; иначе — не трогать (SSH/VM вне guard).
3. Взять кэш verified health (обновляется воркером; в холостую — быстрый probe ≤300 мс).
4. Нездоров → `{ deny: "…" }`. Здоров → `next({ ...event, env: { ...event.env, ...vars } })`.

Маппинг (каждую переменную подтверждаем на живом агенте, а не по памяти):

| Агент | env | Маршрут guard |
|---|---|---|
| `claude` | `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `codex` | `OPENAI_BASE_URL` | `http://127.0.0.1:<port>/v1` |
| `qwen-code` | `OPENAI_BASE_URL` (сверить) | `/v1` |
| `pi` | не env, а `pi-routes apply` | `/r/<name>` |
| `dsh` в терминале | профиль, не env | как chat |

В v1 включаем только `claude` и `codex` (проверенные), остальные — по мере подтверждения. Для
неизвестного агента — pass, без ложного ощущения защиты (в панели он в «не покрыто»).

Важно: хук не должен ждать дольше 2 с. Проверку `workspace.list` и health делаем по кэшу; в
холодном старте — один короткий probe, иначе deny.

### 5. DeepSeek Account: спайк на полное покрытие (вне v1)

В DSH 0.2.3-alpha.2 (исторический спайк; в v1 Account не входит) нашлись точки, которых не было в исходном плане:

- `@deepseek-ai/dsh-llm-deepseek-account` принимает `baseURL` (общий `deepSeekConfigFields`);
- сервис `dsh-deepseek-account` принимает `inferenceOrigin` (по умолчанию
  `https://api.deepseek.com`);
- `resolveToken(url)` отдаёт account-токен только если `new URL(url).origin === inferenceOrigin`;
- каталог account-моделей берётся из `GET <origin baseURL>/models` (`modelListingURL`), а не из
  статического `models` (в account-провайдере `models` запрещён).

Гипотеза: можно покрыть и Account, не меняя код DSH:

```yaml
# managed-блок, экспериментально
- id: llm-deepseek-account
  config:
    baseURL: http://127.0.0.1:8787/r/deepseek/anthropic
- id: deepseek-account          # точный id сервиса уточнить в профиле
  config:
    inferenceOrigin: http://127.0.0.1:8787
```

Плюс в guard:

```json
"routes": {
  "deepseek": { "protocol": "anthropic", "baseURL": "https://api.deepseek.com" }
}
```

и проксирование `GET /models` (account смотрит в корень origin, а не в `/r/...`) на
`https://api.deepseek.com/models`.

Исторический спайк (0.5–1 день, вне v1) с критерием: `orca agent models --agent dsh` показывает account-модели,
account-чат отвечает, audit содержит egress, `ACCOUNT_SIGN_IN_REQUIRED` нет. Если токен не
отпускается или ломается sign-in — откат, остаётся UX-предупреждение. Это самый большой возможный
выигрыш: исчезает главный кейс «выбрал не ту модель и утёк секрет».

## Фазы

| Фаза | Что | Дни | Приёмка |
|---|---|---|---|
| 0 | Спайк: hook `agent.launch.before` для claude/codex; Account-гипотеза; чтение `.guard-token` воркером | 1 | hook и proof покрыты unit-тестами; account-спайк не входит в v1 |
| 1 | `orca-install status --json` v2: coverage/audit/findings/коды ошибок; `repair`; тесты | 1–2 | сделано: `make test` — 395/395 (снимок 2026-12-08; не текущий счётчик) |
| 2 | Каркас плагина: manifest, воркер, settings, статус-бар, notifications, enable/disable через installer | 2–3 | сделано: `validate`/`check`/`test`; тумблер и панель проверены в живой Orca (2026-12-08) |
| 3 | Панель: покрытие, маршрут, аудит, действия, onboarding; иконка-щит | 2–3 | панель и 4 сценария `check` готовы; `hideAccountModels` — фаза 6 |
| 4 | Хук терминальных агентов: claude/codex, local-only, fail-closed, тесты `mountWorker` | 2 | тесты: env, deny, WSL-pass, неизвестный агент; живой egress ещё нет |
| 5 | Account: **снято по решению пользователя** (используется только DeepSeek API); в UI строка Account не показывается | — | — |
| 6 | Доводка: self-healing патча, `hideAccountModels`, Linux/Windows; документация/CHANGELOG уже обновлены | 2 | `make test`, `make doctor` без error; живой E2E |

Итого ~10–14 дней. Фазы 1–2 можно вести параллельно с 0, если спайк не блокирует API.

## Изменяемые файлы

Новые:

- `orca-plugin/orca-plugin.json` — manifest (`trusted-worker`, `engines.orca >=1.4.248`);
- `orca-plugin/src/worker.ts` — lifecycle, settings, status bar, hooks;
- `orca-plugin/src/panel.tsx` — components-панель;
- `orca-plugin/src/protocol.ts` — типизированные requests/events;
- `orca-plugin/src/worker.test.ts` и `orca-plugin/src/panel.test.tsx` — `orca plugin test`;
- `docs/orca-ux-plan.md` — этот план.

Правки:

- `scripts/orca-install.mjs` — `status --json` v2, `repair`, коды ошибок;
- `src/orca.js` — суффикс моделей (account-патч в v1 не используется);
- `scripts/doctor.mjs` — учитывать плагин (не требовать launchd, если выбран `reuse`), находить
  расхождение статус-бара и факта;
- `Makefile` — `orca-plugin-check`, `orca-plugin-dev` (отдельной install-цели нет);
- `README.md`, `INSTALL.md`, `docs/operations.md`, `docs/security.md`, `docs/testing.md`,
  `docs/orca-integration.md`, `CHANGELOG.md`.

## Контракт `status --json` (эскиз)

```json
{
  "port": 8787,
  "health": { "state": "verified", "mode": "mask", "version": "2.7.0", "configHash": "3f2a91" },
  "profile": { "name": "acp", "path": "…", "route": "guarded", "baseURL": "http://127.0.0.1:8787", "managed": true },
  "autostart": { "kind": "launchd", "loaded": true, "stale": false },
  "coverage": { "dshApi": true, "dshAccount": false, "agents": ["claude", "codex"], "pi": true },
  "audit": { "path": "…", "recent": [{ "at": "12:05", "route": "anthropic", "masked": 2, "types": ["API_KEY", "AWS_KEY"], "status": 200 }] },
  "findings": [{ "code": "account-uncovered", "severity": "warn", "remedy": "…" }]
}
```

`state`: `verified | down | foreign | unverified`. Токен и значения секретов не попадают в JSON
никогда.

## Риски и как снижаем

- **Хук с `onError: deny` — единая точка отказа.** Падение плагина блокирует запуск агентов.
  Снижаем: минимум логики в хуке, кэш, тесты, явная кнопка «Отключить плагин» в Settings. Это
  осознанный выбор в пользу fail-closed; альтернатива (pass) — тихая утечка.
- **2 секунды на хук.** Никаких сетевых вызовов, кроме localhost-probe ≤300 мс; `workspace.list`
  только при холодном старте.
- **Orca может менять plugin API.** `engines.orca` + `pluginApi: 1`; проверка `host.has` для новых
  методов; панель и статус-бар не зависят от приватных API.
- **Account-спайк может провалиться.** Тогда явное предупреждение + `hideAccountModels`, без
  ложных обещаний.
- **Статический каталог моделей устаревает.** Каталог пишет `orca-install`; `status` сверяет с
  версией guard, панель показывает «обновить».
- **Рестарт guard очищает vault.** Кнопка рестарта предупреждает; в тексте — «старые placeholder'ы
  в открытых сессиях не восстановятся, начните новый чат».
- **Правка `acp` затрагивает все DSH-сессии профиля.** Это уже так; плагин показывает «действует в
  новых сессиях» и не обещает мгновенного эффекта.
- **Несколько хостов/WSL/SSH.** v1 — только локальный Orca; остальные — «не покрыто» в таблице.
- **Одобрение плагина.** `trusted-worker` требует approve; в описании честно перечисляем доступ
  (файлы профиля Orca, запуск процесса guard). Без этого плагин не устанавливается.

## Вне scope

- Fallback на прямой запрос (запрещён политикой).
- Редактор `config.json`/upstream'ов внутри Orca (дублирует `make setup`).
- Публикация в каталог Orca в v1 (сначала папка/репозиторий; публикация — отдельный шаг с GitHub
  identity).
- WSL/SSH/paired Orca.
- Маскирование `/v1/tools/*` (passthrough в guard).
- Полный автозапуск на Linux/Windows (фаза 6 отдельно).

## Проверка готовности

```sh
make test                  # ядро + Pi + Orca-адаптер
make orca-plugin-check     # 22 теста Orca-плагина (отдельно)
make doctor                # без severity=error
make orca-status           # plist/profile/health
orca plugin validate orca-plugin --json
orca plugin check orca-plugin --json
orca plugin shot <key> --panel llm-guard   # глазами проверить состояния
```

Живой E2E:

1. Выключить плагин → `guard: off`, чат работает напрямую.
2. Включить → новый чат Orca (модель «DeepSeek API») → `audit.jsonl`: `masked>0`, ответ с
   восстановленным токеном.
3. Остановить guard при включённом плагине → статус-бар красный, запуск Claude/Codex отклонён с
   причиной; чат Orca падает fail-closed.
4. `make orca-off` руками стереть managed-блок → панель показывает finding `route-direct` → «Переприменить» возвращает блок (`guard: fix` — план фазы 6).
5. Account-чат — вне v1: идёт напрямую, egress-записей в audit нет (ожидаемо).

## Решения по открытым вопросам (v1)

1. Плагин живёт в этом репозитории (`orca-plugin/`), не в отдельном репо; `local`-папка — для dev.
2. Отдельный режим «guard как дочерний процесс Orca» в v1 не нужен: autostart остаётся через launchd;
   Linux/Windows — фаза 6.
3. Account-модели по умолчанию не прячем: DeepSeek Account не входит в v1, `hideAccountModels` — фаза 6.
4. Тексты статусов и панели в v1 русские; i18n — позже.
