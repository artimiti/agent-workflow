# Checkpoint Recovery — MVP Plan (Variant A)

> **Статус:** план подготовки, реализация не начата. Ждёт отдельного «делай».
> **Нормативная база:** `project/modules/checkpoint-recovery-plan.md`, редакция 5, §20.
> §19 и прежний S2.1–S2.8-planSupplement больше не являются обязательным объёмом.
> **Stage 1:** реализован и опубликован (`5eaf2c9`), не меняется.
> **Этапов после Stage 1:** ровно три — Stage 2, Stage 3, Stage 4.

---

## 1. Цель и границы MVP

### 1.1. Цель

Минимальная надёжная реализация пользовательского управления незавершённой работой:

1. обнаружить незавершённую задачу;
2. показать, что сделано и что осталось;
3. запросить решение пользователя;
4. выполнить только выбранное действие;
5. запретить автоматическое продолжение.

### 1.2. Обязательные действия

| Действие | Поведение |
|---|---|
| `details` | read-only отчёт; без записи и без запуска тестов |
| `continue` | явное одноразовое разрешение; consume через `claim` |
| `leave` | persistent решение; TASKS/state/checkpoint не меняются |
| `cancel` | двухфазная отмена; exact-path; при неопределённости refuse |

### 1.3. Что НЕ входит

- runID, lease, heartbeat, sessionID;
- CAS/final checkpoint/finalization status как обязательный объём;
- `checkpoint --stop/--emergency`;
- отдельный Stage 3 spike;
- S2.1–S2.8;
- новых зависимостей;
- автоматические commit/push.

### 1.4. Что остаётся из Stage 1 без изменений

- `checkpoint`, `publishNew`, схема, Git-снимок, `diffSnapshot`;
- `validateCheckpoint`, `latestCheckpoint`, NUL-парсер;
- 44 Stage 1 теста;
- формат `state.json`, TASKS/LOG/STATUS.

---

## 2. Текущее состояние и проблема реализации

| Подсистема | Сейчас | Что нужно |
|---|---|---|
| `open` | показывает задачи/LOG | + recovery block |
| `next` | может считать следующий шаг | при recovery — «требуется решение» |
| `context` | без recovery banner | короткий banner, полный отчёт в `recover` |
| `claim` | работает без решения | gate + consume `continue` |
| `finish` | работает без решения | gate (claim/leave) |
| `check` | только state/TASKS/LOG | optional recovery validation |
| `workflow/recovery/` | отсутствует | локальные решения |
| plugin | legacy hooks | banner/consent через существующие хуки |

Конфликт с прежним планом:Stage 1 finish остаётся существующим; CAS/final point не
реализуются в MVP. Crash `finish` обнаруживается через `check`; агент решает вручную.

---

## 3. Stage 2 — discovery, report, decisions

### 3.1. Цель

Реализовать весь пользовательский процесс в CLI, без плагина.

### 3.2. Файлы/функции

- `skeleton/workflow/tools/protocol.mjs`:
  - `recoveryDir`, `recoveryPath`, `readRecovery`, `writeRecovery`;
  - `detectRecovery(root)`;
  - `recoveryDetails(root, task)`;
  - `cmdRecover(root, task, flags)`;
  - `assertDecisionForWork(root, task)`;
  - `consumeContinue(root, task)`;
  - gates в `cmdClaim`, `cmdFinish`, `cmdCheckpoint` (только если cần);
  - recovery block в `cmdOpen`, `cmdNext`, `cmdContext`, `cmdCheck`;
  - cancel: `cancelPlan`, `isCancelSafe`, `applyCancel`;
  - `HELP`.
- `skeleton/workflow/tools/protocol.test.mjs`: MVP tests.
- `skeleton/.gitignore`: `workflow/recovery/`.

### 3.3. Detection

`detectRecovery(root)`:

- читает TASKS, claims;
- для открытых задач ищет latest valid checkpoint;
- `needs_decision` если:
  - есть checkpoint (`in_progress/blocked/handoff`) **или**
  - есть неистёкший claim (`expiresAt > now`),
  **и** нет активного `leave` и нет действующего claim после Continue;
- истёкший claim (`expiresAt <= now`) игнорируется как отсутствующий;
- `left` если recovery `leave`;
- `claimed_working` если Continue создал claim;
- `none` для обычного backlog.

