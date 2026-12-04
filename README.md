# llm-guard — локальный LLM-прокси с маскированием секретов

Reverse-proxy между DSH (или любым OpenAI/Anthropic-клиентом) и провайдером: детектит секреты/PII в исходящих запросах, заменяет их placeholder'ами `[[GUARD_TYPE_8-16hex]]` и восстанавливает реальные значения в ответах, включая SSE-стриминг и аргументы tool-call. Реальные креды не уходят провайдеру; инструменты агента получают реальные значения. Это защита от случайной утечки, не строгая граница от adversarial-агента.

Node ≥ 22, zero-dep ESM. DSH-бандл: `index.js` + `cordis.patch.yml` (dsh ^0.2.3-alpha.2); `locale/{en,ru}.json` — название/описание плагина в UI DSH, `icon.svg` — иконка.

## Документация
Единый источник правды по каждой теме — профильный док; README только вводит в проект.
- [AGENTS.md](AGENTS.md) — контракт агента.
- [docs/architecture.md](docs/architecture.md) — поток данных, маршруты и коды ответов, детект, placeholder/vault-механика, SSE, покрытие полей.
- [docs/operations.md](docs/operations.md) — запуск/остановка, полный справочник config, reuse ручного экземпляра, audit, интеграция DSH, fallback.
- [docs/security.md](docs/security.md) — модель угроз, границы защиты, vault trade-off, аутентификация reuse, остаточные риски.
- [docs/testing.md](docs/testing.md) — карта 272 тестов, canary, правило regression.
- [docs/DETAIL.md](docs/DETAIL.md) — feature-картинка страницы бандла в DSH (русская версия: [docs/DETAIL.ru.md](docs/DETAIL.ru.md)).
- [commands/](commands/) — процедуры с критерием приёмки: add-rule, canary-run, review-diff.
- [docs/skill-setup.md](docs/skill-setup.md) — skill `llm-guard-setup` для агента; инструмент `llm_guard` (status/doctor/init-config).
- [CHANGELOG.md](CHANGELOG.md) — история релизов (Keep a Changelog, SemVer).

## Быстрый старт
Два режима, могут сочетаться.

### DSH-плагин — пошагово
1. **Установка:** Plugins → Add plugin → локальная директория пакета (или `plugin_manager install_bundle`). DSH сам пишет профиль; профильные файлы руками не редактируйте. Тумблер — в Plugins.
2. **Конфиг:** `cp config.example.json config.json` в каталоге пакета; оставьте дефолтные `upstreams.*.baseURL` или укажите свой шлюз (и `secretFiles` при необходимости). Без config.json активация плагина падает.
3. **Маршруты:** Settings → Models → провайдер → Edit → Customized settings → Base URL (ru: Настройки → Модели → … → Индивидуальные настройки → Базовый URL): Anthropic-протокол → `http://127.0.0.1:8787`, OpenAI-совместимый → `http://127.0.0.1:8787/v1` (api `openai-completions`). DSH сам пишет это в patch профиля (строки `llm-deepseek` и `llm-pi-ai`) — профильные файлы руками не редактируйте. Ключи DSH подставляет сам, прокси пробрасывает их upstream. OAuth-маршруты (аккаунт-провайдеры) через прокси не идут.
4. **Проверка:** из каталога пакета `make health` (при другом port: `make health PORT=8788`) — только «прокси жив»; маскирование доказывает живой canary — `commands/canary-run.md`.

