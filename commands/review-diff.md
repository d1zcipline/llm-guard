# Процедура: ревью диффа llm-guard
Чек-лист (только находки, без правок):
- Утечки: непокрытые поля/пути запроса; частичный placeholder клиенту; секрет upstream.
- SSE: holdback и порядок (никаких delta после stop/finish); JSON-экранирование в args/partial_json.
- Regex: ReDoS; приоритеты перекрытий; короткие значения.
- Логи: нет значений секретов и auth.
## Критерий приёмки
Находки с severity и file:line; `make test` = 0; каждый critical/high закрыт regression-тестом.