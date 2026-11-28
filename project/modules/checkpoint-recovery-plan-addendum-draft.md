# Checkpoint / Recovery — дополнение: пользовательское управление незавершённой работой (черновик, редакция 2)

> **Статус:** черновик дополнения к `project/modules/checkpoint-recovery-plan.md`.
> Не является утверждённой редакцией основного плана и не разрешает реализацию.
> **Основание:** требования пользователя: обнаруживать незавершённую работу, показывать
> состояние и запрашивать решение; автоматическое продолжение запрещено.
> **Зафиксированные решения пользователя:** решения хранятся локально в
> `workflow/recovery/`; `continue` без TTL, привязан к задаче/checkpoint/HEAD/сессии/runID;
> рабочий checkpoint без разрешения запрещён; отмена untracked — только с отдельным
> подтверждением каждого файла; автоматическая отмена staged в MVP запрещена; `finish`
> без разрешения запрещён для обычного завершения, но разрешена идемпотентная
> финализация; `leave` не меняет TASKS; полный отчёт — через `recover`; S2.7/S2.8
> входят в Stage 2.

---

## 1. Назначение дополнения и исходные требования

Дополнение описывает процесс:

```
обнаружение → подробный отчёт → ожидание решения → подтверждённое действие
```

Обязательные действия пользователя:

1. **Продолжить** — явно разрешить агенту продолжить указанную задачу.
2. **Оставить** — сохранить состояние и изменения; задача остаётся незавершённой и
   показывается при следующих запусках; автопродолжения нет.
3. **Отменить изменения** — запросить отмену; сначала показывается точный план и список
   файлов; реальные изменения — только после отдельного подтверждения.
4. **Подробнее** — подробный отчёт без изменения файлов, состояния задачи и разрешений.

Ключевые принципы:

> Наличие checkpoint, вывод `open`, текст в `contextText` или сообщение плагина
> **не являются разрешением пользователя**. Разрешение — отдельное действие,
> зафиксированное движком.

> Новое прерывание не должно приводить к автоматическому продолжению без нового
> решения пользователя.

### 1.1. Что уже есть в Stage 1

| Механизм | Фактическое состояние |
|---|---|
| `checkpoint N --next …` | Создаёт append-only точку с `done/checked/started/left/next/problems` |
| Git-снимок | `git.files[]`: путь, `s`, `h`, `i`, `z`, `m`, `o`, `approx`; без содержимого/diff |
| Сравнение | `diffSnapshot`: added/removed/changed/staged/restaged/approxChanged/unknown |
| `latestCheckpoint`/`validateCheckpoint` | Есть; final/legacy, схема |
| `open` | Read-only: задачи, захваты, сессии, LOG |
| `contextText` | Бриф; жёсткий P1-бюджет — Stage 2 |
| `finish` | Пока старый: TASKS → state, без final-точки/CAS |
| `check` | Пока не валидирует checkpoint/решения |
| `claims`/`sessions` | Runtime TTL 3 ч/24 ч; не persistent-решение |

Stage 1 даёт **данные**, но не процесс решения.

### 1.2. Что отсутствует

- persistent-решение «Оставить»;
- одноразовое разрешение «Продолжить»;
- отдельная команда `recover`;
- gating `claim`/`finish`/рабочих checkpoint;
- безопасная отмена;
- классификация backlog vs interrupted;
- учёт нескольких задач без смешивания;
- проверка решений в `check`;
- плагинный баннер (Stage 3).

### 1.3. Threat model MVP

Злонамеренный агент с полным shell-доступом от имени **того же OS-пользователя** —
**вне scope MVP**.

Следствия:

- система **не обеспечивает** защиту от такого нарушителя;
- env (`PROTOCOL_SESSION`, `PROTOCOL_RUN_ID`), session lease, claim и recovery-файлы
  **не имеют криптографически подтверждённого происхождения**;
- проверки согласованности и fail-closed защищают от ошибок, устаревшего состояния,
  случайных несоответствий и нового запуска, но **не** от злонамеренного изменения
  файлов тем же OS-пользователем;
- нельзя заявлять более высокий уровень безопасности, чем это;
- если нужен уровень выше — требуется отдельный plugin-tool/OS-механизм доверия,
  которого в текущем API/CLI нет.

---

## 2. Пользовательские сценарии

### Ситуация A — обнаружение после прерывания

1. Агент работал над №52, создал checkpoint, сессия/процесс прерваны.
2. При новом запуске `session.context` вливает бриф; `open`/`contextText` показывают
   `ТРЕБУЕТСЯ РЕШЕНИЕ`, но **не** дают команду «продолжай».
3. Пользователь запускает `protocol recover 52` (или `--details`).
4. Движок собирает отчёт:
   - задача, TASKS-статус;
   - что сделано/что осталось и важные решения (`done/started/left/next/problems`);
   - время/статус/файл последней точки;
   - изменённые файлы и Git-дрейф через `diffSnapshot`;
   - статус финализации (`tasks_pending`/`state_pending`/`conflict_*`/`legacy_final`);
   - активные claims/sessions;
   - безопасные действия и ограничения cancel;
   - заявленные проверки (`checked`), но **не** выдуманные результаты тестов.
5. Файлы не меняются. Пользователь выбирает действие.
6. Только после явного `--continue`/`--leave`/`--cancel --apply` движок меняет
   разрешение/файлы; `--details` не меняет ничего.

### Ситуация B — «Оставить»

1. Пользователь: `protocol recover 52 --leave`.
2. Движок пишет `workflow/recovery/52.json` с `action:"leave"`, `status:"active"`.
3. **TASKS/STATUS/LOG/checkpoint не меняются**; задача остаётся открытой.
4. `open`/`next`/`contextText` продолжают показывать задачу как незавершённую, но
   **не** предлагают продолжение и не запускают его.
5. Решение читается после перезапуска; задача снова показывается.
6. `leave` не теряется при новом checkpoint/HEAD; отчёт просто показывает актуальный
   дрейф.
