# Changelog

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версионирование — [SemVer](https://semver.org/lang/ru/).
Версия видна в health (`GET /` → `version`) и берётся из `package.json`; git-теги `vX.Y.Z`.

## [Unreleased]

## [3.0.0] — 2026-12-19

### Changed
- **DSH-совместимость**: блок `engines.dsh` удалён из [package.json](package.json); `@deepseek-ai` peerDependencies не добавлялись. Раньше каждая новая версия DSH требовала подъёма диапазона, а при несовпадении DSH отказывал бандлу целиком (`incompatible-version`) — пропадали строка плагина, инструмент `llm_guard`, skill `llm-guard-setup` и страница настроек. Теперь бандл грузится на любой версии DSH, а DSH-интеграция изолирована в [src/dsh-compat.js](src/dsh-compat.js).

### Added
- **Адаптер DSH** ([src/dsh-compat.js](src/dsh-compat.js)): `safeGet`, `registerTool`, `registerSkill`, `readRowConfigs`, `editorEntries`, `editorEdit`, `integrationNote`. Отсутствие или поломка `tools`/`skills`/`configEditor` не роняет активацию: регистрация становится no-op с причиной (warn на сервис), а итоговая строка `llm-guard: dsh integration=full|degraded: ...` перечисляет причины.
- **`make dsh-check`** ([scripts/dsh-check.mjs](scripts/dsh-check.mjs), [Makefile](Makefile)): манифест без `engines.dsh`/peerDependencies, резолв `@deepseek-ai/schemastery`, версия DSH (если читается `DSH_INSTALL_DIR`), поверхности `index.js`/`src/dsh-compat.js`, `baseURL` и account-`baseURL` в `~/.dsh/profiles/*/cordis.patch.yml`; `--json`. Exit 1 на `engines.dsh`, peerDependencies, нерезолвящемся `schemastery`, account-`baseURL` и нечитаемом `package.json`; exit 2 на неизвестный флаг. Account-строка определяется по id, содержащему `account`.
- **Изоляция DeepSeek Account**: [src/overrides.js](src/overrides.js) — `isAccountRoute`/`accountRoutes`, `overridePlan` всегда пропускает account-строки с причиной `account route is never proxied`; [src/doctor.js](src/doctor.js) — `protectedState` (verified guard + `mode=mask` + guarded-маршрут) и error-находки `account-guard-override`/`account-env-override`; [src/orca.js](src/orca.js) — `accountBaseURLInPatch` и отказ `setProfilePatch`; [scripts/orca-install.mjs](scripts/orca-install.mjs) — `install`/`repair` падают при account-`baseURL`, `status` показывает finding. Инструмент `llm_guard` и `make doctor` отдают `account`, `deepseekBaseUrl`, `protected`.
- **`scripts/test.mjs` — вход в тесты**: сам перечисляет файлы suite'ов и передаёт их `node --test` (в части сборок Node 22 каталог-аргумент трактуется как модуль → `Cannot find module`), печатает план и наличие приложений (`pi`, `dsh`, `orca`). Pi-extension suite не запускается без установленного Pi (причина видна в плане), `--all` запускает все suite'ы, `--strict` превращает отсутствие приложения/возможности ОС в падение.
- **`test/support/platform.js`**: `canSymlink()` (пробой в tmp), `gate()` и `assertMode()` — общие проверки среды для suite'ов.
- **Orca (DSH-чат)**: `make orca-install` ставит launchd-джобу `dev.llm-guard.proxy` (`RunAtLoad`, `KeepAlive`, лог `~/Library/Logs/llm-guard.log` 0600) и managed-блок в `~/.dsh/profiles/acp/cordis.patch.yml`, меняющий `baseURL` только строки `llm-deepseek` (DeepSeek API). Блок содержит статический `models` (V4.1 Flash / V4 Pro / V4 Flash): при локальном `baseURL` DSH не запрашивает официальный listing, и без списка Orca показывает только `deepseek-v4-flash`. Effort-варианты Orca берёт из live-каталога: у модели, открытой хотя бы раз, появляются Off/Low/High/Max. `make orca-status` / `make orca-off`; чужую строку `llm-deepseek` installer не перезаписывает. `DEEPSEEK_BASE_URL` намеренно не используется: он двигает и account-маршрут, из-за чего DeepSeek Account перестаёт отвечать.
- `make doctor`: показывает `dsh:acp guarded/direct` (в том числе прямой baseURL в патче) и предупреждает `orca-autostart-missing`, если launchd-джоба не загружена. `--no-dsh` отключает скан.
- `src/orca.js`: managed-блок `acp`-патча (upsert/remove/`profileRoute`), генерация plist; `scripts/orca-install.mjs`; `test/orca.test.js`.

- **Orca UX-плагин** (`orca-plugin/`): `trusted-worker` со статус-баром (`verified`/`audit`/`?`/`down`/`off`), панелью покрытия (DeepSeek API, терминальные агенты), тумблером `Защищать Orca` и хуком `agent.launch.before` для Claude Code/Codex. Тумблер вызывает `scripts/orca-install.mjs install|uninstall`; хук добавляет loopback base URL только подтверждённому локальному workspace, при неподтверждённом guard или audit-режиме отклоняет запуск (`onError: "deny"`), WSL/SSH/VM пропускает, неизвестный workspace в strict-режиме — deny. Account в этой интеграции не используется и в панели не показывается (маршрут Account остаётся вне guard). Установка: `make orca-plugin-dev` / `orca plugin install ./orca-plugin`; проверка: `make orca-plugin-check` (validate + test + check).
- `orca-install status --json` v2: `state`, `coverage`, `autostart`, `audit.recent` (только типы/счётчики) и машинные `findings`; подкоманда `repair` = идемпотентный `install`. `orca.test.js` +7.
### Security
- **Orca-плагин**: strict-хук больше не пропускает запуск при неизвестном workspace (`null`, ошибка или усечённый `workspace.list`) — это был fail-open обход; `audit`-режим guard больше не считается защитой (жёлтый статус, deny в strict, env не подставляется); `guardDir` валидируется как checkout llm-guard (`package.json` + установщик), дочернему `orca-install` передаётся минимальный env без ключей провайдеров; токен читается через `LLM_GUARD_TOKEN_FILE`; health-кэш привязан к `(dir, port)`; `AGENT_ENV` не читает унаследованные свойства; health-ответ ограничен 16 KiB, а token-файл принимается только с правами 0600 и владельцем-пользователем. 22/22 plugin-тестов.

### Fixed
- **DSH-only исправления после аудита**: `GENERIC_ASSIGN` ловит JSON/JS-ключи в кавычках и quoted-значения с пробелами (включая `metadata` и tool-call arguments); SSE holdback покрывает неизвестные строковые delta-поля, tool-call-каналы устойчивы к отсутствию `index`; MIME-параметры текстовых вложений нормализуются, а текстовый base64 >8 MiB отклоняется fail-closed; `overridePlan` не смешивает неизвестные/разные хосты, не поддерживает `openai-responses`, понимает DSH 0.3 provider-rows; `guardedUrl`/doctor протокол-зависимы, `routes=null` — unknown, `doctor` разбирает реальные `baseURL` строк и игнорирует комментарии; `EACCES` больше не выдаётся за invalid JSON.
- **Волна 2 после аудита**: Anthropic SSE с несколькими неизвестными строковыми delta-полями получил holdback; структурированные credential-значения >512 KiB маскируются кусками; `configHash` больше не меняется от CLI `--port/--audit-file`; SSE ограничивается `maxResponseBytes` с error-кадром `response_limit` и без `[DONE]`; health-проба читает не более 16 KiB; `doctor` не печатает userinfo/query из `baseURL`; `make setup` умеет очищать tools/secretFiles флагами `--no-tools`/`--clear-secret-files`; `scripts/test.mjs` больше не удаляет общий `test/.tmp`; добавлены vm-тесты загрузки/регистрации `client.js`; `protectedState`/doctor учитывают порт проверенного guard (`guard-port-mismatch`); `llm_guard action=stats` отдаёт metadata-only сводку audit; `dsh-check` проверяет реальные API установленного DSH; каталожные pi-ai-маршруты без `api` получают протокол из каталога DSH (если он однозначен); DSH-страница настроек показывает live-статус guard через публичный health (loopback CORS) и покрыта vm-тестами сохранения configPath и копирования URL; безопасные поля config.json (allowlist/blockTypes/entropy/лимиты/upstreams/routes) перечитываются горячим reload с сохранением vault, а mode/port/auditFile/secretFiles требуют рестарта.
- **Волна 5**: дубли DSH provider routes (`llm-pi-ai.providers.<name>` + provider-row) разрешаются по last-declaration-wins: effective-маршрут один, shadowed не даёт `protected`/`fail-closed`/`wrong-path` и не редактируется, `routes`-селекторы ведут к effective; `dshPatchRoutes` сохраняет file-local аннотации. Неподдерживаемый `cordis.patch.yml` (anchors/aliases, multi-doc, merge `<<`, tags, flow-seq items, multiline flow, route block scalar) даёт `routes:null`/unknown вместо ложного `[]`; plain scalar с апострофом/скобками и top-level flow формы разбираются корректно.
- **DSH-страница настроек**: [client.js](client.js) при отсутствии `slots`/`locale`/`configForms` не регистрирует страницу и не роняет загрузку модуля; прокси-ядро от UI не зависит. `apply-overrides`/`remove-overrides` ищут entry через `editorEntries` и правят через `editorEdit`, поэтому сборка без `entries()` (только `configuration()`) не падает на поиске.
- **Fail-closed при активации**: плагин предупреждает, если guard запущен, но ни один маршрут на него не смотрит, и если выставлен `DEEPSEEK_BASE_URL` (он двигает account-маршрут). Автоматического снятия override или прямого fallback по-прежнему нет.
- **Makefile**: цели `doctor/setup/pi-*/orca-*` пробрасывают `ARGS` (напр. `make pi-install ARGS=--package`), `make start-port` пишет отдельный `audit-<port>.jsonl`; устаревшие `make pi-install --package`/`make setup --port` больше не документируются.
- **Тесты на Windows**: `make test` больше не зависит от трактовки каталога-аргумента (явный список файлов); проверки 0600 на Windows не валят прогон (`assertMode` → TAP `diagnostic`, `--strict` возвращает падение); symlink/`#!/bin/sh`-кейсы Pi-установщика помечаются `SKIP` с причиной; `launchAgentPlist`-тест сравнивает строку, а не RegExp с обратными слэшами Windows-пути.
- `package.json`: `npm test` → `scripts/test.mjs`, добавлены `test:all`, `test:strict`, `test:quick`; `make test` пробрасывает `ARGS`.
- **Orca diagnostics**: `doctor` учитывает `DSH_HOME` и managed-порт `acp` (а `orca-status` — `--port` из plist), поэтому установка с нестандартным портом проверяется без флагов.
- **Named routes**: `/r/<name>/v1/tools/*` теперь 403, а не уходит в глобальный `upstreams.tools` с клиентским auth.
- **Entropy**: токен с `/` без `+`/`=` больше не детектится как `ENTROPY` (mixed-case+digit ветка больше не обходит `pathLike`).
- **Pi extension**: при failed proof дочерний guard убивается, `owner.json` удаляется; `PI_CODING_AGENT_DIR` учитывается `pi-routes`.
- **DSH-страница**: поле порта для кнопок Copy Base URL (раньше всегда копировался 8787).
- **Документация**: синхронизированы AGENTS/README/INSTALL/docs с фактическими командами и поведением (audit-метаданные, коды 502/503/400, named-route tools, Orca `--port`/STALE, test-map, ADR-зависимости).
- **mask: дубликат JSON-ключа больше не проносит секрет** (`src/server.js`). Fast-path «без детекций форвардим исходные байты» отменён: `JSON.parse` схлопывает дубликаты, детектор видит только последний, а raw-body с теневым секретом уходил upstream. mask-режим снова форвардит `JSON.stringify(masked)`; audit-режим по-прежнему отдаёт байты клиента.
- **`apply-overrides`**: именованный маршрут `http://127.0.0.1:<port>/r/<name>[/v1]` (на любом порту) считается guarded (`routeSummary`) и не перезаписывается; провайдеры одного протокола с разными хостами не сводятся в один upstream (skip с рецептом `routes.<name>`); повторный apply после смены порта не затирает сохранённый `previous`, поэтому `remove-overrides` возвращает провайдера, а не мёртвый guard-URL.
- **Orca installer**: `--port` попадает в `ProgramArguments` launchd-джобы (раньше профиль указывал на один порт, а сервер слушал `config.port`); профиль пишется только после verified health и только если `launchctl`-джоба действительно поднялась; порт проверяется до bootstrap (иначе `KeepAlive` уходил в вечный `EADDRINUSE`); `waitForHealth` перечитывает токен на каждой попытке; `orca-status` сверяет `src/server.js` в plist и показывает `STALE`; quoted `- id: "llm-deepseek"` и `baseURL: ... # comment` распознаются.
- **Pi-extension**: запускаемый `src/server.js` получает позиционный `guardConfig` (раньше `guardConfig` использовался только для порта/диагностики, а guard читал `<guardDir>/config.json`); `LLM_GUARD_TOKEN_FILE` учитывается расширением; `/guard setup` и `/guard status` показывают `mode` и предупреждают об audit-режиме (traffic логируется, но не маскируется).
- `scripts/pi-routes.mjs`: `--port 0` отклоняется; расхождение сохранённого порта и `config.port` печатается предупреждением, а не молчит.
- `scripts/doctor.mjs`: порт `61340` больше не считается совпавшим с `613400`.
- `make doctor`: локальный маршрут `http://127.0.0.1:<port>/r/<name>` считается guarded на любом порту, а не только на `config.port`. Второй экземпляр для Pi (8788) больше не помечается `direct` и не порождает ложную находку `unprotected`.
- `test/doctor.test.js`: кейс «конфиг отсутствует» больше не зависит от живого guard на порту по умолчанию (явный свободный `--port`).
- Тесты Pi-extension больше не читают и не создают боевой `<repo>/.guard-token` и `<repo>/config.json`: токен изолируется `LLM_GUARD_TOKEN_FILE`, `/guard setup` получает временный `guardConfig`. Чистый checkout: `make test` — все suites без локальных артефактов.

### Performance
- `SseRewriter.feed`: один курсор по буферу вместо пере-слайса на каждую строку — 17.6 → 15.8 мс на 1 MB SSE (−10 %), рост остаётся линейным.

### Changed
- `make test` начинается с `make clean`: suites оставляют per-run конфиги и mock-логи в `test/.tmp` и не убирают их за собой (накопилось 11 931 файл / 47 MB).
- `src/server.js`: версия читается обычным `../package.json` — обфускация пути через `String.fromCharCode` убрана.
- `package.json`: `npm test` гоняет те же наборы, что `make test` (`test/` + `pi-extension/test/`).
- Удалён отработавший `docs/plan-ux.md` (этапы 1–8 закрыты в 2.6.0–2.7.0); `docs/testing.md` дополнен 12 файлами тестов, которых не было в карте.

### Tests
- Совместимость с DSH и fail-closed: [test/dsh-compat.test.js](test/dsh-compat.test.js) (адаптер, no-op при отсутствии сервисов), [test/fail-closed.test.js](test/fail-closed.test.js) (`protectedState`, отсутствие прямого endpoint в исходниках); дополнены [test/plugin.test.js](test/plugin.test.js), [test/plugin-ops.test.js](test/plugin-ops.test.js), [test/doctor.test.js](test/doctor.test.js), [test/orca.test.js](test/orca.test.js). Общее число — после полного `make test`.
- Тесты этой ветки (было 370): Orca managed-патч/plist/`profileRoute`/static-каталог в `orca.test.js` (+9), `dsh:acp` guarded/direct и port-prefix в `doctor.test.js` (+3), named/mixed-host/previous в `plugin-ops.test.js` (+3), `--config`/audit-mode в Pi-extension (+2), duplicate-key regression в `integration.test.js` (заменяет byte-forwarding), named-route tools 403 в `routes.test.js` (+1), Orca UX/status v2 в `orca.test.js` (+7).

### Removed
- **Внешние интеграции Pi и Orca удалены**: `pi-extension/`, `orca-plugin/`, helper'ы `scripts/pi-install.mjs`, `scripts/pi-routes.mjs`, `scripts/orca-install.mjs`, `src/orca.js`, их тесты/доки, цели Makefile и поля `package.json`; `make test` гоняет только core suite (`test/`). DSH-плагин, встроенный адаптер `llm-pi-ai` и именованные маршруты `/r/<name>` сохранены; `piProvider` удалён из валидации и документации, `accountBaseURLInPatch` перенесён в [src/doctor.js](src/doctor.js).

## [2.7.0] — 2026-12-04
Pi-extension приведён к документированному контракту расширений Pi (`docs/extensions.md`, `docs/packages.md`). Приёмка — `make test`: **368/368 pass, 0 fail, 0 skip**.

### Added
- **Manifest `pi.extensions`** в корневом `package.json` и режим `make pi-install --package` (`--pi <binary>`): установка через `pi install <repo>` в `settings.json` без symlink; откат — `pi remove <repo>`. Проверено на Pi 1.8.0 (`pi install --local` в temp-директории).
- **Футер Pi**: `ctx.ui.setStatus('llm-guard', …)` показывает `up|unverified|down` и очищается на `session_shutdown`; `notify` остаётся только для событий.
- **TAB-дополнение** подкоманд `/guard` (`getArgumentCompletions`).

### Changed
- Factory и контексты типизированы `ExtensionAPI`/`ExtensionContext`/`ExtensionCommandContext` (type-only импорт: host-provided, zero-dep).
- `/guard on|off` запускает `pi-routes.mjs` асинхронным `execFile` вместо `spawnSync` — TUI больше не блокируется.
- `agent_start` сначала проверяет health и не трогает живой guard.
- Версия 2.7.0 (`package.json`, health `version`).

### Tests
- +7 тестов (361 → 368): футер и TAB-дополнение в `extension-auth.test.ts`, `--package`-режим installer'а и предупреждения о двойной установке в `install.test.js`.

## [2.6.0] — 2026-12-04
UX установки и настройки в DSH и Pi (этапы 1–7 плана UX). Приёмка — `make test`: **361/361 pass, 0 fail, 0 skip**.

### Added
- **`make pi-install` / `make pi-uninstall`** (`scripts/pi-install.mjs`): идемпотентный symlink расширения, проверка `config.json`/`models.json`, генерация `pi-extension/config.json` без зафиксированного порта; отказ от чужой директории и чужого symlink; `--dry-run`.
- **`/guard setup|on|off|restart`**: диагноз установки, переключение маршрутов Pi без терминала (через `scripts/pi-routes.mjs`) и рестарт после правки `config.json`.
- **`make doctor`** (`scripts/doctor.mjs`): конфиг, health с challenge-response, маршруты DSH-профиля и Pi, находки с рецептами; `--json`, `--no-dsh`, exit ≠ 0 при `severity=error`.
- **config drift**: health отдаёт `configHash` (fingerprint нормализованного конфига), `doctorFindings` — находка `config-drift`, если `config.json` изменён после старта.
- **`make canary`** (`scripts/canary.mjs`): маскирование и restore без ключей на обоих протоколах, включая SSE-порядок.
- **`make setup`** (`scripts/setup.mjs`): запись `config.json` только после валидации, backup 0600, незаданные флаги не стирают текущие настройки.
- DSH-страница: кнопки «Скопировать Base URL» для обоих протоколов; шаг проверки ссылается на `make doctor`/`make canary`.
- `INSTALL.md` — короткий путь установки для DSH и Pi.

### Changed
- **Pi-extension, порт**: явный `port` расширения → `port` из `<dir>/config.json` → 8788; расхождение с `/r/`-маршрутом в `models.json` показывается ошибкой. Новый ключ `guardConfig`.
- `probeGuard`/`probeGuardWithRetry` вынесены в `src/probe.js`, `doctorFindings` — в `src/doctor.js`; плагин, CLI и тесты используют один код.
- Версия 2.6.0 (`package.json`, health `version`).

### Tests
- +24 теста (337 → 361): `pi-extension/test/install.test.js`, порт/`/guard` кейсы в `extension-auth.test.ts`, `test/doctor.test.js`, `test/canary.test.js`, `test/setup.test.js`.

## [2.5.0] — 2026-12-04
Закрытие находок аудита 2026-12-04 (G1–G6). Приёмка — `make test`: **337/337 pass, 0 fail, 0 skip**.

### Security
- **G1 — `.env`-присваивания**: правило GENERIC_ASSIGN требовало `\b` перед keyword, а `_` — word-char, поэтому `DB_PASSWORD=…`, `MY_API_KEY=…`, `AWS_SECRET_ACCESS_KEY=…` уходили в открытом виде. Ведущая граница заменена на `(?<![A-Za-z0-9])`.
- **G2 — текстовые вложения**: base64-полезная нагрузка с текстовым MIME (`text/*`, `application/json|xml|yaml|javascript|…`) в `source.data` и в `data:`-URL декодируется, маскируется и кодируется обратно; binary/image и не-UTF-8 payloads остаются непрозрачными.
- **G3 — верификация инстанса в Pi-extension**: расширение принимало любой процесс, ответивший `{ok:true,guard:'llm-guard'}` на `GET /`, поэтому скват порта перехватывал ключ Pi и промпты. Теперь используется challenge-response (`x-guard-challenge` → HMAC из `.guard-token`, constant-time compare), неверифицированный инстанс не считается рабочим и сопровождается error-notify.
- **G4 — точность энтропии**: токен с `/` без `+`/`=` считается путевым фрагментом и не маскируется; в локальном конфиге энтропия включена, allowlist отсеивает `sha512-`/`sha256-`/`sha1-`.
- **G5 — ложные срабатывания на коде**: значения GENERIC_ASSIGN, похожие на код (содержат `( [ { ) ] } . / \ $`), регистрируются inline-only и больше не попадают в глобальный Aho-Corasick (restore сохраняется).
- **G6 — права лога**: `guard.log` Pi-extension создаётся `0600`.

### Docs
- `docs/security.md`, `docs/architecture.md`: покрытие текстовых вложений, `.env`-присваиваний, точность `ENTROPY`.

### Changed
- Версия 2.5.0 (`package.json`, health `version`). `make test` теперь прогоняет и `pi-extension/test/`.

## [2.4.2] — 2026-12-03
Закрытие остатков аудита S5/S9/S11. `make test`: **315/315 pass, 0 fail, 0 skip**.

### Security
- **S5 — audit rotation**: `node src/server.js --audit-file <path>`; Pi-extension пишет свой `audit-pi-<port>.jsonl`, DSH остаётся на `audit.jsonl`. Два писателя больше не гоняют ротацию одного файла.
- **S9 — override state**: `writeState` делает `chmod 0600` и для уже существующего `.guard-overrides.json`.
- **S11 — HTTP timeouts**: `headersTimeout` 30s, `requestTimeout` 60s, `keepAliveTimeout` 5s вместо дефолтов Node.

### Changed
- Версия 2.4.2 (`package.json`, health `version`).
## [2.4.1] — 2026-12-03
Закрытие находок аудита S2–S4. Приёмка — `make test`: **315/315 pass, 0 fail, 0 skip**.

### Security
- **S2 — protocol-слоты**: `role`, `type`, `object`, `finish_reason`, `status`, `modality`, `modalities`, `reasoning_effort`, `truncation`, `tool_choice`, `encoding_format`, `detail` больше не пропускают token-shaped секреты. Валидные/новые protocol-значения по-прежнему не маскируются (vault-poisoning не ломает запросы); для значений с префиксами AWS/OpenAI/Anthropic/GitHub/GitLab/Slack/Stripe/Google/JWT/PEM выполняется high-confidence детект. Остаток: явные `secretFiles` без rule-формы в protocol-слоте не маскируются — осознанно, чтобы не сломать enum.
- **S3 — tool-arg keys**: ключи объектов в OpenAI `function_call.arguments`/`tool_calls[].function.arguments` проходят `maskKey` (high-confidence), значения — как раньше; `restoreArgs` восстанавливает и ключи, и значения. Обычные имена параметров не трогаются.
- **S4 — память**: новый `maxInFlightBytes` (256 MiB, cap 8 GiB) — общий бюджет тел запросов в обработке; сверх бюджета 503 `too many in-flight request bytes`. Concurrency сам по себе больше не позволяет 128×32 MiB.
- **S1 (сопутствующее)**: `pi-routes.mjs` ставит `0600` на `models.json.guard-backup`; exposed `models.json.bak-*` с ключом получил `chmod 600`.

### Changed
- Версия 2.4.1 (`package.json`, health `version`).

### Tests
- +5 тестов (310 → 315): `test/mask-security.test.js` — protocol-слоты OpenAI/Anthropic и tool-arg keys/restore; `test/server-budget.test.js` — aggregate 503.
## [2.4.0] — 2026-12-03
Именованные upstream-маршруты: один прокси обслуживает несколько провайдеров, клиент выбирает нужный маршрут путём `/r/<name>/...`. Приёмка — `make test`: **310/310 pass, 0 fail, 0 skip**; живые вызовы Pi на DeepSeek и Qwen через прокси (DeepSeek — ответ, Qwen — 429 upstream, т.е. маршрут дошёл до провайдера).

### Added
- **`routes` в config.json**: `{ protocol: 'openai'|'anthropic', baseURL, piProvider? }`; имя `[a-z][a-z0-9-]{0,31}`, до 32 маршрутов, trailing slash нормализуется. Старые `upstreams.openai/anthropic` остаются дефолтными, DSH-маршруты не меняются.
- **Роутинг `/r/<name>/...`**: `/v1/chat/completions` и `/v1/models` — только для `openai`-маршрута, `/v1/messages` и `/v1/files*` — только для `anthropic`; несовпадение — 403, неизвестный маршрут — 404, encoded-разделители по-прежнему 400.
- **Audit**: поле `upstream` с именем маршрута в req/egress записях.
- **`scripts/pi-routes.mjs`** (`make pi-on`, `make pi-off`, `make pi-status`): привязка нативных провайдеров Pi к маршрутам через `piProvider`, state и backup для отката, `--port`, `--dry-run`; порт запоминается в state, поэтому off/on не переключает его молча.
- **`node src/server.js --port <n>`** и `make start-port PORT=<n>`: второй экземпляр на другом порту без отдельного config.json.
- **Pi-extension `pi-extension/`**: стартует guard при первом открытии сессии Pi и останавливает его, когда завершился последний процесс Pi. Refcount — PID-файлы в `$TMPDIR/llm-guard-pi-<uid>-<port>/`, stale чистятся; останавливается только экземпляр, который стартовал сам (owner + проверка `lsof`/`ps`), ручной/DSH-инстанс не трогается; при `make pi-off` (нет `/r/` в models.json) не стартует. Shutdown только на `reason=quit`; `reload/new/resume/fork` guard не гасят. `agent_start` — safety net: если guard умер между ходами, он поднимается заново; регистрация событий защитная (переименование одного события отключает только его). Только публичный Pi API и Node built-ins, без импорта внутренностей. Установка — symlink в `~/.pi/agent/extensions/llm-guard`.

### Changed
- Версия 2.4.0 (`package.json`, health `version`).

### Tests
- +12 тестов (298 → 310): `test/routes.test.js` — выбор upstream, дефолтные маршруты, `/models`, unknown route, protocol mismatch, anthropic route, files+query, auth forwarding, audit `upstream`, encoded path, валидация config, helper apply/off и dry-run.
## [2.3.0] — 2026-11-28
Интеграция в DSH: понятная установка и настройка для пользователя и агента. Приёмка — `make test`: **298/298 pass, 0 fail, 0 skip**; живой canary на обоих протоколах.

### Added
- **Инструмент агента `llm_guard`** (plain ToolDefinition, raw JSON Schema): `status` (health + какие маршруты смотрят на прокси), `doctor` (находки с рецептами: fail-closed, unprotected, audit-mode, mode-mismatch, foreign-port, config), `init-config` (создать config.json из example, без перезаписи), `apply-overrides` / `remove-overrides` (правка baseURL строк `llm-deepseek`/`llm-pi-ai.providers.<id>` через `configEditor`, прежние значения — в `.guard-overrides.json` для отката; вызывается только по явной просьбе пользователя).
- **Skill `llm-guard-setup`** (встроенный, `ctx.skills.register`): процедура установки/настройки/проверки, ограничения и критерии приёмки; тело — `docs/skill-setup.md`.
- **Страница настроек в DSH** (`settings.section` + keyed `plugins.row.config`): локализованная инструкция (en/ru), предупреждения fail-closed/vault/best-effort, форма `configPath` через `configForms` (volatile-поле Config).
- **Config-схема**: `configPath` как volatile-поле (правка в UI на месте, применяется при следующей активации плагина); ADR — `docs/adr-config-schema.md` (зависимость `@deepseek-ai/schemastery`).
- **Метаданные бандла**: переписан `meta.description` (сценарий из 4 шагов с точными ярлыками UI), `meta.detail` + text-free `docs/preview.svg` (DETAIL.md/DETAIL.ru.md), README «DSH-плагин — пошагово».
- Документация: раздел «Инструмент агента и skill», `docs/skill-setup.md`, ADR Config-схемы, статус в `llm-guard-dsh-integration-plan.md`.

### Changed
- Ошибка отсутствующего config.json: вместо сырого ENOENT — путь и рецепт (скопировать `config.example.json` в `config.json` или задать `configPath`); `initConfig` создаёт файл атомарно (`wx`, 0600) и никогда не перезаписывает.
- `routeSummary`/`overridePlan` вынесены в `src/overrides.js`; `guardStatus`/`doctorFindings` — чистые операции, общие для инструмента и UI.
- Версия 2.3.0 (semver; health `version`).

### Fixed
- Кнопка «Save» на странице настроек читаема в тёмной теме (пара токенов bg-layer-3/label-primary вместо white-on-white).
- Skill-регистрация несёт `source` (требуется load-time валидацией реестра).
- Форма: методы `configForms` вызываются с привязкой контекста (`useSyncExternalStore`), `useEffect` импортируется; feedback получил `role=status`.

### Tests
- +26 тестов (272 → 298): `test/plugin-ops.test.js` — initConfig, ENOENT-рецепт, routeSummary, doctorFindings (все кейсы), guardStatus (живой fake-health и мёртвый порт), инструмент (init/status/doctor/ошибки редактора/override-план с mock-редактором: сохранение полей, идемпотентность, restore, снятие невладеемого ключа, отказ edit с сохранённым путём отката), Config/volatile configPath, регистрация skill+tool и снятие при dispose.

## [2.2.0] — 2026-11-27
Раунд 4: закрытие документированных остатков после ремедиации 2.1.0 и независимого ревью. Приёмка — полный `make test` оркестратора: **272/272 pass, 0 fail, 0 skip**.

### Security
- **P2-4 — аутентификация health (challenge-response, контракт A2)**: сервер при старте создаёт runtime-токен `.guard-token` в каталоге пакета — 32 случайных байта hex (64 символа), режим 0600, `writeFileSync flag:'wx'` + re-read при `EEXIST` (идемпотентно, параллельные старты безопасны), файл в `.gitignore` и не публикуется в npm. `GET /` остаётся публичным `{ok,guard,version,mode}`; на заголовок `x-guard-challenge` (16 случайных байт hex, свежий на каждую пробу) сервер отдаёт `authProof = HMAC-SHA256(token, challenge)` hex. Сам токен и `x-guard-token` по сети НЕ передаются и не принимаются; proof не эхо-ится как токен, не пишется в audit и не форвардится upstream. Плагин читает тот же файл (`guardTokenPath`/`readGuardToken` из `src/config.js`), локально вычисляет ожидаемый proof и сравнивает через `timingSafeEqual`; reuse только при совпадении proof + валидной форме + согласованном mode. Нет токен-файла/нет `authProof`/несовпадение/чужой сервис/ручной экземпляр <2.2.0 → fail-closed, свой сервер → EADDRINUSE. Watchdog шлёт свежий nonce на каждую проверку (подмена/смерть/смена mode → warn без авто-рестарта). Остатки (честно, в `docs/security.md`): same-user attacker может прочитать 0600-файл и вычислить proof (фундаментальный остаток), DoS занятием порта (fail-closed); пассивная и активная подделка health закрыты — squatter видит challenge, но без токена не вычислит HMAC, replay отвергается свежим nonce; удаление/порча `.guard-token` при работающем guard → fail-closed (рестарт/удалить файл).
- **R3-REV-09 — cold restore-store**: hot-vault кап (≤10 000 demotable-значений / 8 MiB). Явные `secretFiles`-секреты (SECRET) **pinned**: не демутируются, флуд трафика не отключает их маскирование; pinned могут превышать hot-кап — размер ограничен конфигом оператора (R4-REV-01). Снуханные значения демутируются в bounded cold restore-only store (`MAX_COLD_ENTRIES` 200 000 / `MAX_COLD_CHARS` 64 MiB) — перестают глобально матчиться (потеря маскирования без rule-детекта), restore сохраняется (`VAULT_EVICT` = demotion), при повторном детекте возвращаются hot; после cold-капа restore теряется (`VAULT_COLD_DROP`). Один экстремальный запрос с 120k уникальных секретов больше не оставляет 90k placeholder'ов без restore.
- **R3-REV-11 — chunked-нормализация >4M**: любой вход с не-ASCII нормализуется (raw-скан остаётся только для чистого ASCII — NFKC там нечего обфусцировать); тела >4M UTF-16 и expansion-переполнение cleaned-бюджета идут чанковым окном «ядро 128 KiB + lookahead-tail 64 KiB»: правило-спаны (≤512 символов) на границе видны целиком, спаны из lookahead отдаются следующему окну (маскирование ровно один раз), PEM/vault детектируются по всему телу. Degraded-чанкинг span-dense тел — 64 KiB + lookahead 4 KiB. Остатки (патология): whitespace-free токен >4 KiB на forced-cut, vault-значения с whitespace после 4096 защищённых совпадений, а в chunked-пути — токен >64 KiB carry на forced-границе. Цена: >4M unicode-тела идут chunked-нормализацией (32 МБ mixed ≈3.28 с / peak RSS 146–153 МБ, линейно), ASCII >4M остаётся raw; cliff: 32 МБ ASCII 0.47 с → любое не-ASCII 3.28 с; 4 МБ obfuscated AWS: leak 3/3 → 0/3.

### Changed
- **R3-REV-10 (partial)**: `Host` с trailing dot (`localhost.`) принимается; `Origin: null` остаётся 403 by design — null-origin + loopback Host неотличим от известного DNS-rebinding-вектора.
- Health: форма публичного ответа не менялась; при challenge-заголовке добавляется `authProof` (HMAC, не токен); `vaultSize` отсутствует.
- Версия 2.2.0 (semver; health `version`).

### Fixed (независимое ревью раунда 4)
- **R4-REV-01**: cold-демотация больше не отключает маскирование явных `secretFiles` — SECRET/pinned не демутируются: их маскирование не зависит от трафика, размер ограничен конфигом оператора, поэтому pinned могут превышать hot-кап. Демотация — только sniffed-значения: для них это потеря и матчинга, и маскирования (restore сохраняется в cold store до cold-капа, повторный детект промоутит под старым placeholder); `VAULT_EVICT` = демотации sniffed.
- **R4-REV-02**: `0600` применяется и в EEXIST-пути — предсозданный `.guard-token` 0644 не остаётся world-readable.
- **R4-REV-03**: supported seam `LLM_GUARD_TOKEN_FILE` — плагин и запускаемый им guard читают/создают токен по указанному пути; plugin-тесты работают на tmp-файле и никогда не трогают боевой `.guard-token` (+1 регресс-тест на изоляцию).
- **R4-REV-04**: audit пишет агрегированные `markers` (`count`/`evicted`/`dropped`/`degraded`) для `VAULT_EVICT`/`VAULT_COLD_DROP`/`DETECT_LIMIT`/`PRIVATE_KEY_UNTERMINATED` — масштаб потерь виден без значений.
- **R4-REV-05**: задокументировано требование writable-каталога пакета (или предсозданный `.guard-token` 0600) в README/operations/security.
- **R4-REV-06**: исправлены оценки стоимости в доках: 32 МБ mixed unicode ≈3.28 с / peak RSS 146–153 МБ (не 466 МБ); cliff — 32 МБ ASCII 0.47 с → любое не-ASCII 3.28 с.
- **R4-REV-07**: побочный эффект «токен создаётся до listen() при EADDRINUSE» задокументирован как безвредный (late-probe его использует).
- **R4-REV-08**: старые plugin-тесты reuse-по-форме заменены challenge-response-версиями (не skip/only), покрытие выросло.
- **R4-REV-09**: документированные остатки подтверждены ревью (токен >64 KiB carry на forced-границе, degraded >4 KiB, vault после 4096 защищённых совпадений, cold-cap drops) — оставлены как принятые, реалистичные rule-токены (≤512) на границах маскируются полно.

### Added
- `.guard-token` в `.gitignore`; `guardTokenPath`/`readGuardToken`/`guardAuthProof` в `src/config.js`; `startServer(cfg, opts)` принимает `opts.tokenFile`; supported seam `LLM_GUARD_TOKEN_FILE` для плагина и его guard.
- Документация: P2-4 (что закрывает токен и какие остатки приняты), cold restore-store, chunked-нормализация >4M, `VAULT_COLD_DROP`, отказ от переиспользования дореличных (<2.2.0) ручных экземпляров.

### Tests
- Регресс-тесты round4: `test/server-round4.test.js` (генерация/идемпотентность токена, 0600 и в EEXIST-пути, public health без эха токена, `authProof` только для валидного `x-guard-challenge` и равен HMAC, `x-guard-token` не принимается, audit-`markers` с счётчиками, токен/proof не уходят upstream/в audit), `test/core-round4.test.js` (cold restore-store, pinned SECRET, chunked-нормализация >4M), `test/plugin.test.js` (reuse только при совпадении challenge-response proof, статичный скваттер с `authProof`/`authenticated:true` → отказ, replay старого proof → отказ, отсутствие токен-файла/неверный ключ → fail-closed, старый экземпляр, watchdog со свежим nonce, `LLM_GUARD_TOKEN_FILE`-изоляция). Итого **272 теста / 272 pass / 0 fail / 0 skip** (финальная приёмка): +5 к 267 (core-round4 +3, server-round4 +1, plugin +1), +141 к 131.

## [2.1.0] — 2026-11-27
Ремедиация раунда 3 по итогам полного аудита 2.0.0 (находки раунда 2: 1 CRITICAL, 3 HIGH, 9 MEDIUM, 34 LOW, 22 INFO). Каждый фикс закрыт regression-тестом; приёмка — полный `make test` оркестратора.

### Breaking / Changed
- **R2-SRV-02**: пути с percent-encoded разделителями (`%2F`, `%5C`) и dot-сегментами отклоняются до роутинга — `/v1/files/*` больше не может декодироваться в другой эндпоинт (fail-closed); `/v1/files*` ограничен allowlist форм (`/v1/files`, `/v1/files/<id>`, `/v1/files/<id>/content`).
- **R2-SRV-07**: конфиг отклоняет `userinfo`/`query` в `upstreams.*.baseURL`, вводит капы `maxBodyBytes`/`maxConcurrentRequests`; `http` к non-loopback адресу даёт load-warning.
- **LIVE-1**: порог глобального индекса для значений, детектированных из трафика, поднят 6→8 (`MIN_GLOBAL_SECRET_LEN`) — короче 8 маскируются inline (в обнаруженном спане); явные `secretFiles` регистрируются глобально с `MIN_SECRET_FILE_LEN` = 6 (ревью-итерация: 6–7-символьные файловые секреты снова маскируются глобально, короче 6 — `skippedShort`); vault получил кап размера (≤ 10 000 значений / 8 MiB, одно значение ≤ 512 KiB) и LRU-вытеснение (audit-маркер `VAULT_EVICT`), вытесненный placeholder не восстанавливается (trade-off в `docs/security.md`).
- Health-эндпоинт — `{ok:true, guard:'llm-guard', version, mode}`; `vaultSize` убран (не раскрывает размер vault).
- DSH-плагин: reuse учитывает `mode` собственного конфига (audit↔audit переиспользуется с warn, несовпадение mask/audit — ошибка активации); `port:0` отклоняется; в row-конфиге читается только `configPath`, прочие ключи — warn; ошибка JSON `configPath` не цитирует содержимое файла; маркер health — проверка формы, не аутентификация (**P2-4 partial by design**, остаток в `docs/security.md`).
- `/v1/tools/*` без `upstreams.tools.baseURL` — 403 (fail-closed); `docs/architecture.md` синхронизирован с кодом (P2-7).

### Security
- **R2-CORE-01**: фильтр перекрытий больше не O(n²) (merge вместо `splice` в середине массива); 2.4 МБ span-dense тела не блокируют event loop.
- **R2-CORE-02**: delta-скан vault ограничен, автомат пересобирается инкрементально/капнуто — нет O(delta×L) на больших телах.
- **R2-CORE-04**: перекрывающийся span обрезается по границам известных placeholder'ов вместо отбрасывания — сфабрикованный `[[GUARD_…]]` вплотную к секрету больше не отменяет маскирование.
- **R2-CORE-06**: PEM — бюджет поиска `END` расширен до 256 KiB (линейно, без ReDoS); если `END` нет — маскируется весь остаток документа + audit-маркер `PRIVATE_KEY_UNTERMINATED` (утечка хвоста ключа закрыта); flood `BEGIN` остаётся линейным.
- **R2-CORE-03**: EMAIL больше не regex по телу — линейный charCode-скан по позициям `@`; 8 МБ email-ish 2022→31 мс.
- **R2-CORE-05**: кап 100 000 спанов на проход + degraded-режим (чанки 64 KiB по whitespace, PEM/vault-спаны первыми) — span-dense тела не дают OOM; audit получает `DETECT_LIMIT` и счётчики типов.
- **R2-CORE-07**: Cf/fullwidth-обфусцированный известный placeholder не регистрируется повторно (поиск по нормализованному тексту).
- **R2-CORE-08**: EMAIL с local-part >64 символов больше не оставляет открытый префикс.
- **R2-CORE-12**: пароли CONNSTRING с `/`, `@` и percent-encoded формами маскируются целиком.
- **R2-CORE-13**: secretFiles снимают только парные кавычки; одиночная кавычка остаётся частью значения, слишком длинные — `skippedLong`.
- **R2-CORE-14**: нормализация NFKC переписана на сегменты — 4 МБ+ZWSP 559→42 мс, RSS 272→22 МБ.
- **INFO-17**: исчерпание лесенки id placeholder больше не fail-open — `maskText` бросает ошибку (сервер 500 detector error), спан не пропускается.
- **RT2-01**: маскируются/восстанавливаются текстовые `citations[].cited_text` и `annotations`.
- **RT2-02**: триггер NFKC — любая не-ASCII (math-alphanumeric, fullwidth, ZWSP); при cleaned-бюджете >4M тело нормализуется чанками по 128 KiB исходного текста (не raw-скан), raw-скан остаётся только для чистого ASCII и входа >4M; остаток fallback — токен на границе 128 KiB-чанка может не детектиться.
- **RT2-03/RT2-04/RT2-05**: неизвестные строковые листья маскируются/восстанавливаются (generic), кроме бинарных полей (`input_audio.data`, `source.data`, `file.file_data`, `redacted_thinking.data`); JSON-ключи — только при high-confidence детекте, round-trip байт-в-байт.
- **R2-SRV-01**: ответ upstream больше `maxResponseBytes` не роняет процесс (утечка `ERR_INVALID_STATE` устранена).
- **R2-SRV-03**: `audit.jsonl` получает `0600` при старте и ротации.
- **R2-SRV-04**: в audit пишется только origin upstream — токен из query-строки не оседает в логе.
- **R2-SRV-08**: audit-режим больше не ресериализует тело запроса.
- **R2-SRV-09**: проверка Host/Origin — защита от DNS-rebinding на loopback-прокси.
- **SSE2-1**: restore работает и для не-`data:` кадров (JSON/NDJSON под `text/event-stream`, `event:`/`id:`/комментарии) — placeholder не уходит клиенту.
- **SSE2-05**: кап числа SSE-каналов (~4096) с error-кадром и audit-записью; backpressure: `res.write()===false` приостанавливает upstream до `drain`.
- **B-10**: единая грамматика placeholder — `PLACEHOLDER_RE`, `PLACEHOLDER_PREFIX_RE`, `MAX_PLACEHOLDER_LEN`, `MIN_GLOBAL_SECRET_LEN`, `MIN_SECRET_FILE_LEN` экспортируются из `vault.js`; `sse.js` использует префикс оттуда, локальной копии нет.
- **R2-SRV-05**: `HEAD`/`204`/`304` сохраняют статус upstream — пустое тело больше не превращается в 504 (успешный DELETE не маскируется под ошибку).
- **SSE2-9/SSE2-10/SSE2-11**: после `[DONE]`/`message_stop` чтение upstream прерывается без ложного `event: error`/`aborted`; при реальной ошибке сначала флашится holdback, затем error-кадр; `upstreamTimeoutMs` для SSE — idle-таймаут (сброс на каждом чанке), для не-стрима — абсолютный.
- Audit-пробелы закрыты: invalid-JSON → 400, ошибка детектора → 500, успешный `GET /v1/models` — egress-запись с `upstreamStatus`; таймаут тела (408) доставляется клиенту и аудируется. Новые audit-маркеры детектора: `DETECT_LIMIT` (degraded-режим спанов), `VAULT_EVICT` (LRU-вытеснение), `PRIVATE_KEY_UNTERMINATED` (PEM без END) — только типы/счётчики, без значений.

### Declined (осознанно)
- **R2-CORE-16 (INFO) — declined**: мёртвая ветка promotion (`_inline.delete`) в `Vault.register` оставлена как корректный публичный seam (`register(value, type, inline)`); удаление не даёт выигрыша и сузило бы API.

### Fixed (независимое ревью round3b)
- **R3-REV-01** (MEDIUM): протокольные enum/идентификаторы (`role`, `type`, `object`, `finish_reason`, `tool_choice`, …) и структурные ключи JSON-схем больше не маскируются generic-обходом/`maskKey` — placeholder в enum ломал запросы провайдера (400).
- **R3-REV-02** (MEDIUM): бинарные исключения стали контекстными: `signature` — только в thinking/redacted_thinking-блоках, `source.data` — только при binary `source.type∈{base64,image}` (plain-text документ маскируется), `tool_use.input.*` маскируется на любой глубине; SSE- и non-stream-матрицы согласованы.
- **R3-REV-03** (MEDIUM): в normalized-пути детекта больше не теряется `cfg` — энтропия (`enableEntropy`) снова ищется в телах с не-ASCII.
- **R3-REV-04** (MEDIUM): ожидание backpressure-drain ограничено `min(bodyTimeoutMs, upstreamTimeoutMs)`; stall клиента рвёт сокет, audit `aborted:true, reason:'client_stalled'`, слот `maxConcurrentRequests` освобождается.
- **R3-REV-05** (LOW): данные после терминального кадра в том же чанке не ретранслируются (`feed` останавливается при `done`).
- **R3-REV-06** (LOW): degraded-путь включает PEM-flood — потоковый `walkPrivateKeySpans` + кап protected-vault-спанов; span-dense тела деградируют (`DETECT_LIMIT`), 500 detector error нет.
- **R3-REV-07** (LOW): SSE-объекты сохраняют собственный ключ `__proto__` (`defineOwn`), как non-stream.
- **R3-REV-08** (LOW): SSE и non-stream используют одну контекстную матрицу opaque-листьев — restore/маска симметричны.
- **R3-REV-10** (INFO, partial): Host с trailing dot (`localhost.`) принимается; `Origin: null` остаётся 403 by design (null-origin + loopback Host — известный DNS-rebinding-вектор).
- **R3-REV-12** (INFO): `maskKey` при исчерпании лесенки id бросает ошибку (fail-closed), как `applySpans`.
- **R3-REV-09/11** (INFO, confirmed): документированные остатки подтверждены ревью (vault-кап может сработать уже в одном запросе; >4MB raw-скан и forced-boundary 64 KiB в degraded-режиме) — не новые утечки, оставлены в `docs/security.md`.

### Added
- Плагин: повторный probe с backoff и reuse после `EADDRINUSE` (гонка активаций), периодический watchdog переиспользованного экземпляра (unref, warn без авто-рестарта), disposer закрывает listener при сбое логирования после старта.
- Плагин: проброс `skippedShort`/`skippedComment` из `loadWarnings` в лог (вместо «not loaded: undefined»); проверка формы health-маркера (ok/guard/mode/version) и документированный остаток про аутентификацию.
- `Makefile`: `health` уважает `PORT` (`make health PORT=8788`).
- `files` в `package.json` дополнен `Makefile`, `AGENTS.md`, `commands/` (README-ссылки и `make`-команды работают в packed-установке); `config.json`/`audit.jsonl`/`test/` по-прежнему не публикуются.
- Документация: `configPath` и row-конфиг плагина (README/operations), установка бандла через Plugins/`install_bundle` вместо ручной правки профиля (P2-13), покрытие тестов плагина (P2-9), новые лимиты и trade-offs в `docs/security.md`.

### Tests
- Эфемерные порты в `test/plugin.test.js` — параллельные прогоны больше не конфликтуют; покрыты EADDRINUSE, redirect-проба, матрица `cfg.mode`×`health.mode`, гонка активаций, фантомный listener, watchdog, skip-счётчики, отсутствие утечки содержимого configPath, `port:0`.
- Регресс-тесты на каждую находку во всех модулях: **242 теста / 242 pass / 0 fail / 0 skip** (`make test`, финальная приёмка); +111 к 131: раунд 3 — +95 (core-round3 32, mask-round3 23, sse-round3 23, server-round3 20, plugin +13), независимое ревью round3b — +16 (core +3, server +2, sse +4, mask +7).

## [2.0.0] — 2026-11-26
Полный аудит безопасности (5 субагентов + динамические пробы) и ремедиация всех HIGH/MEDIUM находок. Приёмка: `make test` 131/131.

### Breaking
- `/v1/tools/*` больше не идёт по умолчанию на `api.deepseek.com`: без `upstreams.tools.baseURL` маршрут отвечает **403 (fail-closed)**. Настройте хост провайдера, чьи ключи используются.
- Строгая валидация конфига: `blockTypes` — только известные типы (неизвестный → ошибка старта), `baseURL` — валидный http/https URL, типы/диапазоны полей проверяются; неизвестные ключи → warning.
- DSH-плагин переиспользует внешний экземпляр только при маркере `guard:'llm-guard'` и `mode:'mask'` (иначе ошибка активации; version mismatch → warn). Чужой `{ok:true}` без маркера → свой сервер / EADDRINUSE fail-closed.

### Security
- **A-1**: односимвольный password из connstring больше не заражает vault — короткие (<6) значения маскируются inline и не попадают в глобальный индекс.
- **A-2**: ReDoS EMAIL устранён (ограниченные квантификаторы `{1,64}`/`{1,253}`); 30 КБ crafted-входа 6006→105 мс.
- **A-3**: квадратичный скан PEM-маркеров устранён (окно 16K + frontier); 256 КБ 1152→9 мс.
- **A-4**: NFKC-амплификация памяти/OOM устранена (чанки Uint32, капы 4M); 8 МБ при 256 МБ heap без OOM.
- **B-7**: секрет из URL больше не попадает в audit (route-префиксы); audit-файл 0600.
- **B-8**: проброс заголовков ограничен allowlist (content-type/authorization/x-api-key/anthropic-*); cookie/referer/x-forwarded-for не уходят.

### Added
- Health-маркер `guard` и `version` в `GET /` для аутентификации reuse.
- Ключи конфига: `maxResponseBytes` (64 MiB), `bodyTimeoutMs` (30 с), `maxConcurrentRequests` (128).
- Ротация audit.jsonl (10 MiB → .1), fail-soft запись (ошибка диска не роняет прокси).
- Инлайн-комментарии и счётчики skipped в secretFiles; `loadWarnings` логируются плагином.
- Покрытие маскирования: model/stop/prediction/service_tier/audio.voice, tool id/name/tool_call_id, mcp_servers.authorization_token, image_url.url (кроме data:); restore content-массивов и tool name/id.
- CHANGELOG.md, семантическое версионирование 2.0.0.

### Fixed
- **B-1**: Aho-Corasick пересобирается амортизированно (geometric-delta), не на каждый register; 800 ключей 583→50 мс.
- **B-3**: placeholder'ы не маскируются повторно (фильтр перекрытий служебного алфавита).
- **B-4**: аргументы tool-call маскируются без пересборки JSON — числа/ключи/дубли/порядок байт-в-байт.
- **B-5**: таймаут SSE посреди стрима → error-кадр + `aborted` audit (не тихий обрыв).
- **B-9**: raw-fallback SSE восстанавливает placeholder'ы (клиент не видит `[[GUARD_…]]`).
- **B-10**: относительные secretFiles/auditFile резолвятся от каталога конфига; configPath — от каталога пакета.
- **B-11**: `close()` + `closeAllConnections()` — выгрузка плагина не висит на активном стриме.
- **S-1**: flush-кадр SSE сохраняет choices-обёртку (хвост доходит), usage в одном кадре.
- S-3…S-7: null-кадры, CR-терминаторы, multi-line data, лимит строки/события 16 MiB.
- S-6/S-10: expect/Connection-токены, CL-precheck 413, таймаут тела 408, semaphore 503.
- R-8/R-9: non-2xx JSON restore с экранированием; невалидный messages → 400 (не 500).
- EADDRINUSE при старте отклоняет Promise (чистый fail-closed, не uncaught).

### Tests
- 88 → **131** (+43 regression-теста на каждую находку).

## [1.0.0] — 2026-11-26
Первый выпуск: локальный LLM reverse-proxy с маскированием секретов/PII (zero-dep Node ESM).
- Детект (правила + Aho-Corasick + Unicode NFKC + энтропия opt-in), vault со случайными id placeholder.
- Маскирование/restore обоих протоколов (OpenAI/Anthropic), SSE holdback, tool-call аргументы.
- DSH-бандл плагин с гибридным запуском (авто-старт в хосте / reuse ручного экземпляра).
- 85→88 тестов, config.example.json, документация.

[2.2.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v2.2.0
[2.1.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v2.1.0
[2.0.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v2.0.0
[1.0.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v1.0.0
