# План: Orca как поддерживаемое приложение

Статус: v1 реализован (2026-12-08), включая Orca-плагин. В v1 входят launchd/`acp`-патч, DeepSeek API, плагин со статус-баром/панелью/тумблером и hook Claude/Codex для локального workspace. Вне v1: DeepSeek Account, Qwen, WSL/SSH/VM, self-healing и Linux/Windows. Владелец: llm-guard.
Исторический UX-план и границы v1 — [orca-ux-plan.md](orca-ux-plan.md); текущее состояние интеграции — этот документ.

2026-12-08: в ветке `feat/orca-ux-plugin` добавлен `orca-plugin/` — статус-бар, панель покрытия, тумблер и хук `agent.launch.before` для Claude/Codex; `orca-install status --json` расширен (`state`/`coverage`/`audit`/`findings`). Плагин установлен в Orca (`local.llm-guard`) и проверен: health verified, статус-бар `guard`, панель, audit, env хука. DeepSeek Account по решению пользователя не покрывается и в панели не показывается; self-healing ещё нет. Это состояние вошло в v1; отдельного этапа «Фаза 5» больше нет.

## Цель

Orca запускает агентов (DSH, Pi, Qwen Code, Claude/Codex в терминале), но не является LLM-клиентом. Нужно, чтобы трафик Orca-агентов, который можно перехватить, шёл через llm-guard, а прокси поднимался автоматически.

Фоллбэк на прямой запрос **не делаем**: при недоступном guard защищённые запросы падают (fail-closed). Тихое переключение на direct = утечка секретов без предупреждения.

## Факты, на которых стоит план

- Orca задаёт `DSH_HOME=~/.dsh`, `DSH_PROFILE=acp`, `DSH_PROFILE_DIR=~/.dsh/profiles/acp`.
- В `~/.dsh/profiles/acp` пустые `package.json` и `cordis.patch.yml`; `llm-guard` из профиля `desktop` не подхватывается.
- `orca agent models --agent dsh` отдаёт провайдера в id модели:
  - `["deepseek-official", ...]` — DeepSeek API;
  - `["deepseek-account", ...]` — DeepSeek Account.
- `DEEPSEEK_BASE_URL` в `~/.dsh/.env` двигает **и API, и account** маршрут. С ним API-чат идёт через guard, но DeepSeek Account перестаёт отвечать (проверено: без переменной `ACCOUNT_NO_ENV` отвечает, с ней — молча `done` без ответа). Поэтому переменная не используется.
- Managed-патч `~/.dsh/profiles/acp/cordis.patch.yml` со строкой `llm-deepseek.baseURL` затрагивает только API-маршрут: account продолжает работать напрямую (проверено).
- DSH запрашивает официальный model listing только при origin `baseURL`, равном `https://api.deepseek.com`. С локальным guard-URL listing выключается, и без явного `models` Orca показывает один `deepseek-v4-flash`. Поэтому managed-блок содержит статический каталог: `deepseek-flash`, `deepseek-v4-pro`, `deepseek-v4-flash`.

## Покрытие

| Поверхность | Покрывается | Механизм |
|---|---|---|
| Orca DSH chat, модель DeepSeek API (`deepseek-official`) | да | `llm-deepseek.baseURL` в `acp`-патче |
| Orca DSH chat, модель DeepSeek Account (`deepseek-account`) | **нет** | account endpoint/токен; патч его не трогает |
| Orca Pi | да, если включён `make pi-on` | существующий Pi-механизм (`~/.pi/agent/models.json`) |
| Orca Claude/Codex в терминале (локальный workspace) | да | hook `agent.launch.before` через Orca-плагин |
| Orca Qwen Code в терминале | **нет** (v1) | hook покрывает только Claude/Codex; Qwen не проверен |
| Linux/Windows | **нет** | v1 — macOS/launchd; systemd/Windows — позже |
| WSL/SSH/paired Orca/VM | нет | guard слушает только loopback |

## Архитектура

```
Orca DSH chat (deepseek-official)
  └─ DSH acp: llm-deepseek.baseURL=http://127.0.0.1:8787
       └─ llm-guard :8787 ──> upstream провайдера

Orca DSH chat (deepseek-account)
  └─ DSH account route ──────────────────> напрямую (не маскируется)

launchd (KeepAlive) ── держит llm-guard запущенным
```

Почему автозапуск через launchd, а не lifecycle плагина:

- автозапуск при логине раньше Orca, переживает рестарт Orca;
- `KeepAlive` поднимает упавший прокси;
- нет orphan-процессов и ленивого старта worker'а плагина;
- Orca-плагин управляет включением и показывает состояние, но не держит процесс; иначе guard зависел бы от worker'а Orca.

## Фаза 0. Spike (0.5 дня) — выполнено 2026-12-08