7. `leave` не является разрешением; `claim`/`finish`/рабочий checkpoint блокируются.
8. Если в момент `--leave` есть чужой активный claim/session, решение сохраняется как
   `status:"held"` (не теряется), claim не меняется, TASKS не меняется; `open` показывает
   конфликт. Активация — только после отдельного `recover --leave` в безопасный момент.

### Ситуация C — «Продолжить»

1. Пользователь: `protocol recover 52 --continue` (sessionID/runID приходят из
   plugin env как кандидата, не из аргумента и не как доказательство).
2. Движок требует session identity; без неё `continue` отклоняется.
3. Пишется решение `action:"continue"`, `status:"active"` с привязкой:
   - `task: 52`;
   - `checkpointId`/`checkpointHash`;
   - `gitHead`;
   - `session`;
   - `owner`.
4. Разрешение **не запускает работу**. Оно позволяет только `claim 52` в этой сессии.
5. `claim 52` проверяет решение и **потребляет** его (`consumed`, `claimId`).
6. После claim агент работает; новые checkpoint в той же сессии допустимы.
7. Новое прерывание — другой `runID`/сессия — разрешение недействительно; требуется новое
   решение. Повторный claim после consumed — отказ.

### Ситуация D — «Отменить изменения»

1. Пользователь: `protocol recover 52 --cancel`.
2. Движок **не меняет файлы**. Он строит план:
   - какие пути будут восстановлены/удалены;
   - staged/unstaged/untracked;
   - какие условия безопасности выполнены/не выполнены;
   - что не будет тронуто (TASKS/LOG/STATUS/коммиты/чужие задачи).
3. Если безопасность не доказана — `refused`, ноль изменений, причина.
4. Если безопасно — пользователь отдельно подтверждает:
   `protocol recover 52 --cancel --apply`.
5. Для каждого untracked-файла требуется отдельное подтверждение:
   повторяемый `--confirm-untracked <path>` (по одному на файл).
6. Перед удалением каждого untracked — повторная проверка `h/z/m`; изменение после
   подтверждения → отказ без частичных действий.
7. Staged-изменения в MVP не отменяются автоматически; `--allow-staged` отсутствует.

### Ситуация E — «Подробнее»

`protocol recover 52 --details`:

- только чтение;
- не пишет решение;
- не меняет checkpoint/TASKS/state;
- показывает состояние, дрейф, проблемы, ограничения cancel;
- может вызываться многократно.

### Ситуация F — несколько незавершённых задач

1. `open`/`contextText` показывают **список** задач, требующих решения, без смешивания.
2. Решение — **по одной задаче**: `recover 52`, `recover 53`.
3. Нет `--all` в v1: массовое решение слишком рискованно.
4. Решение №52 не меняет №53; cancel проверяет пути других checkpoint и отказывается
   при пересечении.
5. Полный отчёт — только `recover N`; `open` — краткий список.

---

## 3. Модель состояний незавершённой задачи

### 3.1. Раздельные измерения

Нельзя смешивать TASKS-статус и recovery-состояние.

| Измерение | Значения | Где хранится |
|---|---|---|
| Статус задачи | `СВОБОДНА / В РАБОТЕ / ПЕРЕХВАЧЕНА / ГОТОВА` | `TASKS.md` |
| Потребность в решении | `none / checkpoint / interrupted / finalization` | вычисляется |
| Решение пользователя | `none / leave / continue` | `workflow/recovery/<task>.json` |
| Разрешение на выполнение | `none / active / consumed / invalid` | recovery-файл |
| Отмена | `none / planned / refused / applied` | recovery-файл |
| Финализация | `none / pending / conflict / done / legacy_final` | final-точка + hashes |

`leave` **не меняет** TASKS-статус. Задача может быть `В РАБОТЕ` + `leave` — это нормально.

### 3.2. Recovery-состояния

| Состояние | Условие | Требует решения |
|---|---|---|
| `backlog` | TASKS `СВОБОДНА`, checkpoint нет | нет |
| `checkpoint` | есть рабочий checkpoint | да |
| `interrupted` | checkpoint есть, активной сессии/claim нет | да |
| `finalization_pending` | final-точка + TASKS/state не done | да |
| `finalization_conflict` | hashes не before/after | да |
| `left` | активное решение `leave` | показывать, не продолжать |
| `authorized` | `continue` active и валидно | до claim |
| `claimed_working` | задача `В РАБОТЕ`, claim текущей сессии | нормальная работа |
| `cancelling` | показан план cancel | ждать apply/отмены |
| `cancelled` | cancel применён | задача открыта |
| `finished` | `ГОТОВА` + final done | нет |

Приоритеты: conflict/pending → cancelling → left → authorized → interrupted → backlog.

### 3.3. Почему отдельно

- TASKS — человекочитаемый реестр; recovery — машинное решение.
- `leave` не должен притворяться `СВОБОДНА`/`ГОТОВА`.
- `continue` — не статус задачи, а разрешение.
- `finalization` имеет свои hashes.

---

## 4. Механизм хранения решений

### 4.1. Файл

```
workflow/recovery/<task>.json
```

- локальный runtime; каталог в `.gitignore`;
- не `state.json`, не TASKS, не checkpoint;
- отдельно от CAS-финализации;
- атомарная запись под lock;
- без секретов/содержимого.

### 4.2. Схема

```json
{
  "schema": 1,
  "task": 52,
  "action": "continue",
  "status": "active",
  "decidedAt": "2026-11-28T16:30:00+03:00",
  "decidedBy": "user",
  "session": "ses_…",
  "runID": "run_…",
  "owner": "agent",
  "checkpointId": "20261128T144512123-a3f1c2d4",
  "checkpointHash": "<sha256 точки>",
  "gitHead": "<полный HEAD>",
  "consumedAt": null,
  "claimId": null,
  "cancel": null,
  "note": ""
}
```

`cancel`:

```json
"cancel": {
  "phase": "planned|applied|refused",
  "paths": ["src/a.ts"],
  "untracked": ["src/new.tmp"],
  "untrackedConfirmed": ["src/new.tmp"],
  "staged": ["src/b.ts"],
  "refusedReason": null,
  "appliedAt": null
}
```

