# Эксплуатация llm-guard

## Запуск / остановка
Два режима: DSH-плагин (бандл `llm-guard` в профиле; прокси живёт в процессе DSH, гасится при выгрузке; уже запущенный ручной экземпляр переиспользуется только при маркере guard=llm-guard и mode=mask (иначе ошибка активации; version mismatch → warn) и не трогается) и ручной `make start` в любом терминале (Rex), foreground, остановить — Ctrl+C; ручной экземпляр не зависит от DSH. Прокси должен работать во время защищённых сессий: выключенный плагин + оставленный baseURL-override = запросы падают. `make health`, `make audit`.

## config.json
Шаблон `config.example.json` → скопируйте в `config.json` (локальный, в .gitignore).
port, mode (mask по умолчанию, fail-closed | audit), upstreams.{openai,anthropic}.baseURL, upstreams.tools.baseURL (обязателен для /v1/tools/*; без него 403 fail-closed), secretFiles[] (значения <6 символов пропускаются, инлайн-комментарии отрезаются), allowlist[] (пустая строка/regex → ошибка старта), blockTypes[] (только известные типы), enableEntropy(false), maxBodyBytes(32MiB), maxResponseBytes(64MiB), upstreamTimeoutMs(300с), bodyTimeoutMs(30с), maxConcurrentRequests(128), auditFile. Относительные secretFiles/auditFile резолвятся от каталога конфиг-файла; неизвестные ключи → warning. Валидация: mode∈{audit,mask}, port — целое ≥0, maxBodyBytes/upstreamTimeoutMs — положительные целые, blockTypes/secretFiles — массивы строк, allowlist — непустые строки или {regex} с компилируемым regex, upstreams.{anthropic,openai}.baseURL обязательны. Невалидный конфиг → ошибка старта; читается один раз.

## Режимы
audit — только лог детектов, трафик не меняется (для выверки allowlist). mask — по умолчанию, маскирование + восстановление. Переключение — правка config.json + рестарт прокси (на лету конфиг не перечитывается).

## Интеграция DSH
В профиле DSH (`cordis.patch.yml`): `baseURL`-override для Anthropic-маршрута (http://127.0.0.1:8787) и OpenAI-совместимого (http://127.0.0.1:8787/v1, api openai-completions). Через прокси идут оба маршрута и их модели; ключи DSH подставляет сам. web_fetch/web_search работают через `/v1/tools/*` passthrough. Конфиг читается один раз при старте прокси; смена config.json — рестарт прокси (vault очищается), рестарт DSH не нужен.

## Fallback
Убрать baseURL-override у нужного маршрута → он снова прямой. Переключение модели в пикере — мгновенно. OAuth-маршруты (аккаунт-провайдеры) не защищены.

## Важно
Перезапуск прокси очищает vault: placeholder старых сессий не восстановятся, а то же значение получит новый случайный placeholder (id не детерминирован от значения) — рестарт между сессиями рекомендуется. Vault без eviction (TTL/LRU нет) — растёт за сессию. Auth и значения секретов не логируются. Ошибки чтения secretFiles пишутся в audit при старте (`{dir:'config',secretFilesLoaded,secretFileWarnings:[{file,reason}]}` — только пути и причины), 413 — `{dir:'req',rejected:413}`.