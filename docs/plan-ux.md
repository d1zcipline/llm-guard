# План: UX установки и настройки llm-guard в DSH и Pi

Рабочий план, а не документация пользователя. Продолжение `llm-guard-dsh-integration-plan.md`
(этапы 1–6 того плана закрыты к 2.3.0, остаток — живая панель статуса в DSH). Здесь только
то, что мешает сегодня, с файлами и критериями приёмки.

Версия на момент составления: 2.5.0, `make test` — 337/337. Этапы 1–7 реализованы в 2.6.0, этап 8 — в 2.7.0 (`make test` — 368/368).

## Что уже есть (не переделывать)
- Метаданные бандла (`locale/*.json`), `docs/DETAIL.md` + `preview.svg`.
- `init-config` (создание config.json атомарно, без перезаписи), дружелюбные ошибки активации.
- `doctorFindings` / `guardStatus` и инструмент `llm_guard` (`status`, `doctor`, `init-config`, `apply-overrides`, `remove-overrides`).
- Skill `llm-guard-setup` (встроенный, `docs/skill-setup.md`).
- Settings-страница DSH: инструкция, форма `configPath` (`client.js`), claim через `plugins.row.config`.
- Именованные маршруты `/r/<name>`, helper `scripts/pi-routes.mjs` (`make pi-on|pi-off|pi-status`).
- Pi-extension: lifecycle по refcount, challenge-response, ownership, `/guard` (только статус).

## Где пользователь спотыкается (проверено по коду 2.5.0)

### Pi
| # | Проблема | Где |
|---|---|---|
| 1 | Два независимых порта: прокси берёт `config.port` (8787), расширение — `pi-extension/config.json` с дефолтом 8788, `pi-routes` пишет `config.port`. Свежий `make pi-on` даёт `:8787/r/...`, а `routingEnabled()` ищет `:8788/r/` → guard не стартует, запросы падают fail-closed без внятной причины. | `pi-extension/index.ts:26`, `:101`; `scripts/pi-routes.mjs:79` |
| 2 | Установка только руками (`mkdir` + `ln -s`). Копия вместо symlink молча ломает `resolveGuardDir`; нет проверки, что `dir` резолвится и что конфиг прокси существует. | `pi-extension/README.md`, `pi-extension/index.ts:16` |
| 3 | `/guard` умеет только показывать статус. После правки `config.json` применить её можно только выйдя из Pi; `on/off` без терминала недоступны. | `pi-extension/index.ts:323` |
| 4 | Тексты notify — русские хардкодом при любой локали Pi. | `pi-extension/index.ts:54` |

### DSH
| # | Проблема | Где |
|---|---|---|
| 5 | Живого статуса в UI нет (BACKLOG: нужны Typert-дескрипторы). Какие маршруты защищены и жив ли guard — только через `llm_guard` или `make health`. | `docs/operations.md`, `client.js` |
| 6 | Правка `config.json` (upstreams/secretFiles/лимиты) при живом прокси молча не применяется: расхождение ловится только по `mode` (находка `mode-mismatch`). | `index.js:65-78` |
| 7 | Шаг «Base URL» — 4 уровня меню на каждый провайдер, URL набирается руками. | `client.js` (шаг 3), `README.md` |
| 8 | «Маскирование работает» доказывает документ-процедура, а не команда. | `commands/canary-run.md` |
| 9 | Расхождение счётчиков тестов в доках (README 332/5, CHANGELOG 337). | `README.md:35,78` |

## Этапы

Порядок обязателен: 1–4 дают «работает с нуля», 5–7 — полировка. Каждый этап — отдельный
коммит ≤300 строк, между этапами `make quick`, в конце `make test` = 0.

### Этап 1 — единый порт и установщик Pi (P0, ~150 строк)
Проблемы 1, 2.
1. Источник истины для порта: явный `pi-extension/config.json` → `port` из `<guardDir>/config.json` → 8788.
   При расхождении с `/r/`-baseURL в `models.json` — error-notify: «models.json смотрит на :N,
   расширение на :M; guard не стартует — запустите /guard setup».