### 4.3. Правила

- `leave`: `status:"active"`, без TTL; не потребляется. При чужом активном claim —
  `status:"held"`, конфликт, claim/TASKS не меняются.
- `continue`: `status:"active"` → `consumed` при успешном claim; без TTL, привязан к
  session/runID/checkpoint/HEAD.
- claim/decision старого runID → `stale`; новое решение.
- `cancel`: `planned` → `applied`/`refused`.
- `details`: файл не создаётся.
- При закрытии задачи запись можно оставить как аудит; `prune`/S5 решит.
- Решение не меняет TASKS-статус.

### 4.4. Альтернативы

| Вариант | Оценка |
|---|---|
| `state.json.recovery` | ломает CAS/state-хеши; смешивает ответственность |
| checkpoint-поле `decision` | append-only; `leave` плодит точки |
| `claims` | TTL, не persistent |
| **`workflow/recovery/<task>.json`** | выбран: отдельно, атомарно, persistent |

---

## 5. Разрешение на продолжение и claim lifecycle

### 5.1. Привязка

`continue` действителен только для:

- задачи `task`;
- `checkpointId` + `checkpointHash`;
- `gitHead`;
- `sessionID` из контекста плагина OpenCode (не «доверенное» криптографически —
  см. §1.3 и §5.11);
- `runID` процесса плагина;
- `owner` (если известен).

`sessionID`/`runID` не принимаются как произвольный аргумент `recover --continue`.
Их передаёт плагин, но движок проверяет их согласованность с lease/claim; env сам по
себе не является доказательством.

### 5.2. Потребление

1. Плагин передаёт `PROTOCOL_SESSION`/`PROTOCOL_RUN_ID` как кандидатов; движок
   сверяет их с session lease.
2. `recover N --continue` без env/lease → отказ.
3. Решение пишется `status:"active"`.
4. `claim N` проверяет task/checkpoint/HEAD/session/runID/owner.
5. При успехе `claim` пишет в claim `session`/`runID`/`claimId`, а решение —
   `status:"consumed"`.
6. После claim работа в этой сессии/runID разрешена; новые checkpoint в ходе работы
   не инвалидируют claim.
7. Повторный claim после consumed — отказ.
8. Новое прерывание (другой runID или другая сессия) — новое решение.

### 5.3. Две идентичности: sessionID и runID

Одного `sessionID` недостаточно: пользователь может возобновить **ту же** сессию после
перезапуска OpenCode. Нужны две привязки:

| Идентификатор | Источник | Смысл |
|---|---|---|
| `sessionID` | OpenCode event/hook | логическая сессия |
| `runID` | плагин при своём старте (UUID) | конкретный запуск процесса/сервера |

`runID` меняется при новом запуске OpenCode/плагина, даже если `sessionID` прежний.
Это отличает «продолжаю ту же активную работу» от «возобновил сессию после прерывания».

### 5.4. Session lease

Плагин ведёт `workflow/sessions/<sessionID>.json`:

```json
{
  "sessionID": "ses_…",
  "runID": "run_…",
  "startedAt": "…",
  "heartbeatAt": "…",
  "pid": 1234
}
```

- `runID` генерируется при инициализации плагина;
- heartbeat обновляется на prompt/context;
- если `runID` в файле не совпадает с текущим — старая сессия считается прерванной;
- старый claim с другим `runID` не даёт права на finish/claim без нового решения.

### 5.5. Claim lifecycle (обязательный сценарий)

Сценарий пользователя:

1. `continue` создан.
2. `claim` получен, `consumed`.
3. Агент выполнил часть работы.
4. Сессия прервана.
5. Пользователь возобновляет **ту же** сессию с прежним `sessionID`.

Поведение:

| Шаг | Действие |
|---|---|
| 1 | `recover --continue` пишет decision с sessionID/runID/checkpoint/HEAD |
| 2 | `claim` проверяет и потребляет decision; claim получает sessionID/runID |
| 3 | checkpoint в ходе работы; claim активен |
| 4 | процесс/сессия прерывается; **новый runID** при следующем старте |
| 5 | `open`/`context` видят claim.runID != current runID → `stale claim`, `требуется решение` |
| 6 | `claim` без нового `continue` → отказ; старый claim не используется |
| 7 | `finish` без нового valid claim → отказ; старый claim не годится |

**Ключевое:** привязка к `sessionID` сама по себе не решает шаг 5. Нужен `runID` и
проверка claim/decision.

### 5.6. Как обнаруживается прерывание

| Сигнал | Доступность | Поведение |
|---|---|---|
| Новый runID плагина | есть при перезапуске OpenCode/плагина | claim/decision старого runID → `stale`; новое решение |
| `session.error` с `MessageAbortedError` | event API 1.18.21 | пометить claim/decision `interrupted`; новое решение |
| `session.status` `idle` | event API | **не** считать прерыванием: это конец хода, сессия жива |
| `session.deleted` | event API | сессия завершена; claim stale |
| Внезапное убийство процесса | события может не быть | новый runID при старте; старый claim stale |
| Нет сигнала/нет runID | ограничение | fail-closed: recovery continue/claim/finish недоступны до решения |

`session.idle` нельзя использовать как «сессия прервана»: агент штатно завершает каждый
ход. Отличать надо runID/claim epoch, а не idle.

### 5.7. Если OpenCode не сообщил причину завершения

- После перезапуска новый `runID` уже является доказательством нового запуска.
- Внутри того же процесса без `session.error`/abort сигнала достоверно определить
  «прерывание» **невозможно**. Система не должна делать вид, что определила его.
- Если сигнал есть (`MessageAbortedError`, новый runID, удаление сессии) — fail-closed:
  старый claim не используется для finish; требуется решение.
- Если сигнал отсутствует и процесс жив, система может не отличить тихий abort от idle;
  claim может остаться активным. Это **принятое документированное ограничение API**.
