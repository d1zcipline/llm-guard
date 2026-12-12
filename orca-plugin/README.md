# llm-guard для Orca

Orca-плагин: статус-бар, панель покрытия и защита терминальных агентов. Сам прокси остаётся в
репозитории llm-guard; плагин вызывает `scripts/orca-install.mjs` и проверяет health по loopback,
поэтому не расходится с `make doctor` и `make test`.

## Что показывает

- **Статус-бар**: `guard` (verified), `guard: audit`, `guard: ?` (foreign/unverified или режим
  не подтверждён), `guard: down`, `guard: off`. Зелёный только после challenge-response по
  `.guard-token`, а не просто «порт открыт».
- **Панель**: покрытие (DeepSeek API, терминальные агенты), managed-маршрут
  `llm-deepseek`, последние записи audit (типы/счётчики, без значений), ошибки с рецептами.
  Строка DeepSeek Account в панели скрыта: этот маршрут не покрыт.
- **Тумблер**: включает/выключает launchd-джобу и managed-блок `acp`-профиля. Открытые чаты
  маршрут не перечитывают — нужен новый чат.
- **Хук `agent.launch.before`**: подставляет `ANTHROPIC_BASE_URL` (Claude Code) и
  `OPENAI_BASE_URL` (Codex) только для подтверждённого локального workspace. Если guard не
  подтверждён, работает в `audit`-режиме или workspace неизвестен, при
  `strictAgentLaunch=true` (по умолчанию) запуск отклоняется; при `false` запуск разрешается
  без env (fail-open). Ошибка самого хука отклоняет запуск (`onError: "deny"`).

## Чего не делает

- **DeepSeek Account не покрыт**: account-провайдер использует свой endpoint. В панели эта строка
  скрыта, чтобы не путать; для работы с секретами выбирайте модель DeepSeek API.
- Не трогает WSL, SSH и удалённые хосты: loopback-guard там недоступен.
- Не хукает восстановление сохранённой сессии (Orca не вызывает `agent.launch.before` при resume).
- Не сканирует `/v1/tools/*` (passthrough в guard).
- Не является границей против adversarial-агента: это защита от случайной утечки.

## Установка

Плагин живёт в подкаталоге `orca-plugin/` репозитория llm-guard. Папка плагина должна указывать на
корень llm-guard:

```sh
make orca-plugin-dev      # orca plugin dev load ./orca-plugin, для разработки
# или
orca plugin install ./orca-plugin
```

`trusted-worker` требует подтверждения доступа: плагин запускает процесс guard, читает
`.guard-token` для проверки health и меняет `~/.dsh/profiles/acp/cordis.patch.yml`. Orca покажет
список доступов перед включением. После установки откройте панель **llm-guard** в сайдбаре.

В Settings → Plugins → llm-guard:

- `Защищать Orca` — главный тумблер;
- `Каталог llm-guard` — если плагин установлен не из этого репозитория;
- `Защищать терминальных агентов` — env-инъекция Claude/Codex;
- `Не запускать агентов без guard` — fail-closed при недоступном guard.

Если `config.json` ещё нет, выполните `make setup` в каталоге llm-guard (плагин не дублирует
мастер upstream'ов). `guardDir` — только доверенный checkout: плагин запускает его
`scripts/orca-install.mjs` с правами пользователя.

## Разработка

```sh
orca plugin validate orca-plugin
orca plugin test orca-plugin
orca plugin check orca-plugin
orca plugin dev watch orca-plugin
```

`src/protocol.ts` — контракт панели и воркера; `src/worker.ts` — lifecycle/health/hook;
`src/panel.tsx` — components-панель; `src/fixture.ts` — состояния для тестов и `check`.