2. `scripts/pi-install.mjs` + `make pi-install`: создаёт `~/.pi/agent/extensions`, ставит symlink
   (отказ, если на месте symlink'а не-symlink), генерирует `pi-extension/config.json`
   (`dir` = realpath, `port` из конфига прокси), проверяет Node ≥22, наличие `config.json`
   прокси и `models.json`, печатает следующий шаг. `make pi-uninstall` убирает symlink;
   `models.json` не трогает (для этого `make pi-off`).
3. `pi-extension/config.json` остаётся локальным (.gitignore уже покрывает); шаблон — `config.example.json`.

Приёмка: тесты на приоритет порта и на mismatch-notify; на изолированном `PI_CODING_AGENT_DIR`
install дважды идемпотентен; `make pi-off && make pi-on` + новая сессия Pi → `/guard` = `up verified=yes`.

### Этап 2 — `/guard` как пульт (P0, ~180 строк)
Проблема 3.
`/guard on|off|restart|setup`:
- `on`/`off` — те же правила, что у `pi-routes` (общая функция, не копия); печатают, что изменено.
- `restart` — стоп только собственного инстанса + старт: единственный способ применить правку
  `config.json` без выхода из Pi.
- `setup` — компактный doctor: конфиг найден, `routes.piProvider` есть, порт совпадает,
  guard up/verified; находки с рецептами.
- `/guard` без аргумента — текущее поведение (health, verification, sessions, owner, log).

Приёмка: тесты на разбор аргументов и на `on`/`off` при отсутствии guard; вручную: правка
`mode` → `/guard restart` → health отдаёт новый mode; `off` при живом guard оставляет его
(ownership не нарушается).

### Этап 3 — `make doctor` (P1, ~150 строк)
Проблема 5 (частично).
`scripts/doctor.mjs`: один человеческий диагноз вместо `make health` + `pi-status` + чтения docs.
- Переиспользует чистую `doctorFindings` из `index.js` (не дублировать логику).
- Дополнительно read-only: строки DSH-профиля и `~/.pi/agent/models.json` → «маршрут смотрит /
  не смотрит на guard».
- Вывод — находки с рецептами, exit ≠ 0 при severity=error.

Приёмка: тесты на findings (нет конфига, guard мёртв + fail-closed, audit-mode, нет токена);
запуск на текущем окружении → 0 errors; значения секретов и токен в вывод не попадают.

### Этап 4 — config drift (P1, ~60 строк)
Проблема 6.
Health отдаёт `configHash` (sha256 нормализованного конфига, без значений секретов) и `startedAt`;
`doctorFindings`/`status` сравнивают с файлом → находка «config.json изменён после старта:
рестарт применит, vault очистится». Сейчас молча теряются правки upstreams/secretFiles/лимитов.

Приёмка: тест находки; проверка, что в health/audit нет путей `secretFiles` и значений;
`make test` без регрессий протокола (health — публичный `GET /`).

### Этап 5 — DSH-страница без новых мостов (P1, ~80 строк)
Проблемы 5, 7.
`client.js`:
- кнопки «Скопировать Base URL» для обоих протоколов (`http://127.0.0.1:<port>`, `/v1`);
- блок «сейчас» из уже доступных данных формы (`configPath` пуст/задан);
- ссылка на `make doctor` и на `commands/canary-run.md`;
- рядом с инструкцией — явное «выключение плагина при оставленных override = fail-closed,
  сначала remove-overrides».
Живую панель статуса не делаем (Typert-дескрипторы, отдельное решение).

Приёмка: en/ru, light/dark, 390px без overflow; `make test` (включая plugin-ops) зелёный.

### Этап 6 — `make canary` без ключей (P2, ~150 строк)
Проблема 8.
`scripts/canary.mjs`: поднимает локальный mock-upstream (фикстуры уже есть в `test/`), шлёт запрос
с искусственным секретом, проверяет «замаскировано на upstream, восстановлено в ответе, порядок
SSE не нарушен» на обоих протоколах. Exit 0 + строка-отчёт `masked=N restored=N sse=ok`.

Приёмка: работает без сети и без ключей; в отчёте нет значений секрета.

### Этап 7 — setup-wizard, доки, счётчики (P2)
Проблемы 7, 9 и ручное редактирование JSON.
1. `scripts/setup.mjs`: интерактивно порт/mode/upstreams/secretFiles; запись только после
   `loadConfig`, существующий конфиг — backup 0600. Zero-dep (`readline`), есть неинтерактивные
   флаги (`--port --mode --openai --anthropic --yes`) — тогда тестируется как обычный скрипт.
2. `INSTALL.md`: три шага для DSH и три для Pi; README сократить до введения и ссылок.
3. Свести счётчики тестов в README к фактическим.

Приёмка: wizard не пишет невалидный конфиг (тест на обрезанный/невалидный ввод); повторный
запуск делает backup; `make test` зелёный.

### Этап 8 — контракт расширений Pi (P1, ~120 строк)
Прочитаны `docs/extensions.md`, `docs/packages.md` и примеры (`status-line.ts`, `packages.md`) установленного Pi 1.8.0 и main-ветки GitHub.
1. Установка штатным путём: manifest `pi.extensions` в корневом `package.json`, режим `--package` в `pi-install.mjs` (`pi install`/`pi remove`), symlink остаётся fallback'ом.
2. Футер `ctx.ui.setStatus` (up/down/unverified, очистка на shutdown) вместо повторных notify; `notify` — только события.
3. Factory типизирован `ExtensionAPI`, контексты — `ExtensionContext`/`ExtensionCommandContext` (type-only, без зависимостей).
4. `/guard on|off` — async `execFile`, не блокирует TUI; TAB-дополнение подкоманд.
5. `agent_start` не дёргает живой guard; ошибки в каждом handler'е ловятся локально.

Приёмка: `make test` (новые тесты на футер, completions, `--package`); ручная проверка `pi install <repo>` на Pi 1.8.0 в temp-каталоге.

## Порядок и размеры
| Этап | Приоритет | Ценность | Размер |
|---|---|---|---|
| 1. Порт + pi-install | P0 | «работает с нуля» на Pi | ~150 |
| 2. /guard on/off/restart/setup | P0 | правка конфига без выхода из Pi | ~180 |
| 3. make doctor | P1 | один диагноз вместо трёх команд | ~150 |
| 4. config drift | P1 | молчаливые правки конфига | ~60 |
| 5. DSH-страница | P1 | меньше ручного набора URL | ~80 |
| 6. make canary | P2 | «готово» одной командой | ~150 |
| 7. setup-wizard + доки | P2 | без ручного JSON | ~200 |
| 8. Контракт расширений Pi | P1 | официальная установка и UX Pi | ~120 |

## Ограничения и риски
- Zero-dep, без новых зависимостей; ядро прокси (`detect`/`mask`/`sse`) не трогаем.
- `secretFiles` и `.guard-token` не читаются и не печатаются; в `configHash` — только sha256
  файла, не значения. Audit — только типы/счётчики/пути.
- Профиль DSH руками не редактируем; override — только через `configEditor` и по явной просьбе.
  Этап 5 автоматизацию не добавляет.
- Этап 1 меняет дефолт порта у части пользователей: лечится приоритетом «явный конфиг расширения →
  конфиг прокси → 8788» и предупреждением, а не молчаливым переключением.
- Существующие тесты не отключать, skip не помечать; `make test` между этапами = 0.
- Рестарт прокси очищает vault: `restart`/`setup` обязаны предупреждать об этом в тексте.

## Что сознательно не делаем
- Живую панель статуса в DSH (нужны Typert-дескрипторы) — отдельное решение, не этот план.
- Правку профиля DSH из CLI (`make dsh-on`) — риск и нарушение правила «профиль пишет DSH».
- Публикацию в npm, смену публичных API прокси, новые абстракции «на будущее».
- Правку чужих плагинов и пресетов.

## Статус
| Этап | Статус | Что сделано |
|---|---|---|
| 1 | done | порт из guard config, `pi-install`/`pi-uninstall` |
| 2 | done | `/guard on\|off\|restart\|setup` |
| 3 | done | `make doctor` |
| 4 | done | `configHash` + находка `config-drift` |
| 5 | done | кнопки копирования Base URL на странице плагина |
| 6 | done | `make canary` без ключей |
| 7 | done | `make setup`, `INSTALL.md`, счётчики тестов |
| 8 | done | `pi.extensions` + `--package`, футер, типы, async exec, TAB |