Не считать каждую открытую задачу незавершённой.

### 3.4. Report (`recover --details`)

Показывает только сохранённые данные:

- номер/статус задачи;
- последняя точка: `done/checked/started/left/next/problems`;
- Git-дрейф: `diffSnapshot` (пути, HEAD, ветка);
- верхняя запись LOG;
- состояния: `needs_decision/left/claimed_working`;
- безопасные действия и причины отказа cancel.

Не читает логи тестов. Не запускает тесты. Не пишет файлы.

### 3.5. Storage

```
workflow/recovery/<task>.json
{
  "schema": 1,
  "task": 52,
  "action": "continue|leave|cancel",
  "status": "active|consumed|applied|refused",
  "decidedAt": "...",
  "checkpointId": "...",
  "note": "",
  "cancel": null
}
```

- `.gitignore`;
- атомарная запись под `withLock`;
- `leave` не имеет TTL;
- **инвариант:** `action:"continue"` всегда пишется со статусом `consumed` в той же
  операции, в которой создаётся claim. `active continue` на диске не остаётся.

### 3.6. Continue / claim / finish

1. `recover N --continue` — только явное действие пользователя. В одном `withLock`:
   - проверить отсутствие `leave` и активного claim;
   - записать decision `continue` со статусом `consumed`;
   - создать claim через `claimLocked`;
   - работу не запускать.
2. `claim N`:
   - если `needs_decision` или `left` → отказ;
   - если есть неистёкший claim — обычная логика Stage 1;
   - истёкший claim (`expiresAt <= now`) не блокирует: файл можно перезаписать без
     `--force`;
   - отдельного persisted `continue_ready` больше нет.
3. `finish N`:
   - без неистёкшего claim → отказ;
   - `left` → отказ;
   - старый claim после перезапуска не считается новым Continue: требуется явное решение
     пользователя; без runID/lease технически отличить нельзя — fail-closed rule на
     уровне процесса;
   - обычный finish Stage 1 не меняется.
4. `checkpoint` Stage 1 не наделяется новыми правами; stop/emergency в MVP нет.

### 3.7. Отложить (`leave`)

- пользовательское название действия — «Отложить»; внутренняя команда `--leave`, API,
  функции и формат `workflow/recovery/<N>.json` не переименовываются;
- `recover N --leave`: пишет persistent decision;
- TASKS/state/checkpoint не трогаются;
- `open`/`next`/`context` продолжают показывать задачу, но не продолжают;
- снятие — только новым явным `--continue`/`--cancel`.

### 3.8. Cancel

1. `recover N --cancel` — read-only plan + reasons.
2. Conditions:
   - задача открыта;
   - HEAD/ветка == checkpoint;
   - нет чужих claims/sessions;
   - путь нормализован, внутри root, не в другом checkpoint;
   - staged affected → refuse;
   - dirty-at-checkpoint → refuse.
3. Untracked:
   - exact путь;
   - `--confirm-untracked "path"` на каждый файл;
   - recheck `h/z/m` перед удалением;
   - при изменении/ambiguous → refuse.
4. `--apply`:
   - revalidate;
   - tracked: `git restore --worktree -- <path>`;
   - untracked: только точные подтверждённые пути;
   - без `reset`/`clean`/`checkout .`;
   - TASKS/state/LOG/коммиты не трогать.
5. Refuse — штатный результат, 0 изменений.

### 3.9. CLI/API

- `recover <N> --details|--continue (продолжить)|--leave (отложить)|--cancel (отменить) [--apply] [--confirm-untracked path]`
- `open`/`next`: recovery status
- `context`: recovery banner
- `check`: проверка recovery-файлов/точек

Exit codes: 0 ok, 1 validation, 2 decision required, 3 cancel refused.

### 3.10. Errors/fail-closed

- нет решения → claim/finish refuse;
- corrupt recovery → refuse, no auto;
- no plugin transport → в MVP нет зависимости;
- ambiguous cancel → refuse.

### 3.11. Tests Stage 2

- ordinary checkpoint/repeated/broken;
- open report/no auto;
- details read-only/checked only;
- continue → consume+claim in one command; no active continue on disk;
- second continue/claim refuse;
- expired claim TTL 3h ignored and does not block new work;
- old claim after restart without new decision not reused;
- leave across runs/no TASKS;
- claim/finish without decision refused;
- cancel safe/refused;
- HEAD/staged/untracked/dirty/other checkpoint;
- regression 44 Stage1.

