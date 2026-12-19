# Установка llm-guard — короткий путь

Node ≥ 22, из каталога пакета. Полный справочник — `docs/operations.md`, проверки — `docs/testing.md`.

## DSH
1. `make setup` — запишет валидный `config.json` (порт, режим, upstreams; старый файл — в backup). Или `cp config.example.json config.json`.
2. Plugins → Add plugin → каталог этого пакета (либо `plugin_manager` `install_bundle`). DSH сам пишет профиль.
3. Settings → Models → провайдер → Edit → Advanced settings → Base URL:
   - Anthropic-протокол → `http://127.0.0.1:8787`
   - OpenAI-совместимый (api `openai-completions`) → `http://127.0.0.1:8787/v1`
   На странице плагина те же URL лежат на кнопках «Скопировать».
4. `make doctor` (диагноз), `make canary` (маскирование без ключей).
5. После обновления DSH: `make dsh-check` (совместимость бандла и профилей), затем `make doctor`. Обновление может сбросить Base URL в профиле — верните его или выполните `llm_guard action=apply-overrides`. DeepSeek Account идёт напрямую и не маскируется; `DEEPSEEK_BASE_URL` **запрещён** — он двигает и account-маршрут.

Выключение: сначала снимите override (агент: `llm_guard` `action=remove-overrides`, либо верните Base URL), потом гасите плагин — иначе запросы падают (fail-closed).

## Вручную (любой терминал)
1. `make setup` или `cp config.example.json config.json` — тот же `config.json`.
2. `make start` — foreground на `127.0.0.1:8787` (`config.port`), остановить — Ctrl+C; `make health` — проверка, `make doctor` — диагноз.
3. Несколько провайдеров: `routes.<name>.{protocol,baseURL}` в `config.json`, клиентские URL — `/r/<name>/v1` (OpenAI-совместимый) или `/r/<name>` (Anthropic); подробности — `docs/operations.md` §«Именованные маршруты и несколько провайдеров».

## Общее
- `config.json` читается один раз: правка требует рестарта прокси (тумблер плагина или `make start`); vault очищается, старые placeholder'ы не восстановятся.
- `secretFiles` читает только прокси; агент и CLI их не читают и не печатают.
- Best-effort: passthrough (`/v1/files*`, `/v1/tools/*`), кодированные и пересказанные секреты вне текстовых вложений не покрыты — границы в `docs/security.md`.
