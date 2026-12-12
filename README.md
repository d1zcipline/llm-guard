# llm-guard — локальный LLM-прокси с маскированием секретов

Reverse-proxy между DSH/Pi/Orca (или любым OpenAI/Anthropic-клиентом) и провайдером: детектит секреты/PII в исходящих запросах, заменяет их placeholder'ами `[[GUARD_TYPE_8-16hex]]` и восстанавливает реальные значения в ответах, включая SSE-стриминг и аргументы tool-call. Реальные креды не уходят провайдеру; инструменты агента получают реальные значения. Это защита от случайной утечки, не строгая граница от adversarial-агента.

Node ≥ 22, ESM. Прокси zero-dep (node builtins); единственная зависимость — `@deepseek-ai/schemastery` для Config-схемы DSH-бандла (ADR `docs/adr-config-schema.md`). DSH-бандл: `index.js` + `client.js` + `cordis.patch.yml`; версия DSH не ограничена (см. «Совместимость с DSH»). `locale/{en,ru}.json` — название/описание плагина в UI DSH, `icon.svg` — иконка.

## Документация
Единый источник правды по каждой теме — профильный док; README только вводит в проект.
- [AGENTS.md](AGENTS.md) — контракт агента.
- [docs/architecture.md](docs/architecture.md) — поток данных, маршруты и коды ответов, детект, placeholder/vault-механика, SSE, покрытие полей.
- [docs/operations.md](docs/operations.md) — запуск/остановка, полный справочник config, reuse ручного экземпляра, audit, интеграция DSH, Orca.
- [docs/orca-integration.md](docs/orca-integration.md) — Orca: launchd, патч `acp`-профиля, account-маршрут, границы.
- [docs/orca-ux-plan.md](docs/orca-ux-plan.md) — план UX-интеграции: Orca-плагин, статус-бар, панель, покрытие.
- [docs/security.md](docs/security.md) — модель угроз, границы защиты, vault trade-off, аутентификация reuse, остаточные риски.
- [docs/testing.md](docs/testing.md) — карта тестов, canary, правило regression.
- [INSTALL.md](INSTALL.md) — короткий путь установки для DSH и Pi.
- [docs/DETAIL.md](docs/DETAIL.md) — feature-картинка страницы бандла в DSH (русская версия: [docs/DETAIL.ru.md](docs/DETAIL.ru.md)).
- [commands/](commands/) — процедуры с критерием приёмки: add-rule, canary-run, review-diff.
- [docs/skill-setup.md](docs/skill-setup.md) — skill `llm-guard-setup` для агента; инструмент `llm_guard` (status/doctor/init-config/apply-overrides/remove-overrides).
- [CHANGELOG.md](CHANGELOG.md) — история релизов (Keep a Changelog, SemVer).

## Совместимость с DSH
`package.json` не объявляет `engines.dsh` и `@deepseek-ai` peerDependencies: DSH грузит бандл на любой версии, отказа `incompatible-version` больше нет. Интеграция best-effort: `src/dsh-compat.js` оборачивает `tools`/`skills`/`configEditor`. Если `tools`/`skills` отсутствуют или их API сломался, регистрация становится no-op с причиной и warning'ом, активация не падает; `configEditor` опционален — без него `apply-overrides`/`remove-overrides` возвращают понятную ошибку, а прокси и остальная интеграция работают. Итоговая строка `llm-guard: dsh integration=full|degraded: ...` называет причины. Прокси-ядро и страница настроек от этих сервисов не зависят.

После обновления DSH:
1. `make dsh-check` — манифест (нет `engines.dsh`/peerDependencies), `@deepseek-ai/schemastery`, поверхности бандла, `baseURL` и account-`baseURL` в `~/.dsh/profiles/*/cordis.patch.yml`; `--json` для машинного разбора. Exit 1 на `engines.dsh`/peerDependencies, нерезолвящемся `schemastery`, `baseURL` на account-строке и нечитаемом `package.json`; exit 2 на неизвестный флаг. Account-строка определяется по id, содержащему `account`.
2. `make doctor` — guard, маршруты, `protected` и находки. Если обновление DSH сбросило профиль, верните Base URL или выполните `llm_guard action=apply-overrides` (только по явной просьбе).
3. DeepSeek Account идёт напрямую и не маскируется: override его строки не ставится (`isAccountRoute`), `DEEPSEEK_BASE_URL` запрещён — он двигает и account-маршрут.

