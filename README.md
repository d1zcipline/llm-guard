# llm-guard — локальный LLM-прокси с маскированием секретов

Reverse-proxy между DSH (или любым OpenAI/Anthropic-клиентом) и провайдером. Детектит секреты/PII в исходящих запросах, заменяет их placeholder `[[GUARD_TYPE_8-16hex]]` (id — случайный при первой регистрации значения, стабилен внутри vault), хранит карту в памяти (vault) и восстанавливает реальные значения в ответах, включая SSE-стриминг и аргументы tool-call. Реальные креды не уходят провайдеру; инструменты агента получают реальные значения.

## Документация
- [AGENTS.md](AGENTS.md) — контракт агента (стиль курса Harness_ru).
- [docs/architecture.md](docs/architecture.md), [docs/operations.md](docs/operations.md), [docs/security.md](docs/security.md), [docs/testing.md](docs/testing.md).
- [commands/](commands/) — процедуры с критерием приёмки (add-rule, canary-run, review-diff).
- Единая точка входа — `Makefile` (`make test`, `make quick`, `make start`).

## Запуск / остановка
Два режима, могут сочетаться:
- **DSH-плагин (нативно):** пакет установлен как бандл в профиль DSH (`index.js` + `cordis.patch.yml`). Прокси поднимается вместе с DSH и гасится при выгрузке/остановке DSH; тумблер — в Plugins. Если прокси уже запущен вручную — плагин переиспользует его и при выгрузке не трогает.
- **Вручную (Rex/любой терминал, без DSH):**
```
cd llm-guard
make start            # слушает 127.0.0.1:8787 (config.port), foreground; остановить — Ctrl+C
make health           # проверка (при другом port: make health PORT=8788)
make test             # все 242 теста
```
Ручной экземпляр переживает перезапуск DSH. Прокси должен работать во время защищённых сессий: если выключить плагин, а baseURL-override оставить — запросы упадут (fail-closed); держите ручной экземпляр или уберите override.

## config.json
Шаблон — `config.example.json`: скопируйте в `config.json` (локальный, в .gitignore) и задайте свои `baseURL`.
- `port` — 8787 (фиксированный: на него указывает baseURL-override; `0` плагин отклоняет, `make start` слушает эфемерный); `mode` — `mask` (по умолчанию, fail-closed) | `audit` (только лог, трафик не меняется).
- `upstreams.openai.baseURL`, `upstreams.anthropic.baseURL` — реальные endpoint'ы.
- `upstreams.tools.baseURL` — обязателен для `/v1/tools/*` (web_fetch/web_search DSH): без него маршрут отвечает 403 (fail-closed). Клиентские auth-заголовки пробрасываются на настроенный хост как есть — он должен принадлежать провайдеру, чьи ключи используются, иначе токен уйдёт чужому провайдеру (принятый остаточный риск).
- `secretFiles` — пути к файлам пользователя (.env/ini/raw); прокси читает их сам и регистрирует точные значения (тип SECRET) **глобально с длины 6** (`MIN_SECRET_FILE_LEN`, как в раунде 1: 6–7-символьные файловые секреты маскируются в произвольном тексте); значения короче 6 — `skippedShort` с warning, слишком длинные (> 512 KiB) — skippedLong, инлайн-комментарии отрезаются, ошибки чтения → audit при старте (только пути/причины). Агент эти файлы не читает.
- `allowlist` — подстроки или `{regex}` для подавления ложных срабатываний; пустая строка или несобираемый regex — ошибка старта, а не тихое отключение детекта.
- `blockTypes` — типы, при которых запрос отклоняется 400 (напр. PRIVATE_KEY).
- `enableEntropy` — opt-in (по умолчанию false): эвристический детект высокоэнтропийных токенов. Выключен по умолчанию, чтобы не маскировать легитимный контент (ids, base64).
- `maxBodyBytes` (32 MiB, cap 256 MiB), `maxResponseBytes` (64 MiB, cap 512 MiB), `upstreamTimeoutMs` (300 с), `bodyTimeoutMs` (30 с), `maxConcurrentRequests` (128, cap 4096), `auditFile`. Капы — ошибка старта при превышении (опечатка не отключает лимиты). Относительные `secretFiles`/`auditFile` резолвятся от каталога конфиг-файла.
- `upstreams.*.baseURL`: http/https, без `userinfo` и query (query-токен повторялся бы в запросах и мог попасть в audit); `http://` к non-loopback хосту даёт warning «ключи и контент идут открыто» (loopback в тестах валиден).
- Конфиг читается один раз при старте (`loadConfig`): правка `config.json` требует перезапуска прокси (перезапуск очищает vault). Невалидный конфиг → ошибка старта.
- Плагин читает из row-конфига только `configPath` (`/path/to/config.json`; относительный — от каталога пакета, по умолчанию `<package>/config.json`); остальные row-ключи игнорируются с warn. Ошибка JSON по `configPath` не цитирует содержимое файла.

