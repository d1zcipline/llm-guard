# Тестирование llm-guard (и самой обвязки)

По курсу Harness_ru: тестируем не продукт, а обвязку. `make test` — 370 тестов (348 ядра + 22 Pi-extension), без сетевых вызовов к модели (mock-upstream).

## Карта тестов
- detect.test.js — правила, vault, энтропия, allowlist, приоритеты. FP-проверка ручная (корпуса в репозитории нет).
- detect-hardening.test.js — Unicode (NFKC/Cf), ReDoS-гейты, Aho-Corasick-производительность, коллизии placeholder (через `_newId`-шов), кэш allowlist, warning'и secretFiles.
- vault-random-id.test.js — случайные id placeholder: уникальность между vault, стабильность внутри, отказ от sha256-детерминизма, рестарт забывает, roundtrip.
- mask.test.js — round-trip обоих протоколов, JSON-экранирование, непокрытые поля.
- mask-sse-hardening.test.js — расширенное покрытие полей (tools/functions/metadata/...), finish_reason без delta, usage в одном кадре, tool_call id/name, умный holdback.
- sse.test.js — split-chunk (1 символ), порядок stop/finish, thinking/input_json_delta.
- server-hardening.test.js — валидация/дефолты конфига, 504 для models/files, audit secretFiles на старте, blockTypes→400, ошибка детектора→500, инвариант «audit без секретов/auth».
- server-regression.test.js — stream:true при JSON upstream. Abort-тест — в integration.
- server-round4.test.js — `.guard-token`: генерация (64 hex, 0600), идемпотентность и параллельные старты, предсозданный файл, malformed → fail-closed, public health без эха токена, challenge-response: `authProof` только для валидного `x-guard-challenge` и совпадает с HMAC, токен не уходит upstream/в audit, `x-guard-token` больше не принимается.
- integration.test.js — mock-upstream: egress/restore, files/tools-upstream, 403/413/504, обрыв клиента, retry-after/x-request-id, non-JSON 200, restore-fallback, audit-режим.
- plugin.test.js — DSH-плагин: свой запуск/закрытие, reuse только своего guard (валидная форма health: guard=llm-guard, mode, версия; иначе ошибка активации или warn), матрица `cfg.mode`×`health.mode` (audit↔audit reuse, mask↔audit ошибка), чужой `{ok:true}` и неполный маркер → свой сервер / EADDRINUSE fail-closed, redirect-проба без перехода, гонка двух активаций (reuse вместо EADDRINUSE), фантомный listener при сбое логгера, watchdog переиспользованного guard, skip-счётчики secretFiles, отсутствие утечки содержимого configPath в JSON-ошибке, отказ `port:0`, configPath от каталога пакета. Round4 (A2): reuse только при совпадении challenge-response proof (HMAC от токена `.guard-token` и свежего nonce; токен по сети не ходит), нет файла/нет proof/неверный ключ → fail-closed, статичный скваттер с `authProof`/`authenticated:true` не переиспользуется, replay старого proof отвергается, дореличный (<2.2.0) ручной экземпляр не переиспользуется, watchdog шлёт свежий nonce и замечает потерю аутентификации. Порты эфемерные (`listen(0)`), конфиги — с per-process именами: файл можно гонять параллельно с другими прогонами (P2-9). R4-REV-03: тесты изолированы через `LLM_GUARD_TOKEN_FILE` (tmp-файл per-run) и никогда не читают/не перезаписывают/не удаляют боевой `<package>/.guard-token`.
- Regression ремедиации: detect-hardening (A-1…A-4/B-1…B-3/C-10), mask-sse-hardening (B-4/B-9/C-8/C-9/R-7/S-1/S-3…S-7), server-hardening (B-5…B-11/S-6…S-12/R-8/R-9), plugin (reuse/маркер/mode/version/configPath).
- detect-entropy-precision.test.js — энтропия (G4): URL/пути не считаются секретом, base64/base64url с сигнилами и смешанные токены детектятся, allowlist снимает npm-integrity.
- generic-assign.test.js — присваивания в стиле .env маскируются (G1), ключевое слово внутри слова не срабатывает, code-like значение маскируется только inline (G5), ключ JSON — тоже inline.
- mask-attachments.test.js — текстовые вложения (G2): base64 `text/*`/JSON декодируется, маскируется и кодируется назад; image и не-UTF-8 остаются непрозрачными; data:-URL с текстовым media type.
- mask-security.test.js — секретоподобные значения в протокольных слотах маскируются (S2) без порчи валидных enum, «отравленный» vault не ломает запрос, секретоподобные ключи tool-аргументов (S3).
- mask-round3.test.js — citations/annotations и неизвестные листья в обе стороны (RT2-01/04), двойной restore значения с placeholder-литералом, maskKey fail-closed (R3-REV-12).
- routes.test.js — именованные маршруты `/r/<name>`: свой upstream, `models` спрашивает тот же upstream, неизвестный маршрут 404, чужой протокол 403, `pi-routes` пишет/снимает baseURL в models.json.
- server-budget.test.js — агрегатный бюджет in-flight тела (S4): следующий запрос получает 503, квота возвращается после ответа.
- server-round3.test.js — caps и транспорт (R2-SRV-01…12): 502 на огромный ответ upstream, encoded separators, 0600 на audit и ротации, origin вместо baseURL в audit, HEAD/204/304, 408 на тело, Host/Origin.
- core-round3.test.js — O(n²)-перекрытия и delta-скан (R3-CORE-01…): сверка с наивной реализацией, span-dense EMAIL через деградированный путь, auto­maton rebuild, линейность EMAIL, PEM-окно, NFKC-маппинг, категории vault.
- core-round4.test.js — тела больше `MAX_NORM_INPUT` нормализуются чанками (обфускация не обходит детект), ASCII идёт быстрым путём, токены на границе чанка, холодный restore-store.
- sse-round3.test.js — не-data кадры и префиксы, поля вне `choices[].delta` (SSE2-1/2), обрезанный поток без половины placeholder (SSE2-3), отсутствующий `index`, кап каналов, backpressure/stall, `[DONE]` с хвостом, `__proto__`.
- plugin-ops.test.js — инструмент `llm_guard`: `init-config` (0600, без перезаписи), понятная ошибка без конфига, `routeSummary`, doctor-находки через инструмент, `apply-overrides` без `configEditor`/с ним, `remove-overrides`.
- doctor.test.js — `make doctor`: configHash стабилен по порядку ключей, находка config-drift (health несёт fingerprint запущенного конфига), CLI-кейсы (нет конфига → exit 1, fail-closed на мёртвом порту, verified guard → exit 0, DSH-профиль считается guard-маршрутом, `--json` без токена).
- canary.test.js — `make canary`: маскирование у upstream и restore в ответе на обоих протоколах, SSE-порядок, exit 0.
- setup.test.js — `make setup`: валидный конфиг из флагов (0600), отказ без `--force`, backup 0600 и сохранение незатронутых настроек, невалидный upstream → файл не тронут.
- pi-extension/test/install.test.js — `make pi-install`: symlink, сгенерированный конфиг без порта, идемпотентность, отказ от чужой директории/чужого symlink, `--dry-run`, `--uninstall` не трогает models.json.
- pi-extension/test/extension-auth.test.ts (+6) — порт из guard config при отсутствии явного, уведомление о расхождении с models.json, `/guard setup`, `/guard on|off` (маршруты Pi через helper), футер `setStatus` (up/down, очистка на shutdown), TAB-дополнение подкоманд.
- pi-extension/test/install.test.js (+5) — `--package` через подставной `pi` (argv `install`/`remove` с путём пакета), понятная ошибка без `pi`.
- Раунд 4 (+30 к предыдущему итогу: core-round4 12, server-round4 11, plugin +7): server-round4 (challenge-response `.guard-token`: генерация/идемпотентность/0600, `authProof` только для валидного `x-guard-challenge`, `x-guard-token` не принимается), core-round4 (cold restore-store, chunked-нормализация >4M), plugin round4-кейсы (reuse только при верном challenge-response proof, статичный скваттер/replay → отказ, fail-closed без токена, watchdog fresh nonce).
- Раунд 3 (+111 регресс-тестов: 95 в раунде, 16 в round3b): core-round3 32 (O(n²)-перекрытия, delta-скан, placeholder-overlap, PEM-окно/потоковый walk, NFKC, vault-гигиена, энтропия в normalized-пути), mask-round3 23 (citations/annotations, generic string leaves, протокольные enum, контекстные бинарные исключения, JSON-ключи, maskKey fail-closed), sse-round3 23 (не-data кадры, кап каналов, backpressure/stall, [DONE]-trailing, __proto__), server-round3 20 (encoded separators, Host/Origin/trailing dot, audit origin, caps, HEAD/204/304), plugin +13 (матрица режимов, гонки, watchdog, ошибки конфига).

## Золотая задача (canary)
Локальная проверка без ключей: `make canary` — mock-upstream видит placeholder, клиент получает секрет обратно, SSE-порядок цел (оба протокола). Живой прогон через DSH на обоих маршрутах: `commands/canary-run.md`. Критерий: audit masked>0 и 200; echo в tool-call получил реальный canary.

## Правило
`test/.tmp` — per-run конфиги, mock-логи и audit-файлы стендов; suites их за собой не убирают, поэтому `make test` начинается с `make clean` (`rm -rf test/.tmp`). За прогон остаётся ~130 файлов, между прогонами мусор не накапливается.

Нашёл баг — добавь regression-тест, падающий на старом коде, потом чини. Не скипать и не удалять тесты. Стенды поднимай на эфемерных портах (`listen(0)`) и с уникальными per-process именами временных конфигов — иначе параллельные прогоны (несколько воркеров, два `make test`) конфликтуют и дают ложные падения.