# ADR: Config-схема через @deepseek-ai/schemastery

Статус: принято (этап 5 интеграции DSH).

## Контекст
Проект zero-dep (AGENTS.md): зависимости запрещены без ADR. Плагину нужна Config-схема строки (`configPath`), чтобы DSH settings-форма (`configForms`) могла редактировать путь к конфигу в UI. Loader принимает только Schemastery-схемы; `.volatile()` даёт правку на месте без рестарта плагина и публикацию поля в settings-зеркало клиента.

## Решение
Добавить единственную зависимость `@deepseek-ai/schemastery` (~3.20.0-alpha.1 — версия DSH на момент решения, 0.2.3-alpha.2; на 0.3.0-alpha.1 та же, опубликована под тегом next). `export const Config = z.object({ configPath: z.string().volatile() })`. Остальной код остаётся zero-dep (node builtins + свои src/).

## Отвергнутые альтернативы
- Plain JSON Schema как Config: loader сравнивает и парсит конфиг по Schemastery-метаданным, чужой формат не принимается.
- Кастомный Host RPC для живой UI-панели (статус/кнопки): требует сгенерированных Typert-дескрипторов и build-pipeline; SRC-режим явно недоступен клиентским contribution'ам (dsh-api-gateway README). Отложено в BACKLOG.
- cordis peerDependency: не нужен — Config экспортируется как значение, apply(ctx) не импортирует cordis.

## Последствия
- install_bundle ставит schemastery и его зависимости (`@deepseek-ai/cosmokit`, `@standard-schema/spec`); версия зафиксирована под установленную DSH.
- configPath редактируется в UI на месте; прокси подхватывает новый путь при следующей активации (тумблер в Plugins).
- Значения volatile-поля приходят в apply как ссылки (.get()); configPathOf поддерживает и plain-конфиги (тесты, старые loader'ы).