- Per-turn confirmation в MVP **не вводится**.
- Если состояние можно распознать как неопределённое (нет lease/runID, lease/claim
  несогласованы, сигнал противоречив), новые recovery-операции, требующие авторизации,
  работают **fail-closed**.
- Полностью закрыть окно тихого abort можно только изменением lifecycle API OpenCode
  (обязательное событие завершения), чего в текущем API нет.
- `open`/`recover` показывают последнее достоверное состояние и «причина завершения
  неизвестна», а не выдумывают событие.

### 5.8. Перезапуск OpenCode и возобновление сессии

- Новый процесс → новый `runID` → все старые claim/continue `stale`.
- Тот же `sessionID`, новый `runID` → **новое решение**.
- Тот же `runID`, тот же `sessionID`, штатный idle → разрешение/claim могут
  продолжаться; это не прерывание.
- `compaction` не меняет runID/sessionID; синтетический auto-continue после compaction
  должен быть отключён при recovery (см. §10).

### 5.9. Ограничение области

- №52 не открывает №53.
- `recover 52 --continue` не меняет решение №53.
- Массового `--all` нет.
- Claim одной задачи не даёт прав на другую.

### 5.10. Если session/runID недоступны

- `recover --details` работает (read-only).
- `recover --continue`, recovery `claim`, `finish` — **fail-closed**.
- Нельзя подменять sessionID на `owner` или произвольный `--session`: новый чат того же
  агента смог бы автоматически продолжить.
- Обычные (не recovery) задачи могут работать по текущему claim-протоколу; recovery
  требует plugin context + live lease; env сам по себе недостаточен.

### 5.11. Доверие к идентификаторам и подмена env

`PROTOCOL_SESSION`/`PROTOCOL_RUN_ID` — **транспорт, а не доказательство**. Shell-команда
может переопределить переменные (`$env:...` в PowerShell, `VAR=... command` в shell).
Поэтому движок проверяет их не как доверенные, а как **кандидатов**:

1. `sessionID`/`runID` должны совпасть с **живым session lease** из
   `workflow/sessions/<sessionID>.json`.
2. `runID` должен совпадать с текущим runID; старый/повторно использованный runID →
   `stale`.
3. `sessionID` без lease/с чужим lease → отказ.
4. `claim` должен содержать те же session/runID; иначе `finish`/continuation → отказ.
5. `workflow/recovery/<task>.json` должен ссылаться на тот же runID/checkpoint/HEAD.

Ограничения:

- тот же OS-пользователь может прочитать/изменить lease, claim и recovery-файлы;
  криптографической подписи в OpenCode/CLI нет;
- поэтому система **не защищает от злонамеренного агента с полным shell-доступом**;
- она защищает от устаревших env/claim, случайного переиспользования и нового запуска;
- Stage 3 spike должен проверить, можно ли запретить `PROTOCOL_*`-присваивания и прямые
  `recover --continue` через `tool.execute.before`/`permission.ask`; если нельзя —
  зафиксировать остаточный риск и fail-closed для отсутствующих/несогласованных данных.

`recover --continue`, recovery `claim` и `finish` **не считают env доверенным** только
по факту наличия. Без lease/совпадения — отказ.

---

## 6. Checkpoint: рабочие, остановка, авария, финал

### 6.1. Типы

| Тип | Когда | Разрешение | Может авторизовать? |
|---|---|---|---|
| `working` | в ходе разрешённой задачи | active claim/continue | нет; это следствие |
| `stop` | штатная остановка/передача | не требуется | **нет** |
| `emergency` | аварийная фиксация после сбоя | не требуется | **нет** |
| `final` | `finish` авторизованной задачи | claim/continue или retry | **нет** |

В checkpoint добавить `kind` и `authorization`:

```json
"kind": "working|stop|emergency|final",
"authorization": {
  "kind": "claim|continue|none|finalization",
  "session": "…",
  "runID": "…",
  "claimId": "…"
}
```

### 6.2. Рабочий checkpoint

- Разрешён только при активном claim/continue для этой задачи и сессии.
- Без разрешения `checkpoint N` → отказ с указанием `recover N`.
- Не может быть создан «на всякий случай» агентом до решения.

### 6.3. Штатная остановка (`checkpoint --stop`)

- Разрешена без `continue`: это фиксация состояния, а не разрешение.
- Явно помечается `kind:"stop"`, `authorization.kind:"none"`.
- Не меняет TASKS/state, не создаёт permission.
- `open`/`recover` показывают её, но `claim`/`finish` всё равно требуют решение.
- Не считается рабочим прогрессом для автоматического продолжения.

### 6.4. Аварийная фиксация (`checkpoint --emergency`)

Разрешена агенту как **best-effort** после обнаруженной аварийной ситуации, но только
явной командой. Она не гарантирует фиксацию при внезапном завершении процесса: единого
hook «процесс убит» в API нет.

Реальные события/ситуации:

| Ситуация | Сигнал | Можно ли создать точку |
|---|---|---|
| Штатная остановка по команде пользователя | явная команда | `--stop` |
| Остановка по решению агента | явная команда | `--stop` |
| Ошибка инструмента | `tool.execute.after`/`session.error` (если есть) | `--emergency` после ошибки |
| Ошибка модели | `session.error` (не всегда abort) | `--emergency`, если агент ещё жив |
| Остановка сессии | `session.deleted`/`session.status` | точка уже могла быть создана; новую не гарантирует |
| Внезапное убийство процесса | события может не быть | **гарантии нет**; используется последняя точка |

- `kind:"emergency"`, `authorization.kind:"none"`.
- Не является разрешением; `recover` всё равно спрашивает.
- Если процесс убит, новой точки не появляется; используется последняя
  `working`/`stop`/`emergency`.
- Запрещено трактовать emergency/stop как `continue`.
- `session.idle` не является аварией: это нормальное завершение хода.
- `MessageAbortedError` — явный abort; можно пометить прерывание, но это событие
  доступно только если API его доставил.

### 6.5. Финальная точка