## Маршруты
- `POST /v1/chat/completions` → openai upstream (маскирование + restore, SSE holdback).
- `POST /v1/messages` → anthropic upstream (system/text/thinking/tool_use.input/tool_result; SSE text_delta/thinking_delta/input_json_delta).
- `GET /v1/models` → openai upstream; `GET /` → health.
- `/v1/files*` → anthropic upstream, только allowlist форм (`/v1/files`, `/v1/files/<id>`, `/v1/files/<id>/content`; прочее → 404); `/v1/tools/*` → `upstreams.tools.baseURL` (без него — 403) — оба passthrough БЕЗ сканирования (в записи audit только origin `upstream`, успешный `/v1/models` — с `upstreamStatus`). Пути с percent-encoded разделителями (`%2F`, `%5C`) и dot-сегментами → 400 до роутинга; не-loopback `Host`/`Origin` → 403 (DNS-rebinding; `localhost.` с trailing dot принимается, `Origin: null` — 403 by design). Backpressure: `res.write()===false` приостанавливает upstream до `drain`, ожидание ограничено `min(bodyTimeoutMs, upstreamTimeoutMs)`, stall клиента рвёт сокет (`audit aborted:true, reason:'client_stalled'`) и освобождает слот конкурентности.
- Прочие POST → 403 (fail-closed). Невалидный JSON/структура messages → 400, ошибка детектора → 500 — оба аудируются. Таймаут тела запроса → 408 (доставляется клиенту и аудируется), timeout upstream → 504, >maxBodyBytes → 413 (доставляется клиенту, audit `{dir:'req',rejected:413}`). `HEAD`/`204`/`304` сохраняют статус upstream (пустое тело не превращается в 504).
- Зависание тела upstream после заголовков → 504 (не-стрим) / graceful end (стрим); `upstreamTimeoutMs` для SSE — idle-таймаут (сброс на каждом чанке), для не-стрима — абсолютный; после `[DONE]`/`message_stop` чтение upstream прерывается без ложного `event: error` и `aborted`, а при реальной ошибке сначала флашится holdback, затем error-кадр; данные после терминального кадра в том же чанке не ретранслируются. Обрыв клиента abort'ит upstream fetch; `retry-after` и `x-request-id` пробрасываются клиенту.

## Интеграция DSH
Прокси поднимает DSH-плагин (бандл `llm-guard`: установка — Plugins > Add plugin / `plugin_manager install_bundle` с локальной директорией пакета; DSH сам пишет профиль — не редактируйте `package.json`/`cordis.patch.yml` профиля руками) или ручной `make start`. `cordis.patch.yml` бандла — loader-патч с одной row `llm-guard` (`config: {}`), настройки живут в config.json. `baseURL`-override провайдеров задаётся в поддерживаемой конфигурации профиля/пресета (managed composition layer), а не ручной правкой профильных файлов: Anthropic-маршрут → `http://127.0.0.1:8787`, OpenAI-совместимый → `http://127.0.0.1:8787/v1` (`api: openai-completions`). Через прокси идут оба маршрута и их модели; ключи DSH подставляет сам, прокси пробрасывает их upstream. Конфиг читается один раз при старте прокси: смена `config.json` требует рестарта прокси (он очищает vault), рестарт DSH не нужен. OAuth-маршруты (аккаунт-провайдеры) через прокси не идут.

## Fallback
Удалить override `baseURL` у нужного маршрута → он снова прямой. Переключение модели/провайдера в пикере — мгновенно.

