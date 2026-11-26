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
make test             # все 131 тест
```
Ручной экземпляр переживает перезапуск DSH. Прокси должен работать во время защищённых сессий: если выключить плагин, а baseURL-override оставить — запросы упадут (fail-closed); держите ручной экземпляр или уберите override.

## config.json
Шаблон — `config.example.json`: скопируйте в `config.json` (локальный, в .gitignore) и задайте свои `baseURL`.
- `port` — 8787; `mode` — `mask` (по умолчанию, fail-closed) | `audit` (только лог, трафик не меняется).
- `upstreams.openai.baseURL`, `upstreams.anthropic.baseURL` — реальные endpoint'ы.
- `upstreams.tools.baseURL` — обязателен для `/v1/tools/*` (web_fetch/web_search DSH): без него маршрут отвечает 403 (fail-closed). Клиентские auth-заголовки пробрасываются на настроенный хост как есть — он должен принадлежать провайдеру, чьи ключи используются, иначе токен уйдёт чужому провайдеру (принятый остаточный риск).
- `secretFiles` — пути к файлам пользователя (.env/ini/raw); прокси читает их сам и регистрирует точные значения (тип SECRET); значения короче 6 символов пропускаются, ошибки чтения → audit при старте (только пути/причины). Агент эти файлы не читает.
- `allowlist` — подстроки или `{regex}` для подавления ложных срабатываний; пустая строка или несобираемый regex — ошибка старта, а не тихое отключение детекта.
- `blockTypes` — типы, при которых запрос отклоняется 400 (напр. PRIVATE_KEY).
- `enableEntropy` — opt-in (по умолчанию false): эвристический детект высокоэнтропийных токенов. Выключен по умолчанию, чтобы не маскировать легитимный контент (ids, base64).
- `maxBodyBytes` (32 MiB), `maxResponseBytes` (64 MiB), `upstreamTimeoutMs` (300 с), `bodyTimeoutMs` (30 с), `maxConcurrentRequests` (128), `auditFile`. Относительные `secretFiles`/`auditFile` резолвятся от каталога конфиг-файла.
- Конфиг читается один раз при старте (`loadConfig`): правка `config.json` требует перезапуска прокси (перезапуск очищает vault). Невалидный конфиг → ошибка старта.

## Маршруты
- `POST /v1/chat/completions` → openai upstream (маскирование + restore, SSE holdback).
- `POST /v1/messages` → anthropic upstream (system/text/thinking/tool_use.input/tool_result; SSE text_delta/thinking_delta/input_json_delta).
- `GET /v1/models` → openai upstream; `GET /` → health.
- `/v1/files*` → anthropic upstream; `/v1/tools/*` → `upstreams.tools.baseURL` (без него — 403) — оба passthrough БЕЗ сканирования (в записи audit есть поле `upstream`).
- Прочие POST → 403 (fail-closed). Ошибка детектора → 500. Timeout → 504. >maxBodyBytes → 413 (доставляется клиенту, audit `{dir:'req',rejected:413}`).
- Зависание тела upstream после заголовков → 504 (не-стрим) / graceful end (стрим); обрыв клиента abort'ит upstream fetch; `retry-after` и `x-request-id` пробрасываются клиенту.

## Интеграция DSH
Прокси поднимает DSH-плагин (бандл `llm-guard`, установка — Plugins > Add plugin, локальная директория пакета) или ручной `make start`. В профиле DSH (`cordis.patch.yml`) задайте `baseURL`-override для нужных провайдеров: Anthropic-маршрут → `http://127.0.0.1:8787`, OpenAI-совместимый → `http://127.0.0.1:8787/v1` (`api: openai-completions`). Через прокси идут оба маршрута и их модели; ключи DSH подставляет сам, прокси пробрасывает их upstream. Конфиг читается один раз при старте прокси: смена `config.json` требует рестарта прокси (он очищает vault), рестарт DSH не нужен. OAuth-маршруты (аккаунт-провайдеры) через прокси не идут.

## Fallback
Удалить override `baseURL` у нужного маршрута → он снова прямой. Переключение модели/провайдера в пикере — мгновенно.

## Безопасность и ограничения
- Auth-заголовки и значения секретов НИКОГДА не логируются; audit.jsonl — только типы/счётчики/placeholder-id.
- Маскируются: OpenAI — messages/system, content-части, reasoning_content, refusal, `msg.name`/`tool_call_id`, function_call (args+name), tool_calls (args+name+id), tools/functions/metadata (вкл. ключи)/response_format/tool_choice/user/model/stop/prediction/service_tier/audio.voice, `image_url.url` (кроме `data:`); Anthropic — system, text/thinking, tool_use (input+name+id), tool_result (вкл. is_error-строки), tools/metadata/tool_choice/mcp_servers (authorization_token). Неизвестные типы частей/блоков сканируются по строковым листьям. Аргументы tool-call маскируются без пересборки JSON (числа/ключи/дубли байт-в-байт).
- Vault в памяти: перезапуск прокси теряет карту → placeholder старых сессий не восстановятся; eviction (TTL/LRU) нет — карта растёт за сессию.
- `/v1/tools/*` уходит на `upstreams.tools.baseURL` с клиентскими auth-заголовками: неверная настройка хоста = отправка ключа другому провайдеру.
- Не сканируются: `/v1/files*`, `/v1/tools/*`; бинарные поля (`input_audio`, `image`/`document` `source.data`, `image_url.url` с `data:`) — маскирование base64 ломает payload и не прячет секрет; общие ключи request-объектов (кроме args/metadata); base64/кодированные и семантические секреты; энтропия opt-in. Короткие (<6 симв) значения из connstring маскируются inline (только в обнаруженном спане) и не попадают в глобальный индекс — буквы не заражают vault. NFKC-нормализация — для тел ≤4M UTF-16 (больше — raw-скан).
- Placeholder: id — случайный hex, стабилен внутри одного vault и не постоянен между рестартами (после рестарта то же значение получает новый id, старые ссылки из истории не воскрешают; рестарт между сессиями рекомендуется); коллизия с другим значением запись не перезаписывает — id удлиняется 8→10→12→16, все 4 длины заняты → спан пропускается (криптографически недостижимо).
- Прокси — защита от случайной утечки, не строгая граница от adversarial-агента.
- Модель должна возвращать placeholder дословно для восстановления; пересказ не восстанавливается.

## Проверено
- 131 тест (детект + Unicode/ReDoS/Aho-Corasick, случайные id placeholder, mask/restore обоих протоколов и расширенных полей, SSE split-chunk/порядок stop/finish/holdback, интеграция с mock-upstream: 413/504/tools-upstream/abort, blockTypes/ошибка детектора/audit-инвариант, валидация конфига, fail-closed, audit, regression, DSH-плагин: свой запуск/закрытие, переиспользование внешнего, ошибка конфига).
- Живой canary через DSH на обоих протоколах (Anthropic и OpenAI) — маскирование upstream (audit masked>0, 200), восстановление в tool-call (`echo` получил реальный canary).