- [x] Поднять guard: `make start`.
- [x] Проверить `DEEPSEEK_BASE_URL` в `~/.dsh/.env`: API-чат идёт через guard (`audit.jsonl`: `dir:"req"`, затем `dir:"egress", route:"anthropic", upstreamStatus:200`).
- [x] Проверить с той же переменной DeepSeek Account: ответа нет (state `done`, `lastAssistantMessage:null`), audit не растёт. Без переменной тот же чат отвечает `ACCOUNT_NO_ENV`.
- [x] Проверить managed-патч `acp` (`- id: llm-deepseek` / `config.baseURL`): API-чат маскируется, Account отвечает `ACCOUNT_PATCH_OK`, audit не растёт.
- [x] Обнаружено: после смены `baseURL` пикер Orca показывает только `deepseek-v4-flash`, потому что официальный listing отключён (origin не `api.deepseek.com`). Добавление статического `models` вернуло V4.1 Flash / V4 Pro / V4 Flash.
- [x] Проверено напрямую через ACP: `dsh --profile acp` + `session/new` отдаёт `configOptions.model` с 3 API-моделями и 2 account-моделями. Это то, что читает пикер Orca в новой сессии.
- [x] Живая проверка mask/restore: API-чат с `AKIAIOSFODNN7EXAMPLE` → audit `detections`, `masked`, ответ содержит исходный токен.

Вывод: `.env` не годится, профильный патч `llm-deepseek` — точка перехвата. Патч профиля `desktop` не используется.

## Фаза 1. Автозапуск и маршрут (1 день) — выполнено

- [x] `scripts/orca-install.mjs` с подкомандами `install|uninstall|status|repair`:
  - [x] `--config`, `--dry-run`, `--port`, `--dsh-home`, `--profile`, `--plist`, `--json`; откат — подкоманда `uninstall`.
  - [x] Проверяет `config.json` и наличие `~/.dsh/profiles/acp`.
  - [x] Пишет `~/Library/LaunchAgents/dev.llm-guard.proxy.plist` (`RunAtLoad`, `KeepAlive{SuccessfulExit:false}`, `ThrottleInterval 5`, `WorkingDirectory` — каталог пакета, лог `~/Library/Logs/llm-guard.log` 0600); `--port` попадает в `ProgramArguments`, иначе сервер слушал бы `config.port`, а профиль указывал на другой порт.
  - [x] Проверяет `config.json`/порт до bootstrap (занятый порт или `port: 0` — отказ, чтобы `KeepAlive` не зациклился на `EADDRINUSE`), `launchctl bootstrap gui/$UID`; `kickstart` только при bootstrap/reload.
  - [x] Профиль пишется **только после verified health**; неудачный bootstrap/health откатывает plist и оставляет профиль без fail-closed маршрута. `status` показывает `STALE`, если `ProgramArguments` в plist не совпадает с текущим `src/server.js`.
  - [x] Вставляет managed-блок `# llm-guard: orca start/end` с `llm-deepseek.baseURL` и статическим `models` в `acp`-патч: заменяет `[]`, сохраняет чужие строки, отказывается при уже существующей строке `llm-deepseek`.
  - [x] `uninstall` удаляет только managed-блок; если строк не осталось — возвращает `[]`; вручную запущенный guard не убивается.
  - [x] `waitForHealth` перечитывает токен на каждой попытке (первый старт создаёт `.guard-token`); quoted `- id: "llm-deepseek"` и `baseURL: ... # comment` распознаются.
- [x] Makefile: `orca-install`, `orca-on`, `orca-off`, `orca-status`, `orca-plugin-check`, `orca-plugin-dev`.

Приёмка (выполнено): `make orca-install` → `make orca-status` → `make orca-off` (патч снова `[]`) → `make orca-install`.

## Фаза 2. Диагностика (1 день) — выполнено

- [x] `scripts/doctor.mjs`: `dshRoutes()` сканирует `$DSH_HOME/profiles/*/cordis.patch.yml` (по умолчанию `~/.dsh`), показывает `dsh:acp guarded` и `dsh:acp direct` (для guarded baseURL — сконструированный `http://127.0.0.1:<port>`, для direct — фактический URL).
- [x] Launchd: если `dsh:acp` guarded, проверяются plist и `launchctl print`; `warn orca-autostart-missing` — только когда маршрут guarded, а plist отсутствует/не загружен (при не-guarded маршруте этой находки нет). `--no-dsh` отключает скан.
- [ ] Отдельная info-находка про DeepSeek Account не добавлялась: выбранную в Orca модель из патча/launchd не определить, предупреждение живёт в документации.
- [x] Doctor read-only, значения секретов и токен не печатает.

Приёмка (выполнено): `make doctor` → `route: dsh:acp guarded`, `findings: none`.

## Фаза 3. Документация и упаковка (0.5 дня) — выполнено

- [x] README: раздел Orca, команды, тест-каунт; отдельно «DeepSeek API — да, DeepSeek Account — нет».
- [x] INSTALL.md: раздел Orca (`make orca-install`, выбор модели, откат).
- [x] `docs/operations.md`: launchd, `acp`-патч, порт, границы, откат.
- [x] `docs/security.md`: fail-closed без фоллбэка; account-маршрут вне защиты; managed-блок и отказ от `.env`.
- [x] `docs/skill-setup.md`: шаг для Orca.
- [x] CHANGELOG.

