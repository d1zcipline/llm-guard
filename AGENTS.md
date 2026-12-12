# Контракт агента — llm-guard

Локальный LLM-прокси: маскирует секреты в исходящих запросах к LLM и восстанавливает их в ответах (включая SSE и аргументы tool-call). Это обвязка (harness), а не продукт — подход из курса [Harness_ru](https://github.com/justxor/Harness_ru).

## Что это за проект
- Node >= 22, ESM. Прокси zero-dep (node builtins); единственная зависимость — `@deepseek-ai/schemastery` для Config-схемы DSH-бандла (ADR `docs/adr-config-schema.md`).
- Карта: `src/` — прокси и общая логика (server, mask, sse, detect, rules, vault, audit, config, overrides, probe, doctor, orca, dsh-compat); `index.js`/`client.js`/`locale/`/`cordis.patch.yml` — DSH-бандл; `pi-extension/` — расширение Pi; `orca-plugin/` — Orca-плагин; `scripts/` — CLI (`doctor`, `dsh-check`, `canary`, `setup`, `pi-routes`, `pi-install`, `orca-install`); `test/` — тесты; `docs/` — документация; `commands/` — процедуры с критерием приёмки.
- Единая точка входа для команд — `Makefile`. Запуск прокси: `make start` вручную (Rex/терминал) или DSH-плагин (`index.js`, бандл через `cordis.patch.yml`); плагин переиспользует уже запущенный экземпляр.
- Конфиг — `config.json`. Секреты пользователя — `secretFiles` (читает только сам прокси, агент их не читает и не печатает).

## Как проверить свою работу
- Быстрая петля: `make quick` — юнит-тесты детекта/mask/sse, < 1 с.
- Полная проверка: `make test` — ядро + Pi-extension + Orca-адаптер (`test/orca.test.js`), включая интеграцию с mock-upstream, regression и CLI (`doctor`/`canary`/`setup`); UI-плагин `orca-plugin/` проверяется отдельно через `make orca-plugin-check`. Вход — `scripts/test.mjs`: он сам перечисляет файлы (каталог-аргумент роняет часть сборок Node: `Cannot find module`) и печатает план с наличием приложений (`pi`, `dsh`, `orca`); Pi-suite без установленного Pi не запускается (причина видна), `make test ARGS=--all` — все suite'ы, `make test ARGS=--strict` — строгий прогон (нет приложения/возможности ОС = падение).
- Совместимость с DSH: `make dsh-check` — манифест (нет `engines.dsh`/peerDependencies), `schemastery`, поверхности бандла, `baseURL`/account в профилях.
- Локальная проверка поведения: `make doctor` (конфиг, verified health, маршруты DSH/Pi/Orca, drift), `make orca-status` (launchd + acp-патч) и `make canary` (маскирование/restore без ключей; mock-upstream). Живой прогон через провайдера — `commands/canary-run.md`.
- Задача сделана, когда `make test` возвращает 0, `make doctor` не даёт находок severity=error и `make dsh-check` не возвращает error; если менялся `orca-plugin/`, дополнительно `make orca-plugin-check` возвращает 0.

## Ограничения (проверяемые)
- Нельзя логировать значения секретов и auth-заголовки: `audit.jsonl` — только метаданные (типы/счётчики/пути/статусы), без значений и placeholder-id. `.guard-token` — runtime-credential (64 hex, 0600, в `.gitignore`, не публикуется в npm): не коммитить, не логировать, не печатать, не передавать по сети — аутентификация health только challenge-response (`x-guard-challenge` → `authProof=HMAC(token, nonce)`).
- Нельзя отключать или удалять существующие тесты. Единственное исключение — среда, которая физически не умеет проверку (Windows без POSIX-режимов/symlink/`#!/bin/sh`, отсутствующее приложение): такие кейсы закрыты `test/support/platform.js`, остаются видимыми (`diagnostic`/`SKIP` с причиной) и на CI обязаны прогоняться строго — `make test ARGS=--strict`.
- Нельзя добавлять зависимости (zero-dep) без ADR в `docs/`.
- Значения в `tool_calls.arguments` / `input_json_delta` вставляются JSON-экранированными; в content — сырым. Ломать JSON tool-call запрещено.
- Нельзя эмитить SSE delta после `content_block_stop` / `finish_reason` (порядок протокола).
- Энтропия по умолчанию выключена (`enableEntropy=false`): не включать без причины — ложные срабатывания на легитимном контенте.
- Не трогать профиль DSH (`~/.dsh`) без явной просьбы пользователя.
- `config.json` читается один раз: правка требует рестарта прокси (vault очищается, старые placeholder'ы не восстановятся). Health отдаёт `configHash` — fingerprint нормализованного конфига (не секрет), по нему `make doctor` показывает `config-drift`.

## Границы задачи
- Правь только файлы заявленного модуля; нужно вне модуля — остановись и спроси.
- Диф больше 300 строк разбивай на части.
- Не хватает данных — уточняющий вопрос вместо догадки.

## Чего здесь намеренно нет
Фраз «думай тщательно» и «ты опытный инженер»: они занимают контекст и ничего не гарантируют. Всё выше проверяется командой или читается в дифе.