- Создаётся только `finish` после авторизованной работы.
- `kind:"final"`; `finish`-блок с before/after.
- Не является разрешением на новую работу.
- Legacy final без блока — `legacy_final`, не автопродолжение.

### 6.6. Запрет обхода

`checkpoint --stop/--emergency` не должны:

- менять TASKS/state;
- создавать `continue`;
- сбрасывать `leave`;
- разрешать `claim`;
- автоматически запускать работу.

`check` должен показывать stop/emergency как «снимок без разрешения».

---

## 7. Механизм безопасной отмены и ограничения

### 7.1. Что хранит checkpoint

Checkpoint содержит:

- путь, `s`, `h`, `i`, `z`, `m`, `o`, `approx`;
- **не содержит** содержимое, diff, baseline, полный список чистых файлов.

Следствия:

- восстановить содержимое из checkpoint нельзя;
- baseline — только Git (`HEAD`/индекс), если файл был чистым на checkpoint;
- файл, грязный на checkpoint, имеет неизвестный baseline;
- принадлежность изменения задаче не доказывается.

### 7.2. Обязательные условия cancel

1. Задача открыта; final/pending нет.
2. Есть валидный checkpoint (не final).
3. Нет активных чужих claims/sessions; только текущая.
4. Git доступен; HEAD и ветка совпадают с checkpoint.
5. Для каждого пути:
   - не был грязным в checkpoint (`cp.git.files` не содержит путь);
   - не встречается в checkpoint другой задачи;
   - состояние однозначно сопоставимо с `cp.head`.
6. Нет staged-изменений в затрагиваемых путях. **Автоматическая отмена staged в MVP
   запрещена; `--allow-staged` не существует.**
7. Пользователь увидел точный список и выполнил `--cancel --apply`.
8. Для каждого untracked — отдельное `--confirm-untracked <path>` и повторная проверка.

Иначе — `refused`, ноль изменений. Это штатный результат.

### 7.3. Разделение изменений

| Тип | Поведение |
|---|---|
| tracked, чистый на checkpoint | `git restore --source=<cp.head> --worktree -- <path>` |
| tracked, staged | **refuse**; ручное решение вне системы |
| tracked, грязный на checkpoint | refuse: baseline неизвестен |
| tracked, удалён | restore из `cp.head`; staged-удаление → refuse |
| untracked, путь есть в плане | только по `--confirm-untracked`, после recheck; происхождение не доказано |
| untracked, был в checkpoint | refuse |
| путь в другом checkpoint | refuse |
| HEAD/ветка изменились | refuse |

### 7.4. Untracked: точный протокол

1. `recover N --cancel` показывает список с нормализованным `p`, `h`, `z`, `m`.
2. Путь обязан:
   - быть нормализован (`path.resolve`/`path.relative`, без `..`);
   - находиться внутри рабочей директории;
   - не быть абсолютным/внешним/ glob/маской.
3. Пользователь подтверждает **каждый** точный путь:
   `--confirm-untracked "path"` (повторяемый флаг; по одному на файл).
4. Перед удалением:
   - `lstat`;
   - hash/размер/mtime;
   - сравнить с отчётом.
5. Если файл изменился после подтверждения — **refused**, ничего не удалять.
6. Если путь не подтверждён — не удалять.
7. Если `h` нет (`h=null`/`redacted`/unreadable) — refuse.
8. Совпадение `h/z/m` доказывает только «файл не изменился с момента плана», **не**
   принадлежность задаче. Если происхождение неоднозначно — refuse.
9. Удаление запрещено, если путь встречается в другом checkpoint.
10. Никакого `git clean`, удаления по маске/каталогу, массового удаления.
11. Отказ — штатный результат; файл остаётся.

### 7.5. Staged

- Любой staged-путь в зоне cancel → `refused`.
- Причина: сброс индекса может уничтожить подготовленные чужие изменения.
- В MVP нет флага обхода. Пользователь может разобраться вручную; система не делает
  это автоматически.

### 7.6. Коммиты и завершённая работа

- `HEAD != cp.head` → refuse.
- Не делать `reset`/`checkout .`/`clean`.
- Не трогать TASKS/STATUS/LOG/state.
- Не трогать пути других задач/завершённых работ.

### 7.7. Отказ

Вывод:

- причина;
- список путей, которые не будут тронуты;
- что делать вручную;
- нулевые изменения.

---

## 8. Условия обнаружения незавершённой работы

`recoveryRequired(root)`:

1. checkpoint `working`/`stop`/`emergency` + задача открыта;
2. final + `tasks_pending`/`state_pending`/`conflict_*`;
3. TASKS `В РАБОТЕ`/`ПЕРЕХВАЧЕНА` + claim/checkpoint;
4. `В РАБОТЕ` без checkpoint — «нет снимка»: continue/leave возможны, cancel запрещён.

Не считать:

- `СВОБОДНА` без checkpoint (backlog);
- `ГОТОВА` + final done;
- `leave`-задачу — показывать отдельно как «оставлена», не как «немедленно решить».

`open` показывает список и краткий статус; полный отчёт — `recover`.

---

## 9. Изменения CLI и API движка

### 9.1. `recover`

```
protocol recover <N> [--details]
protocol recover <N> --continue          # sessionID/runID только из plugin env + lease
protocol recover <N> --leave
protocol recover <N> --cancel
protocol recover <N> --cancel --apply [--confirm-untracked <path> ...]
```

- `recover N` = `--details`;
- `--continue` без `PROTOCOL_SESSION`/`PROTOCOL_RUN_ID` от плагина → отказ;
  произвольный `--session` не принимается;
- `--leave` без TTL;
- `--cancel` только план;
- `--apply` обязателен;
- staged не поддерживается, флага нет;
- коды: `0` успех/отчёт, `1` ошибка ввода, `2` требуется решение/конфликт,
  `3` cancel refused (штатно).

### 9.2. Интеграция

