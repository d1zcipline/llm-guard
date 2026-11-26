# Архитектура llm-guard

## Поток данных
DSH/клиент → прокси 127.0.0.1:8787 → JSON.parse → обход текстовых узлов → детект → placeholder → JSON.stringify → upstream → ответ: SSE-rewriter (holdback) / JSON-restore → клиент. Vault (карта placeholder↔значение) живёт только в памяти процесса.

## Маршруты
- `POST /v1/chat/completions` → openai upstream; `POST /v1/messages` → anthropic upstream.
- `GET /v1/models` → openai; `GET /` → health.
- `/v1/files*` → passthrough к anthropic upstream без сканирования; `/v1/tools/*` → passthrough к `upstreams.tools.baseURL` (default `https://api.deepseek.com`); audit-запись содержит поле `upstream`.
- Прочие POST → 403; ошибка детектора → 500; timeout → 504; >maxBodyBytes → 413 (fail-closed; 413 доставляется клиенту и пишется в audit). Зависание тела upstream после заголовков → 504 (не-стрим) / graceful end (стрим); обрыв клиента abort'ит upstream fetch; retry-after/x-request-id пробрасываются; не-JSON 200 отдаётся с content-type upstream (не JSON-обёрткой), fallback restore JSON-документа — через jsonEscape.

## Детект (слои и приоритеты)
1. Vault точных значений (priority 0) → 2. Правила gitleaks-типа (PRIVATE_KEY/CONNSTRING priority 0; AWS/GITHUB/… 1; EMAIL/PHONE 2) → 3. Энтропия (opt-in, priority 3). Перекрытия — по приоритету, затем по длине. PRIVATE_KEY ищется линейным сканом (без ReDoS). Детект идёт по нормализованному тексту: per-codepoint NFKC + удаление Cf (zero-width и пр.), fast-path для текста без Cf/fullwidth; спаны и значения — оригинальные байты (round-trip побайтовый). Нормализация не контекстная: combining-последовательности не компонуются. Гейты ReDoS: JWT/CONNSTRING/EMAIL пропускаются без обязательного литерала (`eyJ`/`://`/`@`). Vault-скан — Aho-Corasick за один проход, фильтр перекрытий O(k log k), regex allowlist кэшируется.

## Placeholder и восстановление
`[[GUARD_TYPE_8-16hex]]`, id — случайный (crypto-random) при первой регистрации значения, детерминированно стабилен внутри одного vault (byValue-дедуп), между рестартами не постоянен; при коллизии с другим значением id удлиняется 8→10→12→16 (`PLACEHOLDER_RE` {8,16}, `MAX_PLACEHOLDER_LEN` 64), все длины заняты → спан пропускается. Restore: в content — сырое значение; в arguments/partial_json — JSON-экранированное (`JSON.stringify(v).slice(1,-1)`). Неизвестный placeholder проходит как есть.

## SSE holdback и порядок
Умный holdback: обычный текст без `[` стримится сразу, удерживается только возможный префикс placeholder (не более `MAX_PLACEHOLDER_LEN`). `res.flushHeaders()` отдаёт клиенту 200 до первой дельты. Хвост флашится ДО `content_block_stop`/`finish_reason`; content-дельта и finish-кадр разделены, порядок delta → stop/finish не меняется. Финальный чанк без `delta` сохраняет `finish_reason`; `usage` — ровно в одном кадре события; `tool_call` id/name сохраняются.

## Покрытие полей
OpenAI: content/text-части, reasoning_content, refusal, `msg.name`, function_call (args+name), tool_calls, tools/functions/metadata/response_format/tool_choice, user. Anthropic: system, text/thinking-блоки, tool_use.input (объект), tool_result, tools/metadata/tool_choice. Неизвестные типы частей/блоков сканируются по строковым листьям. Бинарные поля не сканируются осознанно: `image_url.url`, `input_audio.data`, `image`/`document` `source.data`.