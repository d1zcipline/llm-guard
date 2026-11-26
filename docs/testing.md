# Тестирование llm-guard (и самой обвязки)

По курсу Harness_ru: тестируем не продукт, а обвязку. `make test` — 131 тест, без сетевых вызовов к модели (mock-upstream).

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
- plugin.test.js — DSH-плагин: свой запуск/закрытие, reuse только своего guard (маркер guard=llm-guard, mode=mask, версия; иначе ошибка активации или warn), чужой {ok:true} → свой сервер (EADDRINUSE fail-closed), configPath от каталога пакета, warnings secretFiles.
- Regression ремедиации: detect-hardening (A-1…A-4/B-1…B-3/C-10), mask-sse-hardening (B-4/B-9/C-8/C-9/R-7/S-1/S-3…S-7), server-hardening (B-5…B-11/S-6…S-12/R-8/R-9), plugin (reuse/маркер/mode/version/configPath).

## Золотая задача (canary)
Живой прогон через DSH на обоих маршрутах: `commands/canary-run.md`. Критерий: audit masked>0 и 200; echo в tool-call получил реальный canary.

## Правило
Нашёл баг — добавь regression-тест, падающий на старом коде, потом чини. Не скипать и не удалять тесты.