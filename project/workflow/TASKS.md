# TASKS — реестр задач разработки Agent Workflow

> Это реестр **разработки самого раздатчика**, а не шаблона `skeleton/`.
> Формат совместим с `protocol.mjs`; статусы: СВОБОДНА / В РАБОТЕ / ПЕРЕХВАЧЕНА / ГОТОВА.
> Детали — в `LOG.md`; строка задачи короткая (≤ 500 символов).

| # | Задача | Статус | Кто взял | Когда |
|---|--------|--------|----------|-------|
| 1 | **Stage 1 — ядро Checkpoint System**: `checkpoint`, схема/валидация, append-only, `publishNew` (hardlink, fail-closed, opt-in unsafe rename), Git-снимок и `diffSnapshot`, NUL-парсер, `h/i`, `redacted`, `approx`, `unknown`, Stage 1-тесты. Детали — LOG 28.11.2026. | ГОТОВА (28.11.2026: 44/44 с GIT_EXE) | OpenCode | 28.11.2026 |
| 2 | **Stage 2 — восстановление и финализация**: CAS-хеши `finish` (`tasksBefore/After`, `stateBefore/After`), идемпотентный повтор, статусы `tasks_pending`/`state_pending`/`conflict_*`, интеграция `open`/`context`/`check`, тесты T28–T32/T37/T38. Детали — план §7.4, §9.5. | СВОБОДНА | — | — |
| 3 | **Stage 3 — плагин**: напоминание в `prompt` по фактическому снимку файлов, исключение `checkpoints/` из контроля журнала, бриф после `compaction`, feature-detect. Детали — план §8. | СВОБОДНА | — | — |
| 4 | **Stage 4 — документы и bootstrap**: сократить `AGENTS.md`, убрать дубли из `TASKS.md`/`README`, добавить правило checkpoint, обновить `STATUS.md`-шаблон. Детали — план §13. | СВОБОДНА | — | — |
| 5 | **Stage 5 — установщик и релиз**: версия 0.2.0, `install.ps1`, `install/README.md`, `README.md`, проверка установки с нуля. Детали — план §13. | СВОБОДНА | — | — |