| Команда | Изменение |
|---|---|
| `open` | список `RECOVERY REQUIRED` + краткий статус; без полного отчёта |
| `next` | при незавершённой задаче — «требуется решение», не следующий шаг |
| `contextText` | P1-баннер `ТРЕБУЕТСЯ РЕШЕНИЕ`; подробности в `recover` |
| `check` | валидация решений, stop/emergency, finalization, runID/session |
| `claim` | gate + consume + запись runID/session в claim |
| `finish` | gate по claim текущего runID; idempotent finalization |
| `checkpoint` | `working` gate; `--stop`/`--emergency` без разрешения, non-authorizing |
| `recover` | новый процесс; read-only/details по умолчанию |

### 9.3. Finish-правила

- **Обычный finish** без валидного claim текущего runID/session или `continue` → отказ.
  Старый claim после прерывания (runID mismatch), просроченный или чужой claim не
  считается разрешением.
- **Авторизованный finish**: active claim/continue для задачи; final-точка.
- **Повторный finish**:
  - final + TASKS/state after → `done`, идемпотентно;
  - final + tasks after/state before → только state;
  - final + tasks before/state before → дозавершить;
  - конфликт → отказ, ничего не перезаписывать;
  - legacy final → `legacy_final`, не автопочинка.
- **Незавершённая финализация** уже авторизованной задачи разрешена без нового
  `continue`, если final-точка содержит `authorization` (claim/continue) и CAS сходится.
- Final-точка должна хранить `authorization` (kind/session/runID/claimId), иначе retry
  не считается авторизованным.

---

## 10. Интеграция с плагином OpenCode

### 10.1. Фактическая проверка API (на этой машине)

Проверено:

- OpenCode Desktop/CLI: **2.4.2**;
- `@opencode-ai/plugin`: **1.18.21**;
- `@opencode-ai/sdk`: **1.18.21**.

Установленный `@opencode-ai/plugin` 1.18.21 в типах `Hooks` предоставляет, в частности:

- `event` — события SDK;
- `chat.message`, `chat.params`, `chat.headers`;
- `tool.execute.before` / `tool.execute.after` — с `sessionID`;
- `shell.env` — с `sessionID?`/`callID?`, output — `env`;
- `experimental.session.compacting` — с `sessionID`;
- `experimental.compaction.autocontinue` — `enabled` (по умолчанию `true`);
- `permission.ask`, `command.execute.before`.

Типы событий SDK включают `session.status` (`busy|idle|retry`), `session.idle`,
`session.compacted`, `session.error` (включая `MessageAbortedError`), `session.deleted`.
`session.idle` — **штатный конец хода**, не признак прерывания.

**Важное расхождение:** текущий `skeleton/.opencode/plugins/protocol/index.js` использует
`ctx.session.hook("context")`, `ctx.session.hook("prompt")`, `ctx.tool.hook(...)` и
`ctx.permission.hook(...)`. Эти имена **не видны** в типах `Hooks`/`PluginContext`
установленного пакета 1.18.21. Текущий плагин может работать через legacy/недокументированный
слой, но это нужно доказать отдельным Stage 3-спайком. Нельзя проектировать Stage 3 на
предположении, что `ctx.session.hook` и `shell.env` доступны одновременно.

### 10.2. Как передать sessionID

Предпочтительный механизм — **`shell.env`** установленного API:

```
input:  { cwd, sessionID?, callID? }
output: { env: { PROTOCOL_SESSION, PROTOCOL_RUN_ID, ... } }
```

- плагин получает `sessionID` от OpenCode;
- генерирует `runID` при инициализации;
- пишет/обновляет session lease;
- добавляет `PROTOCOL_SESSION`/`PROTOCOL_RUN_ID` в env shell-команды.

Движок читает env как кандидата и сверяет с session lease; произвольный `--session`
не принимается. Env не является криптографическим доказательством (см. §1.3/§5.11).

Если `shell.env` недоступен в фактическом legacy-слое:

- `recover --details`/`--leave` работают;
- `recover --continue`, recovery `claim`, `finish` — **fail-closed**;
- не подменять sessionID аргументом/`owner`.

Остаточный риск: env можно переопределить в shell-команде. Поэтому Stage 3 должен
дополнительно ограничить прямые вызовы `recover --continue` (tool/permission guard);
env остаётся кандидатом и сверяется с lease. Абсолютной криптографической гарантии на
уровне CLI нет и не заявляется.

### 10.3. Когда пользователь увидит запрос

| Событие | Что делает плагин | Что делает агент |
|---|---|---|
| Новый запуск | `session.context`/`chat.message` добавляет `RECOVERY REQUIRED` + список | показывает отчёт, ждёт |
| Продолжение сессии | `session.prompt`/`chat.message` добавляет краткий баннер | предлагает `recover N` |
| Compaction | `experimental.session.compacting` добавляет контекст; `experimental.compaction.autocontinue` = `false` при recovery | не продолжает автоматически |
| Несколько задач | список; без `--all` | `recover` по одной |

`experimental.compaction.autocontinue` существует в 1.18.21 и по умолчанию включён.
Если его не выключить, compaction может добавить synthetic user «continue» и нарушить
запрет автопродолжения. Это обязательный Stage 3-пункт.

### 10.4. Ответственность

- движок обнаруживает/хранит/проверяет;
- плагин передаёт sessionID/runID и текст баннера;
- агент показывает отчёт и ждёт;
- пользователь выбирает;
- только `recover`/`--apply` меняет.

Текст в контексте **не** является разрешением. Плагин не вызывает `claim`/`finish`/
`recover`; Stage 3 может добавить tool-гейт, но не заменяет CLI.

### 10.5. Ограничения API

- Нет модального диалога; только текст в context/prompt.
- Нет события «процесс убит»; runID при следующем старте — единственный надёжный сигнал.
- `session.idle` не считать прерыванием.
- `MessageAbortedError` — явный abort; другие ошибки не всегда означают прерывание.
- Совместимость текущего legacy-плагина с `shell.env`/`event` 1.18.21 не доказана.
- Более старые версии могут не иметь этих хуков; тогда fail-closed.

### 10.6. Обязательный Stage 3 spike (acceptance gate)