Агенту в новой сессии доступны инструмент `llm_guard` (status/doctor/init-config/apply-overrides/remove-overrides) и skill `llm-guard-setup` — настройка без чтения исходников; override маршрутов автоматизируется только по явной просьбе. Прокси поднимается вместе с DSH и гасится при выгрузке; уже запущенный ручной экземпляр переиспользуется только после challenge-response аутентификации (`docs/security.md`). Выключенный плагин + оставленный baseURL-override = запросы падают (fail-closed) — держите ручной экземпляр или уберите override. Смена config.json требует рестарта прокси (vault очищается, старые placeholder'ы не восстановятся). Защита best-effort: passthrough-маршруты (`/v1/files*`, `/v1/tools/*`), кодированные и семантические секреты не сканируются — границы в `docs/security.md`. Подробности — `docs/operations.md`. Fallback: убрать override у маршрута → он снова прямой; переключение модели в пикере — мгновенно.

### Вручную (Rex/любой терминал)
`cp config.example.json config.json`, задайте свои `upstreams.*.baseURL`, затем:
```
make start            # слушает 127.0.0.1:8787 (config.port), foreground; остановить — Ctrl+C
make health           # проверка (при другом port: make health PORT=8788)
make test             # 332 теста ядра + 5 тестов Pi-extension; make quick — быстрая юнит-петля
```
Ручной экземпляр переживает перезапуск DSH и должен работать во время защищённых сессий.

## config.json — минимум
Шаблон — `config.example.json`; локальный `config.json` в .gitignore. Конфиг читается один раз при старте: правка требует перезапуска прокси (он очищает vault); невалидный конфиг → ошибка старта.
- `port` (8787), `mode` — `mask` (по умолчанию, fail-closed) | `audit` (только лог, трафик не меняется).
- `upstreams.openai/anthropic.baseURL` — реальные endpoint'ы; `upstreams.tools.baseURL` — обязателен для `/v1/tools/*` (без него 403).
- `secretFiles` — файлы секретов пользователя (.env/ini/raw); читает только сам прокси, агент их не читает.
- `allowlist`, `blockTypes`, `enableEntropy` (opt-in, по умолчанию false), лимиты/таймауты (`maxBodyBytes`, `maxResponseBytes`, `upstreamTimeoutMs`, `bodyTimeoutMs`, `maxConcurrentRequests`), `auditFile`.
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

Для Pi: `make pi-on` (нативные провайдеры `deepseek` и `qwen-token-plan-individual` начинают смотреть в свои маршруты), `make pi-off` (вернуть прямые endpoint'ы), `make pi-status`. Helper хранит исходные baseURL в `~/.pi/agent/models.guard-state.json`, делает backup и не трогает модели/ключи. Временный второй экземпляр на другом порту: `--port 8788`.

### Автозапуск из Pi
`pi-extension/` — глобальное расширение Pi: поднимает guard при первом открытии сессии и гасит, когда завершился последний процесс Pi. Refcount — PID-файлы в `$TMPDIR/llm-guard-pi-<uid>-<port>/`; останавливается только экземпляр, который расширение само стартовало (ручной/DSH-инстанс не трогается); при `make pi-off` расширение не стартует, потому что в `models.json` нет `/r/`. Установка:
```sh
mkdir -p ~/.pi/agent/extensions
ln -s "$PWD/pi-extension" ~/.pi/agent/extensions/llm-guard
```
Настройки — `pi-extension/config.json` (`dir`, `port`, `node`, `manage`, `models`); файл опционален: без него `dir` — родитель realpath symlink'а, `port` — 8788 (шаблон — `config.example.json`). Порт расширение использует только после challenge-response proof с `<dir>/.guard-token`: чужой процесс с поддельным health логируется как `foreign process`, показывается ошибкой и не убивается, а `guard up` не пишется. `/guard` в Pi показывает health, верификацию (`verified=yes/no`), число активных сессий и owner; лог — `$TMPDIR/llm-guard-pi-<uid>-<port>/guard.log` (0600).
## Безопасность — кратко
- Значения секретов и auth-заголовки НИКОГДА не логируются: audit.jsonl — только типы/счётчики/placeholder-id.
- Vault в памяти и капнут по размеру; перезапуск теряет карту (рестарт между сессиями рекомендуется). Eviction и trade-off — `docs/security.md`.
- Reuse ручного экземпляра — только при challenge-response proof от `.guard-token` (HMAC по свежему nonce); токен по сети не передаётся. Механика и принятые остатки — `docs/security.md`.
- Модель должна вернуть placeholder дословно; пересказ не восстанавливается.
- Не сканируются passthrough-маршруты, бинарные поля, base64/кодированные и семантические секреты; энтропия opt-in. Границы защиты — `docs/security.md`.

## Проверено
332 теста ядра (`make test`: детект/Unicode/ReDoS, mask/restore обоих протоколов, SSE, вложения, энтропия, интеграция с mock-upstream, валидация конфига, fail-closed, audit, DSH-плагин) + 5 тестов Pi-extension (challenge-response, скват порта, права лога) + живой canary через DSH на обоих протоколах (`commands/canary-run.md`). Карта тестов — `docs/testing.md`.