## Быстрый старт
Режимы (DSH-плагин, Orca, Pi, ручной запуск) могут сочетаться; прокси один на порт.

### DSH-плагин — пошагово
1. **Конфиг:** из каталога пакета `make setup` (валидирует и пишет `config.json`, старый сохраняет в backup) или `cp config.example.json config.json`; оставьте дефолтные `upstreams.*.baseURL` или укажите свой шлюз (и `secretFiles` при необходимости). Без `config.json` плагин не активируется — сначала создайте файл, потом включайте.
2. **Установка:** Plugins → Add plugin → локальная директория пакета (или `plugin_manager install_bundle`). DSH сам пишет профиль; профильные файлы руками не редактируйте. Тумблер — в Plugins.
3. **Маршруты:** Settings → Models → провайдер → Edit → Advanced settings → Base URL (ru: Настройки → Модели → … → Дополнительные настройки → Базовый URL): Anthropic-протокол → `http://127.0.0.1:8787`, OpenAI-совместимый → `http://127.0.0.1:8787/v1` (api `openai-completions`). DSH сам пишет это в patch профиля (строки `llm-deepseek` и `llm-pi-ai`) — профильные файлы руками не редактируйте. Ключи DSH подставляет сам, прокси пробрасывает их upstream. OAuth-маршруты (аккаунт-провайдеры) через прокси не идут.
4. **Проверка:** `make doctor` — один диагноз (конфиг, health, маршруты, находки с рецептами); `make canary` — доказывает маскирование и restore на обоих протоколах без ключей; `make health` — только «прокси жив». Живой canary через реального провайдера — `commands/canary-run.md`. На странице плагина есть поле порта (вводится вручную, по умолчанию 8787 — сверьте с `config.port`) и кнопки «Скопировать Base URL» для обоих протоколов.

