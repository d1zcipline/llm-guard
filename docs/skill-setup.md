# llm-guard-setup

Установка, настройка и проверка llm-guard — локального LLM-прокси, маскирующего секреты в запросах к провайдеру. Загружай, когда пользователь просит поставить/настроить/проверить защиту LLM-трафика, или когда упомянут плагин llm-guard либо инструмент llm_guard.

## Процедура
1. **Диагностика.** `llm_guard` action=doctor: находки с рецептами (fail-closed, unprotected, audit-mode, mode-mismatch, config). action=status — жив ли прокси и какие маршруты защищены. Если плагин неактивен (ошибка активации), сначала почини конфиг, затем включи плагин через plugin_manager или Plugins.
2. **Конфиг.** Нет `config.json` — сначала создай его: `make setup` (интерактивно; флаги — `make setup ARGS="--yes --port 9000"`, на существующем `config.json` добавь `--force`; валидирует и делает backup) или `cp config.example.json config.json` в каталоге пакета. Без конфига плагин не активируется, поэтому `llm_guard` и этот skill ещё недоступны — не пытайся вызывать `init-config` до активации; `init-config` доступен только уже активному плагину и нужен для отдельного `configPath`, а не для первого запуска. Проверь `upstreams.*.baseURL`: дефолты — реальные провайдеры, меняй только под свой шлюз. Для нескольких провайдеров добавь `routes.<name>.{protocol,baseURL}` (см. `docs/operations.md`). `secretFiles` — пути к файлам секретов; агент их не читает и не печатает. `port` (по умолчанию 8787) фиксированный: port 0 плагин отклоняет.
3. **Маршруты.** Settings → Models → провайдер → Edit → Advanced settings → Base URL (ru: Настройки → Модели → … → Дополнительные настройки → Базовый URL): протокол Anthropic → `http://127.0.0.1:<port>`, OpenAI-совместимый → `http://127.0.0.1:<port>/v1` (api `openai-completions`). DSH сам пишет это в patch профиля (строки llm-deepseek, llm-pi-ai); профильные файлы руками не редактируй. OAuth-маршруты через прокси не идут. Профиль не меняй без явной просьбы пользователя. По явной просьбе автоматизируй: `llm_guard` action=apply-overrides (routes — список маршрутов; прежние baseURL сохраняются для отката), откат — action=remove-overrides. Несколько провайдеров: маршрут `/r/<name>` (`openai` → `.../r/<name>/v1`, `anthropic` → `.../r/<name>`).
4. **Проверка.** `llm_guard` action=doctor или `make doctor` — без находок severity=error; `config-drift` — warning (config.json изменён после старта), проверь отдельно; `make canary` — маскирование и restore на обоих протоколах без ключей; `make health` — только «прокси жив»; живой прогон через провайдера — `commands/canary-run.md`. Менял код — `make test`, все тесты зелёные.
5. **Смена конфига** — безопасные поля (allowlist, blockTypes, enableEntropy, лимиты, upstreams, routes) применяются горячим reload с сохранением vault; смена mode, port, auditFile или secretFiles требует рестарта прокси (vault очищается, старые placeholder'ы не восстановятся); рестарт DSH не нужен. Выключенный плагин + оставленный override = запросы падают (fail-closed): держи ручной экземпляр (`make start`) или убери override.

## Ограничения
- Не читать и не печатать `secretFiles` и `.guard-token`; audit — только метаданные (типы/счётчики/пути/статусы), без значений и placeholder-id.
- Защита best-effort: passthrough (`/v1/files*`, `/v1/tools/*`), base64/кодированные и семантические секреты вне текстовых вложений не сканируются (text/* base64 декодируются и маскируются); энтропия opt-in.
- Модель должна вернуть placeholder дословно; пересказ не восстанавливается.

## Приёмка
- status: guard запущен (mode=mask), нужные маршруты guarded=true.
- doctor: нет находок severity=error.
- canary пройден на обоих протоколах (если запрошена живая проверка).
