# Changelog

Формат — [Keep a Changelog](https://keepachangelog.com/ru/1.1.0/), версионирование — [SemVer](https://semver.org/lang/ru/).
Версия видна в health (`GET /` → `version`) и берётся из `package.json`; git-теги `vX.Y.Z`.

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

[2.1.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v2.1.0
[2.0.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v2.0.0
[1.0.0]: https://github.com/d1zcipline/llm-guard/releases/tag/v1.0.0
