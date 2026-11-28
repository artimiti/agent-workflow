# LOG — журнал разработки Agent Workflow

> Формат: `## [дд.мм.гггг чч:мм] — <задача> — <ГОТОВА / ПРОДОЛЖЕНИЕ>`.
> Дописывать сверху; существующие записи не менять.
> Это журнал разработки раздатчика, а не шаблона `skeleton/`.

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