## Безопасность и ограничения
- Auth-заголовки и значения секретов НИКОГДА не логируются; audit.jsonl — только типы/счётчики/placeholder-id.
- Маскируются: OpenAI — messages/system, content-части, reasoning_content, refusal, `msg.name`/`tool_call_id`, function_call (args+name), tool_calls (args+name+id), tools/functions/metadata (вкл. ключи)/response_format/tool_choice/user/model/stop/prediction/service_tier/audio.voice, `annotations`, `image_url.url` (кроме `data:`); Anthropic — system, text/thinking, tool_use (input+name+id), tool_result (вкл. is_error-строки), tools/metadata/tool_choice/mcp_servers (authorization_token), текстовые `citations[].cited_text`. Неизвестные типы частей/блоков и прочие строковые листья маскируются/восстанавливаются generic-обходом, кроме протокольных enum/идентификаторов (`role`, `type`, `finish_reason`, `tool_choice`, …) и структурных ключей JSON-схем — их переименование сломало бы запрос (R3-REV-01). JSON-ключи — только при high-confidence детекте (не EMAIL/PHONE/CARD/ENTROPY); при исчерпании id placeholder маскирование ключа бросает ошибку (fail-closed, R3-REV-12). Аргументы tool-call маскируются без пересборки JSON (числа/ключи/дубли байт-в-байт).
- Vault в памяти и капнут по размеру (≤ 10 000 значений / ≤ 8 MiB, одно значение ≤ 512 KiB) с LRU-вытеснением (audit-маркер `VAULT_EVICT`): перезапуск прокси теряет карту, а вытесненный placeholder больше не восстанавливается — безопасный отказ (секрета не раскрывает), но старые значения в долгой сессии могут не восстановиться; кап может сработать уже в одном большом запросе (>10 000 уникальных секретов, R3-REV-09) — trade-off в `docs/security.md`.
- `/v1/tools/*` уходит на `upstreams.tools.baseURL` с клиентскими auth-заголовками: неверная настройка хоста = отправка ключа другому провайдеру.
- DSH-плагин переиспользует ручной экземпляр только при валидной форме health и согласованном mode (mask+mask / audit+audit с warn; mask↔audit — ошибка активации); маркер health — не аутентификация, подделанный-по-форме локальный процесс будет принят за guard (принятый остаточный риск, `docs/security.md`); version mismatch — warn (health-версия не идентичность сборки), watchdog проверяет переиспользованный экземпляр раз в 30 с (warn без авто-рестарта).
- Не сканируются: `/v1/files*`, `/v1/tools/*`; бинарные поля только в реальном бинарном контексте (R3-REV-02): `input_audio.data`/`redacted_thinking.data`, `image`/`document` `source.data` при binary `source.type∈{base64,image}`, `file.file_data`, thinking `signature`, `image_url.url`/`source.url` с `data:` — маскирование base64 ломает payload и не прячет секрет; `tool_use.input.*` маскируется на любой глубине, plain-text `source.data` тоже; base64/кодированные и семантические секреты; энтропия opt-in. Короткие (<8 симв) значения, детектированные из трафика, маскируются inline (только в обнаруженном спане) и не попадают в глобальный индекс; явные `secretFiles` регистрируются глобально с 6 символов (`MIN_SECRET_FILE_LEN`) — буквы не заражают vault. NFKC-нормализация — для входа ≤4M UTF-16 с любой не-ASCII (math-alphanumeric/fullwidth/ZWSP); чистый ASCII и вход >4M — raw-скан, а при expansion-переполнении cleaned-бюджета тело нормализуется чанками 128 KiB (токен на границе чанка в этом fallback может не детектиться). PEM: бюджет поиска END — 256 KiB; если END нет — маскируется весь остаток документа + audit-маркер `PRIVATE_KEY_UNTERMINATED` (ложный незакрытый BEGIN скроет остаток листа — безопасный отказ).
- Degraded-режим при span-dense телах (кап 100 000 спанов): PEM/vault-спаны маскируются первыми (PEM-flood — потоковый walk, 500 на span-dense телах нет), остальное режется по whitespace чанками 64 KiB; audit получает `DETECT_LIMIT` + счётчики типов. PHONE/токен на границе чанка может не замаскироваться — только для патологических тел, иначе OOM.
- Placeholder: id — случайный hex, стабилен внутри одного vault и не постоянен между рестартами (после рестарта то же значение получает новый id, старые ссылки из истории не воскрешают; рестарт между сессиями рекомендуется); коллизия с другим значением запись не перезаписывает — id удлиняется 8→10→12→16; если заняты все 4 длины (криптографически недостижимо), маскирование бросает ошибку (fail-closed, сервер 500 detector error), а не пропускает секрет. Значение >512 KiB целиком не регистрируется — fail-closed.
- Прокси — защита от случайной утечки, не строгая граница от adversarial-агента.
- Модель должна возвращать placeholder дословно для восстановления; пересказ не восстанавливается.

## Проверено
- 242 теста (детект + Unicode/ReDoS/Aho-Corasick, случайные id placeholder, mask/restore обоих протоколов и расширенных полей, SSE split-chunk/порядок stop/finish/holdback, интеграция с mock-upstream: 413/504/tools-upstream/abort, blockTypes/ошибка детектора/audit-инвариант, валидация конфига, fail-closed, audit, regression, DSH-плагин: свой запуск/закрытие, переиспользование внешнего, ошибка конфига). Раунд 3: +111 регресс-тестов — core-round3 32, mask-round3 23, sse-round3 23, server-round3 20, plugin +13 (в т.ч. round3b: core +3, server +2, sse +4, mask +7).
- Живой canary через DSH на обоих протоколах (Anthropic и OpenAI) — маскирование upstream (audit masked>0, 200), восстановление в tool-call (`echo` получил реальный canary).