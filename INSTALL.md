# Установка llm-guard — короткий путь

Node ≥ 22, из каталога пакета. Полный справочник — `docs/operations.md`, проверки — `docs/testing.md`.

## DSH
1. `make setup` — запишет валидный `config.json` (порт, режим, upstreams; старый файл — в backup). Или `cp config.example.json config.json`.
2. Plugins → Add plugin → каталог этого пакета (либо `plugin_manager` `install_bundle`). DSH сам пишет профиль.
3. Settings → Models → провайдер → Edit → Customized settings → Base URL:
   - Anthropic-протокол → `http://127.0.0.1:8787`
   - OpenAI-совместимый (api `openai-completions`) → `http://127.0.0.1:8787/v1`
   На странице плагина те же URL лежат на кнопках «Скопировать».
4. `make doctor` (диагноз), `make canary` (маскирование без ключей).

Выключение: сначала снимите override (агент: `llm_guard` `action=remove-overrides`, либо верните Base URL), потом гасите плагин — иначе запросы падают (fail-closed).

## Pi
1. `make setup` — тот же `config.json`; для привязки нужны `routes.<name>.piProvider`.
2. `make pi-install` — symlink расширения и генерация `pi-extension/config.json` (порт наследуется из `config.json`). Штатная альтернатива Pi — `pi install "$PWD"` (или `make pi-install --package`), откат — `pi remove "$PWD"`.
3. `make pi-on` — провайдеры Pi начинают смотреть в `/r/<name>`.
4. В Pi: `/guard setup` — проверка; после правки `config.json` — `/guard restart`.

Откат: `make pi-off` (прямые endpoint'ы), `make pi-uninstall` (symlink).

## Общее
- `config.json` читается один раз: правка требует рестарта прокси (`/guard restart` в Pi, тумблер плагина или `make start` в DSH); vault очищается, старые placeholder'ы не восстановятся.
- `secretFiles` читает только прокси; агент и CLI их не читают и не печатают.
- Best-effort: passthrough (`/v1/files*`, `/v1/tools/*`), кодированные и пересказанные секреты не покрыты — границы в `docs/security.md`.
