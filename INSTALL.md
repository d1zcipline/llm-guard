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
5. После обновления DSH: `make dsh-check` (совместимость бандла и профилей), затем `make doctor`. Обновление может сбросить Base URL в профиле — верните его или выполните `llm_guard action=apply-overrides`. DeepSeek Account идёт напрямую и не маскируется; `DEEPSEEK_BASE_URL` **запрещён** — он двигает и account-маршрут.

Выключение: сначала снимите override (агент: `llm_guard` `action=remove-overrides`, либо верните Base URL), потом гасите плагин — иначе запросы падают (fail-closed).

## Orca (DSH-чат)
1. `make setup` — тот же `config.json`.
2. `make orca-install` — launchd-джоба `dev.llm-guard.proxy` (guard поднимается при логине, `KeepAlive` после падения) и managed-блок в `~/.dsh/profiles/acp/cordis.patch.yml`, который меняет `baseURL` только строки `llm-deepseek` (DeepSeek API). `DEEPSEEK_BASE_URL` намеренно не используется и **запрещён**: он двигает и account-маршрут, ломая DeepSeek Account.
3. Открыть **новую** сессию (открытые патч не перечитывают) и выбрать модель **DeepSeek API** (`deepseek-official`). Managed-блок задаёт статический каталог V4.1 Flash / V4 Pro / V4 Flash: при локальном `baseURL` DSH не запрашивает официальный listing, поэтому без списка в пикере остаётся только `deepseek-v4-flash`. Модели **DeepSeek Account** идут напрямую и не маскируются.
4. `make orca-status` — plist загружен, `acp`-патч указывает на guard, health verified; `make doctor` покажет `dsh:acp guarded`.
5. Опционально: `make orca-plugin-dev` — Orca-плагин со статус-баром и панелью покрытия; тумблер в Settings → Plugins → llm-guard делает шаги 2–3 без терминала. Плагин защищает и запуск Claude/Codex (`agent.launch.before`), но не трогает WSL/SSH и не покрывает DeepSeek Account.

Откат: `make orca-off` — выгружает launchd-джобу и удаляет managed-блок из `cordis.patch.yml` (пустой профиль снова получает `[]`). Вручную запущенный guard не убивается. Фоллбэка нет: если guard не поднялся, запросы DeepSeek API падают (fail-closed).

## Pi
1. `make setup` — тот же `config.json`; для привязки нужны `routes.<name>.piProvider`.
2. `make pi-install` — symlink расширения и генерация `pi-extension/config.json` (порт наследуется из `config.json`). Штатная альтернатива Pi — `pi install "$PWD"` (или `make pi-install ARGS=--package`), откат — `pi remove "$PWD"`.
3. `make pi-on` — провайдеры Pi начинают смотреть в `/r/<name>`.
4. В Pi: `/guard setup` — проверка; после правки `config.json` — `/guard restart`.

Откат: `make pi-off` (прямые endpoint'ы), `make pi-uninstall` (symlink).

## Общее
- `config.json` читается один раз: правка требует рестарта прокси (`/guard restart` в Pi, тумблер плагина или `make start` в DSH); vault очищается, старые placeholder'ы не восстановятся.
- `secretFiles` читает только прокси; агент и CLI их не читают и не печатают.
- Best-effort: passthrough (`/v1/files*`, `/v1/tools/*`), кодированные и пересказанные секреты вне текстовых вложений не покрыты — границы в `docs/security.md`.
