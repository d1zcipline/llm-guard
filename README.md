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
- [commands/](commands/) — процедуры с критерием приёмки: add-rule, canary-run, review-diff.
- [CHANGELOG.md](CHANGELOG.md) — история релизов (Keep a Changelog, SemVer).

## Быстрый старт
Два режима, могут сочетаться:
- **DSH-плагин:** установка бандла — Plugins → Add plugin (локальная директория пакета) или `plugin_manager install_bundle`; DSH сам пишет профиль, не редактируйте профильные файлы руками. Прокси поднимается вместе с DSH и гасится при выгрузке; уже запущенный ручной экземпляр переиспользуется только после challenge-response аутентификации (`docs/security.md`). Тумблер — в Plugins.
- **Вручную (Rex/любой терминал):** `cp config.example.json config.json`, задайте свои `upstreams.*.baseURL`, затем:
```
make start            # слушает 127.0.0.1:8787 (config.port), foreground; остановить — Ctrl+C
make health           # проверка (при другом port: make health PORT=8788)
make test             # все 272 теста; make quick — быстрая юнит-петля
```
Ручной экземпляр переживает перезапуск DSH. Прокси должен работать во время защищённых сессий: выключенный плагин + оставленный baseURL-override = запросы падают (fail-closed) — держите ручной экземпляр или уберите override.

В DSH baseURL-override маршрутов провайдеров направьте на прокси (Anthropic → `http://127.0.0.1:8787`, OpenAI-совместимый → `http://127.0.0.1:8787/v1`, api `openai-completions`) через поддерживаемую конфигурацию профиля/пресета. Ключи DSH подставляет сам, прокси пробрасывает их upstream. OAuth-маршруты (аккаунт-провайдеры) через прокси не идут. Подробности — `docs/operations.md`. Fallback: убрать override у маршрута → он снова прямой; переключение модели в пикере — мгновенно.

## config.json — минимум
Шаблон — `config.example.json`; локальный `config.json` в .gitignore. Конфиг читается один раз при старте: правка требует перезапуска прокси (он очищает vault); невалидный конфиг → ошибка старта.
- `port` (8787), `mode` — `mask` (по умолчанию, fail-closed) | `audit` (только лог, трафик не меняется).
- `upstreams.openai/anthropic.baseURL` — реальные endpoint'ы; `upstreams.tools.baseURL` — обязателен для `/v1/tools/*` (без него 403).
- `secretFiles` — файлы секретов пользователя (.env/ini/raw); читает только сам прокси, агент их не читает.
- `allowlist`, `blockTypes`, `enableEntropy` (opt-in, по умолчанию false), лимиты/таймауты (`maxBodyBytes`, `maxResponseBytes`, `upstreamTimeoutMs`, `bodyTimeoutMs`, `maxConcurrentRequests`), `auditFile`.
Полный справочник с капами и валидацией — `docs/operations.md`. Плагин читает из row-конфига только `configPath` (путь к config.json).

## Маршруты — кратко
`POST /v1/chat/completions` → openai и `POST /v1/messages` → anthropic (маскирование + restore, SSE holdback); `GET /v1/models` → openai; `GET /` — публичный health; `/v1/files*` и `/v1/tools/*` — passthrough БЕЗ сканирования; прочие POST → 403 (fail-closed). Коды ответов, таймауты, backpressure, защита Host/Origin — `docs/architecture.md`.

## Безопасность — кратко
- Значения секретов и auth-заголовки НИКОГДА не логируются: audit.jsonl — только типы/счётчики/placeholder-id.
- Vault в памяти и капнут по размеру; перезапуск теряет карту (рестарт между сессиями рекомендуется). Eviction и trade-off — `docs/security.md`.
- Reuse ручного экземпляра — только при challenge-response proof от `.guard-token` (HMAC по свежему nonce); токен по сети не передаётся. Механика и принятые остатки — `docs/security.md`.
- Модель должна вернуть placeholder дословно; пересказ не восстанавливается.
- Не сканируются passthrough-маршруты, бинарные поля, base64/кодированные и семантические секреты; энтропия opt-in. Границы защиты — `docs/security.md`.

## Проверено
272 теста (`make test`: детект/Unicode/ReDoS, mask/restore обоих протоколов, SSE, интеграция с mock-upstream, валидация конфига, fail-closed, audit, DSH-плагин) + живой canary через DSH на обоих протоколах (`commands/canary-run.md`). Карта тестов — `docs/testing.md`.
