# Процедура: живой canary-прогон
1. Убедись: прокси запущен (make health; при нестандартном порте — make health PORT=<порт>), mode=mask, маршруты в профиле DSH направлены на прокси.
2. Запусти субагента на Anthropic- и OpenAI-маршруте с выдуманным canary-токеном и задачей `echo <токен дословно>`.
3. Сверь audit.jsonl: req detections>0, egress masked>0 и upstreamStatus 200.
4. Сверь вывод субагента: echo вернул РЕАЛЬНЫЙ canary (placeholder восстановлен в tool-call).
## Критерий приёмки
Оба маршрута: masking в audit + восстановленный canary в выводе echo. Использовать только выдуманные canary, не реальные креды.