# STATUS — состояние разработки Agent Workflow

**Обновлено:** 28.11.2026 15:58 (**Stage 1 «Ядро Checkpoint System»**: кодовая часть
реализована; Stage 2 не начат).

**Что это за проект:** `agent-workflow` — раздатчик шаблона системы контроля проекта для
агентов: правила, протокол состояния, CLI, плагин OpenCode и структура `project/`.
Разработка ведётся по плану `project/modules/checkpoint-recovery-plan.md` (редакция 3).

## Активный план

**Активный план:** `project/modules/checkpoint-recovery-plan.md` — Checkpoint / Crash
Recovery, редакция 3. Текущий этап — **S1. Ядро checkpoint** (кодовая часть закрыта),
следующий — **S2. Восстановление и финализация**.

Машиночитаемого `state.json` в корне разработки нет: это репозиторий-раздатчик, а не
установленный проект. Состояние этапов фиксируется здесь и в `TASKS.md`/`LOG.md`.

## Прогресс по этапам

| Этап | Что | Статус |
|---|---|---|
| S1 | Ядро checkpoint: `checkpoint`, схема, атомарная публикация, Git-снимок/сравнение, `approx`/`unknown`, Stage 1-тесты | ✅ 28.11.2026 |
| S2 | Восстановление и финализация: `finish` + CAS, `open`/`context`/`check` с точками | ⏳ не начато |
| S3 | Плагин: напоминание по снимку, исключение `checkpoints/`, `compaction` | ⏳ не начато |
| S4 | Документы и bootstrap: `AGENTS.md`, `TASKS.md`, `STATUS.md`, `README` | ⏳ не начато |
| S5 | Установщик и релиз 0.2.0: `install.ps1`, `install/README.md`, `README.md` | ⏳ не начато |

## Текущая работа

Пусто. Stage 1 завершён в коде; Stage 2 не начат.

## Факты Stage 1

- Реализованы: `checkpoint` (список/создание), append-only `workflow/checkpoints/<task>/`,
  схема и валидация, `publishNew` (temp + fsync + link), fail-closed на ФС без hard links,
  opt-in `CHECKPOINT_ALLOW_UNSAFE_RENAME=1`, Git-снимок и `diffSnapshot`, NUL-парсер
  `git status`/`git ls-files`, `h`/`i`-хеши, `redacted`, `approx`, `unknown`.
- `ENGINE_VERSION` — `0.2.0`; `checkpoint` добавлен в `HELP`.
- `skeleton/.gitignore`: `workflow/checkpoints/**/*.tmp`.
- Тесты: **44/44 pass, 0 fail** при заданном `GIT_EXE`.
- Без Git через PATH: **31 pass, 13 skip, 0 fail** — Git-сценарии пропускаются.
- Время полного прогона с Git: ≈ 11,5 с (Windows, реальные Git-процессы).
- Stage 2 и последующие этапы не начинались.

## Инфраструктура (операционные факты)

- Node.js: встроенные модули, зависимостей нет.
- Git: опционален для движка; для полного набора тестов задаётся `GIT_EXE`
  (путь к `git` в текущей среде).
- Команда тестов: `cd skeleton; node --test`.
- Полный прогон: `$env:GIT_EXE='<path-to-git>'; cd skeleton; node --test`.
- `skeleton/workflow/STATUS.md`, `TASKS.md`, `LOG.md` — часть устанавливаемого шаблона,
  поэтому в них Stage 1 не записывался.

## Ограничения и незавершённые пункты

- `finish` пока старый: нет CAS `before/after`, нет идемпотентного повтора, нет статусов
  `tasks_pending`/`state_pending`/`conflict_*` — это S2.
- `open`, `context`, `check` ещё не читают и не валидируют checkpoint — это S2.
- `check` не проверяет схему точек, конфликты финализации и `approx`-предупреждения — S2.
- `approx`-файлы (`h=null`/`redacted`) сравниваются по размеру и mtime; пропуск изменения
  при совпадении этих полей — документированное ограничение.
- Полный набор тестов требует Git; без Git 13 сценариев пропускаются.
- Документация шаблона (`skeleton/README.md`, `AGENTS.md`, `README.md`) ещё указывает
  25 тестов и версию 0.1.0 — обновление в S4/S5.
- Плагин, `install.ps1` и существующая документация в Stage 1 не изменялись.

## Блокеры

Нет. Stage 2 требует отдельного «делай».
