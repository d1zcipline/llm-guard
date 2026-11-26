# Changelog

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версионирование — [SemVer](https://semver.org/lang/ru/).
Версия видна в health (`GET /` → `version`) и берётся из `package.json`; git-теги `vX.Y.Z`.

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

[2.0.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v2.0.0
[1.0.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v1.0.0