### 3.12. DoD / dependencies / rollback

**DoD:** all tests green; no auto; process end-to-end via CLI; leave persists; cancel refuses
unsafe states.

**Dependencies:** none after Stage1.

**Stop/rollback:** if decision semantics unclear — stop; revert Stage2 changes in protocol/tests;
do not delete checkpoints/recovery/user files; no `git reset --hard`.

---

## 4. Stage 3 — OpenCode integration

### 4.1. Цель

Показать recovery banner/решение через уже используемые хуки плагина, без автодействий.

### 4.2. Файлы/функции

- `skeleton/.opencode/plugins/protocol/index.js`
- existing `session.context`/`prompt`-style hooks;
- feature-detect/dependency: `workflow/tools/protocol.mjs` exports recovery status.

### 4.3. Sequence

1. Прочитать recovery status через CLI/API ядра.
2. В new chat/prompt добавить короткий banner:
   `ТРЕБУЕТСЯ РЕШЕНИЕ: recover N --details`.
3. Не вызывать claim/finish/recover.
4. Kill-switch `PROTOCOL-ON` сохраняется.

### 4.4. API assumptions

- **Не** использовать `shell.env`, `event`, compaction и новые hooks без проверки.
- Отдельный spike не требуется; обычная интеграционная проверка Stage 4.
- Если хук недоступен — degrade to CLI-only.

### 4.5. Tests

- banner appears in current plugin;
- no banner when no recovery;
- plugin never auto-runs;
- kill-switch off.

### 4.6. DoD / dependencies / rollback

**DoD:** banner works with existing plugin; no auto; plugin changes minimal.

**Dependencies:** Stage2.

**Rollback:** revert plugin file; protocol CLI still works.

---

## 5. Stage 4 — verification, docs, release

### 5.1. Цель

Проверить MVP, обновить документацию, не changing behavior.

### 5.2. Files

- `skeleton/AGENTS.md` — rule: no auto continue.
- `skeleton/README.md`, `skeleton/workflow/STATUS.md`, `TASKS.md`.
- `install/README.md`, `README.md`, `install.ps1` self-check.

### 5.3. Sequence

1. Full tests: Stage1 44 + Stage2 MVP + plugin integration; `GIT_EXE`.
2. `git diff --check`.
3. Old project compatibility: no `checkpoints/`, no `recovery/`.
4. New project install: `check` clean, context within current behavior.
5. Docs describe `recover`, `leave`, `cancel`, no auto.

### 5.4. DoD

- tests green;
- docs consistent with §20;
- no auto;
- plugin not required for CLI decisions;
- no new dependencies.

---

## 6. Test matrix

| Case | Stage |
|---|---|
| ordinary checkpoint | Stage2 regression |
| repeated checkpoint | Stage2 regression |
| broken checkpoint | Stage2 |
| open report | Stage2 |
| details read-only | Stage2 |
| no decision → claim/finish refused | Stage2 |
| continue → consume+claim atomic | Stage2 |
| active continue on disk absent | Stage2 |
| second continue/claim refused | Stage2 |
| expired claim TTL ignored | Stage2 |
| old claim after restart not reused | Stage2 |
| leave persists across runs | Stage2 |
| leave no TASKS change | Stage2 |
| cancel safe | Stage2 |
| cancel dirty baseline | Stage2 |
| HEAD mismatch | Stage2 |
| staged affected → refuse | Stage2 |
| other checkpoint path → refuse | Stage2 |
| untracked exact confirm | Stage2 |
| untracked changed after confirm | Stage2 |
| untracked ambiguous → refuse | Stage2 |
| mass/glob/clean refused | Stage2 |
| no auto in open/next/context | Stage2 |
| plugin banner | Stage3 |
| plugin never auto | Stage3 |
| full regression 44 | Stage4 |

---

## 7. Risks and limitations

| Risk | Handling |
|---|---|
| old claim after restart | residual within TTL; new decision required; expired claim ignored |
| old Continue after restart | eliminated: consumed atomically, no active file |
| impossible to detect same-user spoofing | out of scope MVP |
| staged cancel | forbidden |
| dirty baseline | refuse |
| untracked ownership unprovable | exact confirm + recheck, otherwise refuse |
| crash in old finish | check detects; no CAS |
| plugin banner without modal | text only |
| lack of API confidence | only existing hooks |
| test duration | full Git suite, realistic budget |

