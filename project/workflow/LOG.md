# LOG — журнал разработки Agent Workflow

> Формат: `## [дд.мм.гггг чч:мм] — <задача> — <ГОТОВА / ПРОДОЛЖЕНИЕ>`.
> Дописывать сверху; существующие записи не менять.
> Это журнал разработки раздатчика, а не шаблона `skeleton/`.

## [29.11.2026 15:01] — Checkpoint Reminder — ГОТОВА

- Сделано: в плагин протокола добавлена проверка раз в ~15 минут активной работы
  (`checkpointReminder` в `session.hook("prompt")`): сравнение текущего снимка с последней
  валидной точкой через существующие `collectSnapshot`/`diffSnapshot`, отдельные поля
  подавления повторов `lastCheckpointScanAt`/`lastCheckpointReminderAt`, молчание при
  отсутствии Git, повреждённой точке или отсутствии изменений. Напоминание — только текст
  с командой `protocol checkpoint N --next "…"`; плагин не создаёт точки и не пишет LOG.
  Интервал отсчитывается заново после новой точки; LOG-напоминание и Recovery работают
  независимо. План Checkpoints дополнен §8.6.
- Файлы: `skeleton/.opencode/plugins/protocol/index.js`,
  `skeleton/workflow/tools/protocol.test.mjs`,
  `project/modules/checkpoint-recovery-plan.md`; протокольная фиксация —
  `project/workflow/STATUS.md`, `project/workflow/TASKS.md`, `project/workflow/LOG.md`.
- Тесты: полный прогон с `GIT_EXE` — **99/99 pass, 0 fail, 0 skipped**; `node --check`
  и `git diff --check` — без ошибок.
- Осталось / открытыми: нет; ограничение §8.4 плана сохранено (длинный автономный цикл
  без сообщений пользователя не даёт своевременного напоминания, изменения видны на
  следующем `prompt`).
- Границы: ядро Checkpoints, Recovery, пять решений пользователя и передача между чатами
  не изменялись; версия и тег не трогались.

## [28.11.2026 16:12] — Stage 2: пользовательское управление — ГОТОВА (анализ)

- Сделано: сопоставлены требования «Продолжить / Оставить / Отменить изменения /
  Подробнее» с планом, Stage 1 и текущими `open`/`checkpoint`/`context`/`check`/`finish`.
  Определено: автоматическое продолжение запрещено; нужен отдельный `recover`-процесс,
  persistent-решение, gating `claim`/`finish`, безопасная отмена только атрибутируемых
  изменений. Предложены подэтапы S2.7/S2.8, тесты T40+ и ограничения для rollback.
- Файлы: `project/workflow/STATUS.md`, `project/workflow/TASKS.md`,
  `project/workflow/LOG.md` — только протокольная фиксация.
- Тесты: не менялись; актуальный Stage 1 — 44/44 pass с `GIT_EXE`.
- Осталось / открытыми: реализация S2 не начата; нужны решения по `recover`-команде,
  persistent-файлу решений, safety-условиям отмены и gating. Код/тесты/план не менялись.
- Границы: автоматическое продолжение, rollback и пользовательские решения не реализованы;
  Stage 2 не начат.

## [28.11.2026 16:08] — Stage 2: анализ и подготовка плана — ГОТОВА

- Сделано: прочитаны `skeleton/AGENTS.md`, план редакции 3, `project/workflow/*`,
  `protocol.mjs`, тесты и плагин; проверены Git (`main`, `5eaf2c9`, чистое дерево).
  Сверены требования Stage 2: `finish` + CAS, `open`/`context`/`check` с точками,
  P1-бюджет `contextText`, тесты T3–T7/T10–T15/T21–T26/T28–T32/T37/T38.
  Подготовлены перечень изменений, последовательность, риски и критерии готовности.
- Файлы: `project/workflow/STATUS.md`, `project/workflow/TASKS.md`,
  `project/workflow/LOG.md`.
- Тесты: не перезапускались в этом анализе; зафиксирован результат Stage 1 — 44/44 pass
  с `GIT_EXE`, 31 pass / 13 skip без Git.
- Осталось / открытыми: реализация Stage 2 не начата; требуется отдельное «делай».
  Блокирующих противоречий нет; есть уточнения по `finish --problem-task`,
  формату `state.updated` и семантике `open`/`check` (описаны в отчёте).
- Границы: код, тесты, CLI, плагин, установщик и план не изменялись.

## [28.11.2026 15:58] — Stage 1: ядро Checkpoint System — ГОТОВА

- Сделано: реализована кодовая часть Stage 1 по редакции 3 плана —
  `checkpoint` (список/создание), append-only-хранение
  `workflow/checkpoints/<task>/`, схема и валидация, `publishNew` через
  temp + fsync + link, fail-closed `CHECKPOINT_FS_NO_HARDLINK`, opt-in
  `CHECKPOINT_ALLOW_UNSAFE_RENAME=1`; сбор Git-снимка, NUL-парсер
  `git status --porcelain=v1 -z --untracked-files=all` и
  `git ls-files -s -z --`, `diffSnapshot`, хеши `h`/`i`, `redacted`,
  `approx`, `unknown`. `ENGINE_VERSION` → 0.2.0; `checkpoint` добавлен в `HELP`.
- Файлы: `skeleton/workflow/tools/protocol.mjs`,
  `skeleton/workflow/tools/protocol.test.mjs`, `skeleton/.gitignore`;
  протокольная фиксация — `project/workflow/STATUS.md`,
  `project/workflow/TASKS.md`, `project/workflow/LOG.md`.
- Тесты: `GIT_EXE=<path-to-git>; cd skeleton;
  node --test` → **44/44 pass, 0 fail**, ≈11,5 с. Без Git через PATH →
  31 pass, 13 skip, 0 fail.
- Осталось / открытыми: Stage 2 (CAS-`finish`, `open`/`context`/`check`
  с точками, конфликты финализации), Stage 3 (плагин), S4/S5 (документы,
  версия 0.2.0, установщик). `finish` пока старый; `check` не валидирует
  точки. `approx`-файлы сравниваются приблизительно. Документация шаблона
  ещё указывает 25 тестов и 0.1.0. Stage 2 не начат.
- Границы: `skeleton/workflow/STATUS.md`, `TASKS.md`, `LOG.md` не изменялись —
  это часть устанавливаемого шаблона. Код, CLI, плагин, тесты и установщик
  в рамках протокольной фиксации не менялись.
