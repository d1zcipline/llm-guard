# Процедура: живой canary-прогон
1. Убедись: `make doctor` без находок severity=error (прокси жив, mode=mask, маршруты в профиле DSH направлены на прокси; при нестандартном порте — `node scripts/doctor.mjs --port <порт>`). Локальное маскирование без ключей подтверждает `make canary`.
2. Запусти субагента на Anthropic- и OpenAI-маршруте с выдуманным canary-токеном и задачей `echo <токен дословно>`.
3. Сверь audit.jsonl: req detections>0, egress masked>0 и upstreamStatus 200.
4. Сверь вывод субагента: echo вернул РЕАЛЬНЫЙ canary (placeholder восстановлен в tool-call).
## Критерий приёмки
Оба маршрута: masking в audit + восстановленный canary в выводе echo. Использовать только выдуманные canary, не реальные креды.