---

## 8. Acceptance

- exactly Stage 2, Stage 3, Stage 4;
- no S2.1–S2.8;
- no runID/lease/heartbeat/sessionID;
- no CAS/final checkpoint/architecture;
- no stop/emergency;
- no separate spike;
- no auto continue;
- leave persistent;
- cancel safe/refused;
- Stage1 unchanged;
- plan ready for review only.

**Status:** Stage 2 ACCEPT, Stage 3 implementation finished; Stage 4 not started.

---

## 9. Расширение после ACCEPT: пятое решение `completed_early`

> Нормативная база — `checkpoint-recovery-plan.md`, редакция 5, §21.
> Это дополнение к принятому Stage 2; Continue/Leave/Cancel/Details не меняются.

### 9.1. Команда и статус

- `recover <N> --complete-early` — «Завершить как есть», явное решение пользователя.
- TASKS: `ЗАВЕРШЕНА ДОСРОЧНО (completed_early, <дата>)`; не `ГОТОВА`.
- Шаг плана: `completed_early`; не `done`. Оба закрытых статуса исключаются из
  open/next/context/checkpoint/claim/finish/recovery и участвуют в prune.
- Claim снимается, `state.next` пересчитывается; агент не запускается.

### 9.2. История

- recovery: `action:"completed_early"`, `status:"applied"`,
  `completedEarly: { done, left, next, point, decidedAt }` из последней точки.
- LOG: верхняя запись «Задача №N — завершена досрочно (completed_early)» с решением
  пользователя и дословно сохранёнными `done/left/next` без фиктивного выполнения.
- Checkpoint и рабочие изменения сохраняются без отката.

### 9.3. Идемпотентность

Повтор на `completed_early`: код 0, без записей; TASKS/LOG/state/recovery не меняются
и в том числе в новом процессе.

### 9.4. Совместимость и тесты

- `details` доступен для закрытой early-задачи; `cancel` для неё недоступен.
- Plugin: banner не показывается.
- Тесты: отдельный статус, шаг плана, история, LOG, сохранение файлов, исключение
  из списков, блокировка действий, идемпотентность, без точки, снятие leave,
  отсутствие banner, регрессия Stage 1–3.

---

## 10. Пользовательская надпись действия: «Отложить»

- Пользовательское название: **«Отложить»**. Внутренние имена не меняются:
  команда `--leave`, состояние `left`, API `readRecovery/writeRecovery`,
  поля `action:"leave"` и формат `workflow/recovery/<N>.json`.
- Где заменяется надпись: HELP и CLI-подсказки, сообщения `recover --leave`,
  banner плагина, примеры команд и пользовательские сценарии обоих планов,
  тексты тестов на эти надписи.
- Поведение не меняется: изменения сохраняются, задача остаётся незавершённой,
  авто-продолжения нет, задача снова появляется при следующих запусках до нового
  решения пользователя.

---

## 11. Корректировка после аудита (реализовано в v0.2.0+)

- Continue сохраняется при новых checkpoint до смены владельца или потери захвата;
  привязка к `checkpointId` снята (`checkpoint-recovery-plan.md`, §22).
- Активный захват без точки и решения — не `needs_decision`.
- `completed_early`: единый критерий закрытого шага в `finish`, `step`, `check`, `prune`.
- Отмена: текущая сессия не блокирует, удалённые файлы — только по точному baseline.
- Плагин: согласие только от пользователя и только на конкретное действие;
  продление захвата по файлам и инструментальной активности.
- HELP и документация не фиксируют число тестов; установщик возвращает ненулевой код
  при провале обязательной самопроверки.

---

## 12. Последовательные чаты (дополнение)

- `refreshClaims` продлевает только свой захват: проверка `owner` + `sessionID` повторно
  под блокировкой ядра (`refreshOwnedClaim`); чужие/неполные записи не изменяются.
- Захват предыдущего чата сразу виден как незавершённая задача и banner Recovery.
- Continue в новом чате: пользователь выбирает «Продолжить», плагин добавляет готовую команду
  с текущими owner/session (`transferInstructions`), агент выполняет её ядро под `withLock`;
  checkpoint не отзывают разрешение.