После успешной активации (когда `config.json` уже есть) агенту в новой сессии доступны инструмент `llm_guard` (status/doctor/init-config/apply-overrides/remove-overrides) и skill `llm-guard-setup` — настройка без чтения исходников; override маршрутов автоматизируется только по явной просьбе. Прокси, запущенный плагином, поднимается вместе с DSH и гасится при выгрузке; переиспользованный ручной экземпляр не гасится, а только проверяется watchdog; reuse возможен только после challenge-response аутентификации (`docs/security.md`). Выключенный плагин + оставленный baseURL-override = запросы падают (fail-closed) — держите ручной экземпляр или уберите override. Смена config.json требует рестарта прокси (vault очищается, старые placeholder'ы не восстановятся). Защита best-effort: passthrough-маршруты (`/v1/files*`, `/v1/tools/*`), кодированные и семантические секреты не сканируются — границы в `docs/security.md`. Подробности — `docs/operations.md`. Fallback: убрать override у маршрута → он снова прямой; переключение модели в пикере — мгновенно.

### Orca (DSH-чат)
Orca запускает DSH с профилем `acp`; `make orca-install` пишет launchd-джобу (guard поднимается при логине и перезапускается после падения) и managed-блок в `~/.dsh/profiles/acp/cordis.patch.yml`, который переводит на прокси только строку `llm-deepseek` (DeepSeek API). `DEEPSEEK_BASE_URL` не используется: он двигает и account-маршрут и ломает DeepSeek Account.
```sh
make orca-install
make orca-status     # plist loaded, acp patch guarded, guard verified
make orca-plugin-check # validate + test Orca-плагина (панель, статус-бар, hook)
make orca-off
```
Managed-блок также задаёт статический `models` (DeepSeek V4.1 Flash / V4 Pro / V4 Flash): при `baseURL` не на официальном origin DSH отключает официальный model listing, и без списка в пикере Orca остаётся только `deepseek-v4-flash`. После установки откройте новую сессию — открытые сессии патч не перечитывают.
Покрыт только маршрут **DeepSeek API** (`deepseek-official`): в пикере Orca это модели «DeepSeek API». **DeepSeek Account** (`deepseek-account`) идёт на account-эндпоинты напрямую и не маскируется — для работы с секретами выбирайте API-модель. Фоллбэка нет: если guard не запущен, защищённые запросы падают (fail-closed), а не уходят в обход. Детали — `docs/operations.md` §Orca.

Опциональный UI-слой — `orca-plugin/` (статус-бар, панель покрытия, тумблер и защита Claude/Codex через `agent.launch.before`). Установка: `make orca-plugin-dev` (dev) или `orca plugin install ./orca-plugin`; проверка — `make orca-plugin-check`.

### Вручную (Rex/любой терминал)
`cp config.example.json config.json`, задайте свои `upstreams.*.baseURL`, затем:
```
make setup            # интерактивно; флаги: make setup ARGS="--yes --port 9000"
make start            # слушает 127.0.0.1:8787 (config.port), foreground; остановить — Ctrl+C
make health           # проверка (при другом port: make health PORT=8788)
make doctor           # конфиг + health + маршруты DSH/Pi/Orca + находки с рецептами
make canary           # маскирование/restore на обоих протоколах без ключей
make orca-install     # launchd + патч acp-профиля для Orca; orca-status / orca-off
make test             # ядро + Pi-extension + Orca-адаптер (test/orca.test.js); UI-плагин — отдельно; make quick — быстрая юнит-петля
make orca-plugin-check # Orca-плагин: validate + test (нужен orca CLI)
make clean            # сносит test/.tmp (per-run конфиги и mock-логи прогонов)
```
Ручной экземпляр переживает перезапуск DSH и должен работать во время защищённых сессий.

## config.json — минимум
Шаблон — `config.example.json`; локальный `config.json` в .gitignore. Конфиг читается один раз при старте: правка требует перезапуска прокси (он очищает vault); невалидный конфиг → ошибка старта.
- `port` (8787), `mode` — `mask` (по умолчанию, fail-closed) | `audit` (только лог, трафик не меняется).
- `upstreams.openai/anthropic.baseURL` — реальные endpoint'ы; `upstreams.tools.baseURL` — обязателен для `/v1/tools/*` (без него 403).
- `secretFiles` — файлы секретов пользователя (.env/ini/raw); читает только сам прокси, агент их не читает.
- `allowlist`, `blockTypes`, `enableEntropy` (opt-in, по умолчанию false), лимиты/таймауты (`maxBodyBytes`, `maxResponseBytes`, `upstreamTimeoutMs`, `bodyTimeoutMs`, `maxConcurrentRequests`, `maxInFlightBytes`), `auditFile`.
Полный справочник с капами и валидацией — `docs/operations.md`. Плагин читает из row-конфига только `configPath` (путь к config.json).

## Маршруты — кратко
`POST /v1/chat/completions` → openai и `POST /v1/messages` → anthropic (маскирование + restore, SSE holdback); `GET /v1/models` → openai; `GET /` — публичный health; `/v1/files*` и `/v1/tools/*` — passthrough БЕЗ сканирования; прочие POST → 403 (fail-closed). Коды ответов, таймауты, backpressure, защита Host/Origin — `docs/architecture.md`.


### Именованные маршруты — несколько провайдеров через один прокси
Дефолтные `/v1` (openai) и `/` (anthropic) остаются для DSH. Дополнительные upstream'ы описываются в `routes`, клиент выбирает их префиксом `/r/<name>/`:
```json
"routes": {
  "deepseek": { "protocol": "openai", "baseURL": "https://api.deepseek.com", "piProvider": "deepseek" },
  "qwen": { "protocol": "openai", "baseURL": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", "piProvider": "qwen-token-plan-individual" }
}
```
Клиентские base URL: OpenAI-совместимый — `http://127.0.0.1:8787/r/<name>/v1`, Anthropic — `http://127.0.0.1:8787/r/<name>`. `piProvider` — необязательная подсказка helper'у для Pi.

Для Pi: `make pi-on` (нативные провайдеры `deepseek` и `qwen-token-plan-individual` начинают смотреть в свои маршруты), `make pi-off` (вернуть прямые endpoint'ы), `make pi-status`. Helper хранит исходные baseURL в `~/.pi/agent/models.guard-state.json`, делает backup и не трогает модели/ключи. Временный второй экземпляр на другом порту: `make start-port PORT=8788` (пишет `audit-8788.jsonl`), затем `node scripts/pi-routes.mjs apply --port 8788`.

### Автозапуск из Pi
`pi-extension/` — глобальное расширение Pi: поднимает guard при первом открытии сессии и гасит, когда завершился последний процесс Pi. Refcount — PID-файлы в `$TMPDIR/llm-guard-pi-<uid>-<port>/`; останавливается только экземпляр, который расширение само стартовало (ручной/DSH-инстанс не трогается); при `make pi-off` расширение не стартует, потому что в `models.json` нет `/r/`. Установка:
```sh
make pi-install      # symlink в ~/.pi/agent/extensions/llm-guard + проверка config.json/models.json
make pi-on           # привязать провайдеров Pi к маршрутам guard
make pi-uninstall    # убрать symlink (models.json не трогает — для этого make pi-off)
```
`pi-install` идемпотентен, не перезаписывает чужую директорию и генерирует `pi-extension/config.json` без порта: порт берётся из `config.json` guard (если в конфиге расширения `port` не задан явно), поэтому расширение и `make pi-on` не расходятся. Альтернатива — штатный пакетный путь Pi: `pi install "$PWD"` (manifest `pi.extensions` в `package.json`) или `make pi-install ARGS=--package`; откат — `pi remove "$PWD"`. Файл настроек — `pi-extension/config.json` (`dir`, `port`, `node`, `manage`, `models`, `guardConfig`, `auditFile`, таймауты); шаблон — `config.example.json`. Порт расширение использует только после challenge-response proof с `<dir>/.guard-token`: чужой процесс с поддельным health логируется как `foreign process`, показывается ошибкой и не убивается, а `guard up` не пишется. Команды в Pi: `/guard` (health, `verified=yes/no`, число активных сессий, owner), `/guard setup` (диагноз: конфиг, `piProvider`, совпадение порта, состояние guard), `/guard on|off` (маршруты без терминала), `/guard restart` (применить правку `config.json`; vault очищается). Команда даёт TAB-дополнение подкоманд, а состояние guard видно в футере Pi (`llm-guard :<port> up|unverified|down`, очищается при выходе). Лог — `$TMPDIR/llm-guard-pi-<uid>-<port>/guard.log` (0600).
## Безопасность — кратко
- Значения секретов и auth-заголовки НИКОГДА не логируются: audit.jsonl — только метаданные (типы/счётчики/пути/статусы), без значений и placeholder-id.
- Vault в памяти и капнут по размеру; перезапуск теряет карту (рестарт между сессиями рекомендуется). Eviction и trade-off — `docs/security.md`.
- Reuse ручного экземпляра — только при challenge-response proof от `.guard-token` (HMAC по свежему nonce); токен по сети не передаётся. Механика и принятые остатки — `docs/security.md`.
- Health — публичный `{ok, guard, version, mode, configHash}`; `configHash` — fingerprint нормализованного конфига, не секрет и не значения `secretFiles`.
- Модель должна вернуть placeholder дословно; пересказ не восстанавливается.
- Не сканируются passthrough-маршруты, бинарные поля, base64/кодированные и семантические секреты вне текстовых вложений (text/* base64 декодируются и маскируются); энтропия opt-in. Границы защиты — `docs/security.md`.

## Проверено
`make test` — все suites (детект/Unicode/ReDoS, mask/restore обоих протоколов, SSE, вложения, энтропия, интеграция с mock-upstream, валидация конфига, fail-closed, audit, DSH-плагин, Pi-extension, Orca patch/plist/doctor, installer, doctor/drift, canary, setup-wizard) + `make canary` без ключей (mock-upstream, оба протокола) + живой canary через DSH (`commands/canary-run.md`). Карта тестов — `docs/testing.md`.
