# Тестирование llm-guard (и самой обвязки)

По курсу Harness_ru: тестируем не продукт, а обвязку. `make test` — 85 тестов, без сетевых вызовов к модели (mock-upstream).

## Карта тестов
- detect.test.js — правила, vault, энтропия, allowlist, приоритеты. FP-проверка ручная (корпуса в репозитории нет).
- detect-hardening.test.js — Unicode (NFKC/Cf), ReDoS-гейты, Aho-Corasick-производительность, коллизии placeholder (через `_newId`-шов), кэш allowlist, warning'и secretFiles.
- vault-random-id.test.js — случайные id placeholder: уникальность между vault, стабильность внутри, отказ от sha256-детерминизма, рестарт забывает, roundtrip.
- mask.test.js — round-trip обоих протоколов, JSON-экранирование, непокрытые поля.
- mask-sse-hardening.test.js — расширенное покрытие полей (tools/functions/metadata/...), finish_reason без delta, usage в одном кадре, tool_call id/name, умный holdback.
- sse.test.js — split-chunk (1 символ), порядок stop/finish, thinking/input_json_delta.
- server-hardening.test.js — валидация/дефолты конфига, 504 для models/files, audit secretFiles на старте, blockTypes→400, ошибка детектора→500, инвариант «audit без секретов/auth».
- server-regression.test.js — stream:true при JSON upstream. Abort-тест — в integration.
- integration.test.js — mock-upstream: egress/restore, files/tools-upstream, 403/413/504, обрыв клиента, retry-after/x-request-id, non-JSON 200, restore-fallback, audit-режим.

## Золотая задача (canary)
Живой прогон через DSH на обоих маршрутах: `commands/canary-run.md`. Критерий: audit masked>0 и 200; echo в tool-call получил реальный canary.

## Правило
Нашёл баг — добавь regression-тест, падающий на старом коде, потом чини. Не скипать и не удалять тесты.