До принятия интеграции проверить на OpenCode **2.4.2**. Каждый пункт имеет PASS/FAIL:

| # | Проверка | PASS | FAIL |
|---|---|---|---|
| 1 | Загрузка плагина | плагин загружен, хуки зарегистрированы | ошибка/хуки не вызваны |
| 2 | Legacy hooks | `session/tool/permission` вызываются с sessionID | не вызываются/падают |
| 3 | `shell.env` | env реально попадает в shell-команду | нет hook/игнорируется |
| 4 | `event` | приходят status/idle/error/compacted | событий нет |
| 5 | sessionID | непустой, стабилен в сессии | отсутствует/меняется |
| 6 | runID | новый при старте, стабилен внутри процесса | не меняется/хаотичен |
| 7 | Compaction | `autocontinue=false` → нет synthetic continue | работа продолжается автоматически |
| 8 | Старый claim | после нового runID отклоняется | принимается |
| 9 | Env override | подмена блокируется/детектируется | не детектируется |
| 10 | Finish/fail-closed | старый claim не даёт finish; uncertain → отказ | старый claim проходит |

Если хотя бы один пункт FAIL — интеграция **не принимается**. Нужно пересмотреть адаптер/
механизм передачи sessionID, а не ослаблять требования безопасности.

---

## 11. Распределение по Stage 2–5

| Stage | Содержание |
|---|---|
| **S2.7** | detection, `recover` details/continue/leave, recovery-файл, gating `claim`/`finish`/working checkpoint, `open`/`next`/`context`-баннеры, `check`-валидация, T40–T52, T61–T63, T65–T67, T69–T70, T72–T75 |
| **S2.8** | cancel plan/apply, untracked per-file confirm, staged refusal, T53–T60, T76–T78 |
| **S3** | плагин: context/prompt-баннер, shell.env/event, no auto, compaction, **обязательный spike §10.6**, T64/T68/T71/T73 |
| **S4** | `AGENTS.md`: правило «не продолжать без `recover --continue`» |
| **S5** | документация, установщик, релиз, чистая установка |

S2.7/S2.8 — подэтапы Stage 2, не новый Stage. Последовательность S1→S2→S3→S4→S5
сохраняется.

---

## 12. Затрагиваемые файлы и функции

| Файл | Изменение |
|---|---|
| `skeleton/workflow/tools/protocol.mjs` | `recoveryDir`, `readRecovery`, `writeRecovery`, `recoveryRequired`, `recoveryDetails`, `cmdRecover`, `continueDecision`, `consumeContinue`, `cancelPlan`, `isCancelSafe`, `applyCancel`, `finalizationStatus`, `assertTrustedContext`/session lease; gates в `cmdClaim`/`cmdFinish`/`cmdCheckpoint`; `cmdOpen`/`cmdNext`/`cmdCheck`/`contextText`/`HELP` |
| `skeleton/workflow/tools/protocol.test.mjs` | T40–T78 |
| `skeleton/.gitignore` | `workflow/recovery/` |
| `skeleton/.opencode/plugins/protocol/index.js` | S3: `shell.env` (`PROTOCOL_SESSION`/`RUN_ID`), event/compaction, баннер/гейт |
| `skeleton/AGENTS.md` | S4: правило |
| `README.md`, `install/README.md` | S5 |
| `project/modules/checkpoint-recovery-plan.md` | только после утверждения addendum |
| `state.json`, TASKS/STATUS/LOG, `install.ps1` | не менять в S2.7/S2.8 |

---

## 13. Тестовые сценарии

| # | Сценарий |
|---|---|
| T40 | detection: checkpoint/interrupted/finalization |
| T41 | details read-only (hash до/после) |
| T42 | continue без plugin env/lease → отказ; с env+lease → active |
| T43 | claim consume; повторный claim → отказ |
| T44 | тот же sessionID, новый runID → invalid; checkpoint/HEAD mismatch |
| T45 | continue №52 не открывает №53 |
| T46 | leave persist; TASKS не меняется; claim блокирован; чужой claim → held |
| T47 | leave + новый checkpoint/HEAD: задача видна, автопродолжения нет |
| T48 | working checkpoint без claim/continue → отказ |
| T49 | stop/emergency checkpoint без разрешения; не авторизует |
| T50 | finish без claim/continue → отказ |
| T51 | авторизованный finish + CAS; idempotent after |
| T52 | finalization pending/conflict; retry/refusal |
| T53 | cancel safe: tracked clean restore |
| T54 | cancel dirty baseline → refused |
| T55 | cancel HEAD/branch changed → refused |
| T56 | cancel staged → refused; no `--allow-staged` |
| T57 | untracked exact list; per-file confirm; recheck |
| T58 | untracked changed after confirm → refused |
| T59 | cancel other checkpoint/active session → refused |
| T60 | cancel не меняет TASKS/STATUS/LOG/state; commits untouched |
| T61 | multiple tasks: per-task decisions, no mixing |
| T62 | open list vs recover details; no auto |
| T63 | atomic recovery write; no .tmp/secrets |
| T64 | plugin prompt/context only text (Stage 3 integration) |
| T65 | session lease: new runID with same sessionID → stale claim/decision |
| T66 | `session.idle` не инвалидирует claim/decision |
| T67 | `session.error` MessageAbortedError → interrupted; new decision |
| T68 | `shell.env` transport (Stage 3 spike): env without `--session`; missing → fail-closed |
| T69 | continue→claim→нормальный idle: claim остаётся валидным |
| T70 | continue→claim→перезапуск/новый runID: старый claim недействителен |
| T71 | continue→claim→compaction: нет авто-продолжения |
| T72 | тихий обрыв/неопределённое состояние: fail-closed |
| T73 | подмена env/claim: lease mismatch → отказ (или подтверждённая защита) |
| T74 | finish с действующим claim текущего runID: разрешён |
| T75 | finish со старым/чужим claim: запрещён |
| T76 | untracked path вне root/absolute/`..` → refused |
| T77 | h/z/m совпали, но путь в другом checkpoint/происхождение неоднозначно → refused |
| T78 | mass/glob/`git clean` запрещены; only exact paths |