## Фаза 4. Тесты (1 день) — выполнено

- [x] Юнит: managed-блок (замена `[]`, append, конфликт, идемпотентность, remove с `[]`) — `test/orca.test.js`.
- [x] Юнит: plist (XML-экранирование путей, абсолютный node, `KeepAlive`) — `test/orca.test.js`.
- [x] Тест: `doctor` видит `dsh:acp guarded`; прямой baseURL — `direct` + `unprotected` — `test/doctor.test.js`.
- [x] Тесты не вызывают `launchctl` напрямую; `doctor`-тест на macOS может дернуть `launchctl print`, если у разработчика установлен реальный plist (на чистой машине — нет).
- [ ] Полного E2E install/uninstall нет (`install` пишет launchd/plist и требует macOS): откат проверен вручную (`install` → `uninstall` → `install`); есть тест отказа `install` при account-`baseURL` (`test/orca.test.js`), чистые `setProfilePatch`/`removeProfilePatch` покрыты.
- [x] `make test` — 395/395 pass (снимок 2026-12-08, после UX-ветки; текущий счётчик может отличаться).

## Изменяемые файлы

Новые:

- `src/orca.js` — managed-патч `acp`, `profileRoute`, plist.
- `scripts/orca-install.mjs` — `install|uninstall|status|repair`.
- `test/orca.test.js`
- `docs/orca-integration.md` (этот план)

Правки:

- `Makefile`
- `scripts/doctor.mjs`
- `test/doctor.test.js`
- `README.md`, `INSTALL.md`, `CHANGELOG.md`
- `docs/operations.md`, `docs/security.md`, `docs/skill-setup.md`, `docs/testing.md`

## Проверка готовности

```sh
make test
make doctor          # нет severity=error
make orca-status     # plist loaded/STALE, acp patch guarded, guard verified (порт — из plist/профиля)
make canary          # без ключей, оба протокола
```

Живой E2E:

- Orca DSH-чат, модель **DeepSeek API** → запрос → `audit.jsonl` содержит egress-запись, `masked>0`, ответ с восстановленным токеном;
- Orca DSH-чат, модель **DeepSeek Account** → отвечает, egress-записей нет (ожидаемо, задокументировано).

## Риски

- **DeepSeek Account не маскируется.** Кодом не исправляется: account-маршрут использует свои endpoint/токен. Решение — использовать DeepSeek API при работе с секретами; предупреждение в доках.
- **Guard упал → API-чат падает.** Fail-closed by design; launchd `KeepAlive` сокращает окно. Фоллбэка нет по решению.
- **Профиль `acp` общий с другими DSH-сессиями.** Патч затрагивает `llm-deepseek` во всех сессиях этого профиля; `desktop` не затронут.
- **Orca может перезаписать `acp`-патч при обновлении/пересоздании профиля.** Doctor покажет исчезновение `dsh:acp guarded`; повторить `make orca-install`.
- **Статический `models` не обновляется сам.** Новые модели DeepSeek не появятся в пикере, пока не обновить managed-блок (или не вернуть официальный listing, что снимает перехват). Список можно расширить вручную.
- **Effort-опции Orca берёт из live-каталога модели.** У модели, которая ещё ни разу не была выбрана/дефолтной, `efforts` пуст, и пикер не показывает Off/Low/High/Max. После одной сессии с моделью варианты сохраняются в каталоге Orca; это проверено для V4.1 Flash / V4 Pro / V4 Flash.
- **Чужая строка `llm-deepseek` в патче.** Installer отказывается, чтобы не создавать дубль; нужно свести вручную.
- **Правка патча не влияет на открытые сессии.** Нужен новый чат.
- **Переезд репозитория/node ломает plist.** `orca-install` перезаписывает plist; `orca-status` проверяет путь к `src/server.js` и покажет `STALE` при переезде, но смену node не видит.
- **macOS-only.** Linux (systemd user unit) и Windows — отдельная задача.

## Вне scope v1

- Фоллбэк на прямой запрос (отменён).
- DeepSeek Account, Qwen Code, WSL/SSH/paired Orca/VM, self-healing и Linux/Windows.
- `DEEPSEEK_BASE_URL` в `~/.dsh/.env` — отказ от него: ломает DeepSeek Account.
- Маскирование `/v1/tools/*` (passthrough).

## Orca-плагин (входит в v1)

Orca-плагин `llm-guard` (manifest id; при локальной установке — `local.llm-guard`): `trusted-worker`, статус-бар (`guard`, `guard: audit`, `guard: ?`, `guard: down`, `guard: off`), панель покрытия, тумблер и hook `agent.launch.before` для Claude/Codex в локальном workspace. DeepSeek Account, Qwen и WSL/SSH/VM не покрыты; self-healing и Linux/Windows не входят в v1. Для Claude/Codex env подставляется только подтверждённому локальному workspace. При `strictAgentLaunch=true` (по умолчанию) недоступный guard, audit-режим или неизвестный workspace отклоняют запуск; при `false` запуск разрешается без env (fail-open). Ошибка хука отклоняет запуск (`onError: "deny"`), статус-бар показывает `guard: down`.