---

## 14. Критерии приёмки

1. Незавершённая задача обнаруживается отдельно от backlog.
2. `recover --details` — read-only; полный отчёт.
3. `continue` без plugin env/lease/session/runID → отказ; с ними → одноразовое; claim consume.
4. Тот же sessionID, новый runID / другой checkpoint/HEAD → новое решение; `session.idle`
   не инвалидирует. Неопределённое состояние claim (нет lease/runID/сигнала) → fail-closed.
5. `leave` persists; TASKS не меняется; автопродолжения нет; при чужом claim — `held`
   без изменения claim.
6. Working checkpoint без разрешения → отказ; stop/emergency non-authorizing.
7. `finish` без авторизации → отказ; авторизованный/idempotent — разрешён.
8. `cancel` staged → refused; untracked exact normalized path per-file confirm + recheck;
   происхождение не считается доказанным.
9. Cancel не трогает коммиты/чужие/завершённые/TASKS/state.
10. `open`/`next`/`context` не запускают работу.
11. Несколько задач — per-task.
12. Все Stage 2-тесты + Stage 1 regression.
13. Stage 3 spike §10.6 подтверждает загрузку плагина, legacy hooks, `shell.env`, `event`,
    sessionID/runID, compaction и невозможность старого claim; иначе интеграция не принята.
14. `PROTOCOL_SESSION`/`RUN_ID` не считаются доверенными без live lease; env/claim
    mismatch → fail-closed.
15. Плагин/установщик не менялись до S3/S5.

---

## 15. Риски, ограничения, нерешённые вопросы

### 15.1. Риски

| Риск | Смягчение |
|---|---|
| Невозможно доказать авторство изменений | cancel только clean baseline/HEAD; иначе refused |
| Dirty-at-checkpoint | refuse |
| Staged | refuse; нет обхода |
| Untracked | per-file confirm + recheck; иначе refuse |
| Чужие сессии/задачи | проверка claims/sessions/other checkpoints |
| Continue переживает рестарт | session binding + consume |
| Плагин не может диалог | CLI/agent; плагин только текст |
| `leave` потеряется | persistent file; no TTL |
| Несколько задач | per-task |
| `checkpoint --stop` как обход | `authorization:none`; gates |
| Тесты медленные | unit/Git split; критерий времени |
| Session ID недоступен | refuse continue; Stage 3 UX |

### 15.2. Ограничения

- Нет содержимого/baseline — cancel ограничен.
- Нет daemon/timer.
- Нет модального UI.
- `workflow/recovery/` локальный; при переносе машины решение теряется.
- `checked` — заявленная проверка, не доказанный тест.
- `finish` finalization retry требует `authorization` в final-точке.
- Установленный `@opencode-ai/plugin` 1.18.21 имеет `shell.env`/`event`, но текущий
  плагин использует `ctx.session.hook` и не импортирует эти типы; совместимость не
  доказана.
- `shell.env` можно переопределить в shell-команде; это не криптографическая гарантия.
- `workflow/recovery/`, `claims/`, `sessions/` — обычные файлы; тот же OS-пользователь
  может их изменить. Система не защищает от злонамеренного агента с полным shell-доступом.
- `session.idle` — нормальный конец хода, не прерывание.
- Внезапное убийство процесса не даёт события; runID при следующем старте — только
  косвенный признак.
- Внутри одного процесса без `MessageAbortedError`/`session.error` невозможно отличить
  штатный idle от тихого обрыва; claim может остаться активным. Это остаточное
  ограничение API.
- `experimental.compaction.autocontinue` по умолчанию `true`; его нужно выключать при
  recovery, иначе compaction может запустить synthetic continue.
- Старые версии OpenCode могут не иметь нужных hooks; тогда fail-closed.

### 15.3. Вопросы, требующие решения

Решение «локально, в `workflow/recovery/`, вне Git» уже зафиксировано пользователем и не
пересматривается. Threat model same-user spoofing и тихий abort также зафиксированы:
они вне scope/приняты как ограничение API, per-turn confirmation в MVP не вводится.

1. Доступен ли `shell.env`/`event` в фактическом legacy-слое плагина? Нужен Stage 3
   spike; если нет — `continue` fail-closed.
2. Достаточно ли явной команды `checkpoint --stop` или её должен инициировать только
   пользователь? (Рекомендация: явная команда, non-authorizing.)
3. Достаточно ли повторяемого `--confirm-untracked <path>` на файл? (Рекомендация: да,
   по одному пути на флаг.)

### 15.4. Минимальная реализация

1. `workflow/recovery/<task>.json` + `recover`.
2. Detection + details + leave/continue + gates.
3. `continue` requires plugin context (session/runID) + lease; consumed by claim.
4. Working checkpoint gate; stop/emergency non-authorizing.
5. Finish gate + authorized retry.
6. Cancel only clean tracked; staged/untracked safe rules.
7. Stage 3 spike; then plugin/AGENTS.

---

## Приложение A. Соответствие решениям пользователя

| Решение | Как учтено |
|---|---|
| Локально `workflow/recovery/`, не state | §4 |
| Same-user malicious spoofing вне scope; env/lease/claim без crypto | §1.3, §5.11 |
| Тихий abort — ограничение API; per-turn не в MVP | §5.6–5.8, §15.2 |
| Stage 3 spike — обязательный gate | §10.6, §11 |
| Continue без TTL, task+checkpoint+HEAD+session+runID, claim consume | §5 |
| Рабочий checkpoint без разрешения запрещён; stop/emergency исключения | §6 |
| Untracked per-file confirm + normalized path + recheck | §7.4 |
| Staged auto-cancel запрещён, без `--allow-staged` | §7.5 |
| Finish без разрешения запрещён; authorized idempotent | §9.3 |
| Leave не меняет TASKS | §3.1, §4.3 |
| Full report via recover; open list | §2, §8, §9.2 |
| S2.7/S2.8 inside Stage 2 | §11 |
