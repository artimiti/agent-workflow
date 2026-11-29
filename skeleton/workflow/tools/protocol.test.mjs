#!/usr/bin/env node
/**
 * protocol.test.mjs — тесты движка протокола. Зависимостей нет, нужен только Node.js >= 20.
 *
 *   node --test                       (все тесты; ~11 секунд с Git-сценариями)
 *   node --test workflow/tools/protocol.test.mjs
 *
 * Для Git-сценариев задайте GIT_EXE (путь к git.exe), если git не в PATH.
 *
 * Зачем: состояние проекта — это файлы, и ошибка в движке тихо ломает реестр задач.
 * Поэтому claim/finish/check/prune/context проверяются на КОПИИ проекта во временной папке:
 * рабочие файлы проекта тесты не читают и не меняют. Конкурентность проверяется
 * настоящими процессами (node protocol.mjs claim N), а не имитацией ветки кода.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync, cpSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as P from "./protocol.mjs"

const TASKS = `# TASKS — реестр задач

| # | Задача | Статус | Кто взял | Когда |
|---|--------|--------|----------|-------|
| 1 | Первая задача (демо) | СВОБОДНА | — | — |
| 2 | Закрытая задача | ГОТОВА (16.11.2026: закрыто \`protocol finish\`) | сессия A | 16.11.2026 |
`

const STATUS = `# STATUS

**Обновлено:** 16.11.2026 (**этап 0 «Старт»**).

| этап | название | статус |
|---|---|---|
| 0 | Старт | ✅ установлено 16.11.2026 |
`

const LOG = `# LOG — журнал работ

## [16.11.2026 12:00] — Старт проекта — ГОТОВА
- Сделано: развёрнут шаблон.
- Осталось / открытыми: задача №1 — прочитать AGENTS.md.
`

const STATE = `{
  "stage": { "id": "0", "title": "Старт", "status": "open" },
  "stages": [{ "id": "0", "title": "Старт", "status": "open" }],
  "plans": {
    "demo": {
      "title": "Демо-план",
      "status": "open",
      "steps": [{ "id": "A", "task": 1, "title": "Первая задача", "status": "open" }]
    }
  },
  "next": {
    "kind": "step",
    "task": 1,
    "plan": "demo",
    "text": "Шаг A плана «Демо-план»: Первая задача",
    "why": "первый незакрытый шаг"
  },
  "updated": "2026-11-16T12:00:00+03:00"
}
`

/** Записать четыре файла протокола в готовый каталог. */
function seedFixture(dir) {
  const wf = path.join(dir, "workflow")
  mkdirSync(wf, { recursive: true })
  writeFileSync(path.join(wf, "TASKS.md"), TASKS)
  writeFileSync(path.join(wf, "STATUS.md"), STATUS)
  writeFileSync(path.join(wf, "LOG.md"), LOG)
  writeFileSync(path.join(wf, "state.json"), STATE)
}

/** Временная копия проекта: четыре файла протокола, ничего лишнего. */
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "protocol-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  seedFixture(dir)
  return dir
}

/** Вызов CLI на копии: cwd и файлы настоящего проекта не участвуют. */
function run(dir, ...args) {
  const prev = process.env.PROTOCOL_ROOT
  process.env.PROTOCOL_ROOT = dir
  try {
    return P.main(args)
  } finally {
    if (prev === undefined) delete process.env.PROTOCOL_ROOT
    else process.env.PROTOCOL_ROOT = prev
  }
}

const read = (dir, p) => readFileSync(path.join(dir, p), "utf8")
const write = (dir, p, text) => writeFileSync(path.join(dir, p), text)
const taskRow = (dir, n) => P.parseTasks(read(dir, "workflow/TASKS.md")).find((x) => x.num === n)
const stateOf = (dir) => JSON.parse(read(dir, "workflow/state.json"))
const tmpLeft = (dir) => readdirSync(path.join(dir, "workflow")).filter((f) => f.endsWith(".tmp"))
const lockDir = (dir) => path.join(dir, P.LOCK_PATH)

/* ------------------------------------- настоящие процессы (а не имитация гонки) */

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "protocol.mjs")

/** Запуск движка отдельным процессом — ровно то, что делает агент руками. */
function runProcess(dir, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENGINE, ...args], {
      cwd: dir,
      env: { ...process.env, PROTOCOL_ROOT: dir, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.on("close", (code) => resolve({ code, text: out + err }))
  })
}

const claimProcess = (dir, n, owner, env) => runProcess(dir, ["claim", String(n), "--as", owner], env)

/* ------------------------------------------------------------------ разбор */

test("parseTasks: номер, статус и «|» внутри названия", () => {
  const md = ["| # | Задача | Статус | Кто взял |", "|---|---|---|---|", "| 7 | Ошибка | в тексте | В РАБОТЕ (16.11, art) |"].join("\n")
  const [row] = P.parseTasks(md)
  assert.equal(row.num, 7)
  assert.equal(row.statusWord, "В РАБОТЕ")
  assert.equal(row.title, "Ошибка | в тексте")
})

test("parseLog: дата, время, заголовок, «Осталось»", () => {
  const [entry] = P.parseLog(LOG)
  assert.equal(entry.date, "16.11.2026")
  assert.equal(entry.time, "12:00")
  assert.equal(entry.title, "Старт проекта — ГОТОВА")
  assert.match(entry.leftover, /задача №1/)
})

/* --------------------------------------------------- чтение состояния (read) */

test("next: шаг плана и задача", (t) => {
  const res = run(fixture(t), "next")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /СЛЕДУЮЩИЙ ШАГ/)
  assert.match(res.text, /№1/)
})

test("check: чистый проект — без расхождений и с версией движка", (t) => {
  const res = run(fixture(t), "check")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /Расхождений нет/)
  assert.match(res.text, /движок: v\d+\.\d+\.\d+/)
  assert.ok(P.ENGINE_VERSION.length > 0)
})

test("open: незакрытые задачи и «Осталось» из журнала", (t) => {
  const res = run(fixture(t), "open")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /№1/)
  assert.doesNotMatch(res.text, /№2 — .*ГОТОВА/)
})

/* ------------------------------------------------------------------ claim */

test("claim: В РАБОТЕ + захват на 3 часа", (t) => {
  const dir = fixture(t)
  const res = run(dir, "claim", "1", "--as", "art")
  assert.equal(res.code, 0, res.text)
  assert.equal(taskRow(dir, 1).statusWord, "В РАБОТЕ")
  const claim = JSON.parse(read(dir, "workflow/claims/1.json"))
  assert.equal(claim.owner, "art")
  const ttl = Date.parse(claim.expiresAt) - Date.parse(claim.takenAt)
  assert.ok(Math.abs(ttl - P.CLAIM_TTL_MS) < 60_000, "TTL должен быть ≈3 ч, получено " + ttl)
  assert.deepEqual(tmpLeft(dir), [], "временных файлов после записи быть не должно")
})

test("claim: второй чат получает отказ, TASKS не переписан", (t) => {
  const dir = fixture(t)
  run(dir, "claim", "1", "--as", "art")
  const before = read(dir, "workflow/TASKS.md")
  const res = run(dir, "claim", "1", "--as", "bob")
  assert.equal(res.code, 2, res.text)
  assert.match(res.text, /уже занята: «art»/)
  assert.equal(read(dir, "workflow/TASKS.md"), before)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).owner, "art")
})

test("claim --force: перехват чужого захвата", (t) => {
  const dir = fixture(t)
  run(dir, "claim", "1", "--as", "art")
  const res = run(dir, "claim", "1", "--as", "bob", "--force")
  assert.equal(res.code, 0, res.text)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).owner, "bob")
})

test("claim: просроченный захват в файле — перезапись без ошибок", (t) => {
  const dir = fixture(t)
  mkdirSync(path.join(dir, "workflow/claims"), { recursive: true })
  // Захват просрочен: файл существует, но задача считается свободной.
  write(
    dir,
    "workflow/claims/1.json",
    JSON.stringify({ task: 1, owner: "ghost", takenAt: "2026-11-16T10:00:00+03:00", expiresAt: "2026-11-16T11:00:00+03:00" }) + "\n",
  )
  const res = run(dir, "claim", "1", "--as", "art")
  assert.equal(res.code, 0, res.text)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).owner, "art")
  assert.equal(taskRow(dir, 1).statusWord, "В РАБОТЕ")
})

test("claim: активный чужой захват в файле — отказ, TASKS не переписан", (t) => {
  const dir = fixture(t)
  mkdirSync(path.join(dir, "workflow/claims"), { recursive: true })
  const future = new Date(Date.now() + P.CLAIM_TTL_MS).toISOString()
  write(
    dir,
    "workflow/claims/1.json",
    JSON.stringify({ task: 1, owner: "bob", takenAt: new Date().toISOString(), expiresAt: future }) + "\n",
  )
  const res = run(dir, "claim", "1", "--as", "art")
  assert.equal(res.code, 2, res.text)
  assert.match(res.text, /уже занята: «bob»/)
  assert.equal(taskRow(dir, 1).statusWord, "СВОБОДНА", "TASKS не должен врать про второго")
})

/* ------------------------------------------- конкурентность настоящими процессами */

test("claim: три процесса одновременно — задачу получает ровно один", async (t) => {
  const dir = fixture(t)
  const results = await Promise.all([0, 1, 2].map((i) => claimProcess(dir, 1, "bot" + i)))
  const winners = results.filter((r) => r.code === 0)
  assert.equal(
    winners.length,
    1,
    "победителей должно быть ровно 1:\n" + results.map((r) => `exit ${r.code}: ${r.text.trim().split("\n")[0]}`).join("\n"),
  )
  const other = results.filter((r) => r.code !== 0)
  for (const r of other) assert.match(r.text, /уже занята: «bot\d»/)
  const claim = JSON.parse(read(dir, "workflow/claims/1.json"))
  assert.match(claim.owner, /^bot\d$/, "владелец — один из участников")
  assert.equal(taskRow(dir, 1).statusWord, "В РАБОТЕ")
  assert.deepEqual(tmpLeft(dir), [], "временных файлов быть не должно")
  assert.equal(existsSync(lockDir(dir)), false, "блокировка должна сниматься")
})

test("claim: просроченный захват + три процесса — перехватывает ровно один", async (t) => {
  const dir = fixture(t)
  mkdirSync(path.join(dir, "workflow/claims"), { recursive: true })
  write(
    dir,
    "workflow/claims/1.json",
    JSON.stringify({ task: 1, owner: "ghost", takenAt: "2026-11-16T10:00:00+03:00", expiresAt: "2026-11-16T11:00:00+03:00" }) + "\n",
  )
  const results = await Promise.all([0, 1, 2].map((i) => claimProcess(dir, 1, "bot" + i)))
  assert.equal(
    results.filter((r) => r.code === 0).length,
    1,
    results.map((r) => `exit ${r.code}: ${r.text.trim().split("\n")[0]}`).join("\n"),
  )
  const claim = JSON.parse(read(dir, "workflow/claims/1.json"))
  assert.match(claim.owner, /^bot\d$/, "брошенный захват «ghost» не должен остаться")
  assert.equal(taskRow(dir, 1).statusWord, "В РАБОТЕ")
})

test("lock: брошенная блокировка от умершего процесса снимается по возрасту", async (t) => {
  const dir = fixture(t)
  mkdirSync(lockDir(dir), { recursive: true })
  const old = new Date(Date.now() - 60_000)
  utimesSync(lockDir(dir), old, old) // процесс оставил блокировку минуту назад и умер
  const res = await claimProcess(dir, 1, "art", { PROTOCOL_LOCK_WAIT_MS: "1000" })
  assert.equal(res.code, 0, res.text)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).owner, "art")
  assert.equal(existsSync(lockDir(dir)), false, "после команды блокировки быть не должно")
})

test("lock: живая блокировка — команда ждёт и честно сообщает, что не дождалась", async (t) => {
  const dir = fixture(t)
  mkdirSync(lockDir(dir), { recursive: true }) // кто-то сейчас работает
  const res = await claimProcess(dir, 1, "art", { PROTOCOL_LOCK_WAIT_MS: "100" })
  assert.equal(res.code, 1, res.text)
  assert.match(res.text, /не дождался блокировки/)
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false, "захват не должен появиться")
  assert.equal(existsSync(lockDir(dir)), true, "чужую блокировку снимать нельзя")
  assert.equal(taskRow(dir, 1).statusWord, "СВОБОДНА", "TASKS не должен меняться")
})

test("claim: готовую задачу взять нельзя", (t) => {
  const res = run(fixture(t), "claim", "2", "--as", "art")
  assert.equal(res.code, 1)
  assert.match(res.text, /уже закрыта/)
})

test("claim: несуществующая задача — понятная ошибка", (t) => {
  const res = run(fixture(t), "claim", "99", "--as", "art")
  assert.equal(res.code, 1)
  assert.match(res.text, /нет в workflow\/TASKS\.md/)
})

test("release: задача снова свободна, захват снят", (t) => {
  const dir = fixture(t)
  run(dir, "claim", "1", "--as", "art")
  const res = run(dir, "release", "1")
  assert.equal(res.code, 0, res.text)
  assert.equal(taskRow(dir, 1).statusWord, "СВОБОДНА")
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
})

/* ----------------------------------------------------------------- finish */

test("finish: ГОТОВА, захват снят, шаг плана done, next пересчитан", (t) => {
  const dir = fixture(t)
  run(dir, "claim", "1", "--as", "art")
  const res = run(dir, "finish", "1")
  assert.equal(res.code, 0, res.text)
  assert.equal(taskRow(dir, 1).statusWord, "ГОТОВА")
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
  const st = stateOf(dir)
  assert.equal(st.plans.demo.steps[0].status, "done")
  assert.equal(st.plans.demo.status, "closed")
  assert.equal(st.next.kind, "decision")
  assert.deepEqual(tmpLeft(dir), [])
})

test("finish: повторное закрытие — отказ", (t) => {
  const res = run(fixture(t), "finish", "2")
  assert.equal(res.code, 1)
  assert.match(res.text, /уже закрыта/)
})

test("finish: несуществующая задача — понятная ошибка", (t) => {
  const res = run(fixture(t), "finish", "99")
  assert.equal(res.code, 1)
  assert.match(res.text, /нет в workflow\/TASKS\.md/)
})

/* ------------------------------------------- аварийные сценарии (это и есть «доказательство») */

test("check ловит последствия сбоя посреди finish: задача закрыта, state не обновлён", (t) => {
  const dir = fixture(t)
  write(
    dir,
    "workflow/TASKS.md",
    read(dir, "workflow/TASKS.md").replace(
      "| 1 | Первая задача (демо) | СВОБОДНА | — | — |",
      "| 1 | Первая задача (демо) | ГОТОВА (16.11.2026: закрыто) | art | 16.11.2026 |",
    ),
  )
  const res = run(dir, "check")
  assert.equal(res.code, 1, res.text)
  assert.match(res.text, /next ссылается на уже закрытую задачу №1/)
  assert.match(res.text, /шаг A открыт, но задача №1 уже ГОТОВА/)
})

test("check ловит рассинхрон: шаг плана done, задача открыта", (t) => {
  const dir = fixture(t)
  const st = stateOf(dir)
  st.plans.demo.steps[0].status = "done"
  write(dir, "workflow/state.json", JSON.stringify(st, null, 2) + "\n")
  const res = run(dir, "check")
  assert.equal(res.code, 1, res.text)
  assert.match(res.text, /помечен done, но задача №1 — СВОБОДНА/)
})

test("check ловит отставание STATUS от журнала", (t) => {
  const dir = fixture(t)
  write(dir, "workflow/LOG.md", read(dir, "workflow/LOG.md").replace("[16.11.2026 12:00]", "[17.11.2026 12:00]"))
  const res = run(dir, "check")
  assert.equal(res.code, 1, res.text)
  assert.match(res.text, /STATUS\.md отстаёт от журнала/)
})

/* ------------------------------------------------------------------ prune */

test("prune --dry ничего не меняет, prune переносит в архив", (t) => {
  const dir = fixture(t)
  const before = read(dir, "workflow/TASKS.md")
  const dry = run(dir, "prune", "--dry", "--days", "0", "--keep", "0")
  assert.equal(dry.code, 0, dry.text)
  assert.equal(read(dir, "workflow/TASKS.md"), before)

  const res = run(dir, "prune", "--days", "0", "--keep", "0")
  assert.equal(res.code, 0, res.text)
  assert.equal(taskRow(dir, 2), undefined, "закрытая задача ушла из TASKS")
  assert.ok(taskRow(dir, 1), "открытая задача осталась")
  assert.match(read(dir, "workflow/TASKS-archive.md"), /Закрытая задача/)
  assert.deepEqual(tmpLeft(dir), [])
})

/* ---------------------------------------------------------------- context */

test("context --write: файл ≤ 4 КБ и без временных файлов", (t) => {
  const dir = fixture(t)
  const res = run(dir, "context", "--write")
  assert.equal(res.code, 0, res.text)
  const bytes = Buffer.byteLength(read(dir, "workflow/CONTEXT.md"), "utf8")
  assert.ok(bytes > 0 && bytes <= P.CONTEXT_LIMIT, "CONTEXT " + bytes + " байт")
  assert.deepEqual(tmpLeft(dir), [])
})

/* ============================================================ Stage 1: checkpoint */

const GIT = process.env.GIT_EXE || "git"
const GIT_OK = spawnSync(GIT, ["--version"], { encoding: "utf8" }).status === 0

function gitRun(dir, args) {
  const r = spawnSync(GIT, args, { cwd: dir, encoding: "utf8", windowsHide: true })
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr || r.stdout}`)
  return r.stdout
}

let GIT_TEMPLATE = null
function gitTemplate() {
  if (GIT_TEMPLATE) return GIT_TEMPLATE
  const dir = mkdtempSync(path.join(os.tmpdir(), "protocol-git-template-"))
  seedFixture(dir)
  mkdirSync(path.join(dir, "src"), { recursive: true })
  writeFileSync(path.join(dir, "README.md"), "init\n")
  gitRun(dir, ["init", "-q"])
  gitRun(dir, ["config", "user.email", "test@example.com"])
  gitRun(dir, ["config", "user.name", "Protocol Test"])
  gitRun(dir, ["add", "-A"])
  gitRun(dir, ["commit", "-qm", "init"])
  GIT_TEMPLATE = dir
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })
  return dir
}

/** Копия проекта + настоящий git-репозиторий (шаблон репозитория копируется целиком). */
function gitFixture(t) {
  if (!GIT_OK) {
    t.skip("git не найден: задайте GIT_EXE или добавьте git в PATH")
    return null
  }
  const template = gitTemplate()
  const dir = mkdtempSync(path.join(os.tmpdir(), "protocol-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync(template, dir, { recursive: true })
  return dir
}

const pointFiles = (dir, task) => {
  const d = path.join(dir, "workflow/checkpoints", String(task))
  return existsSync(d) ? readdirSync(d).filter((f) => P.CHECKPOINT_FILE_RE.test(f)) : []
}
const pointTmp = (dir, task) => {
  const d = path.join(dir, "workflow/checkpoints", String(task))
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".tmp")) : []
}
const readPoint = (dir, task) => JSON.parse(readFileSync(path.join(dir, "workflow/checkpoints", String(task), pointFiles(dir, task)[0]), "utf8"))

test("checkpoint: старый проект без каталога точек — список не падает", (t) => {
  const res = run(fixture(t), "checkpoint")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /нет/)
})

test("checkpoint: создаёт точку, схема валидна, Git-снимок без служебных файлов", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/app.js"), "const x = 1\n")
  const res = run(dir, "checkpoint", "1", "--next", "дописать app.js")
  assert.equal(res.code, 0, res.text)
  const files = pointFiles(dir, 1)
  assert.equal(files.length, 1)
  const cp = readPoint(dir, 1)
  const v = P.validateCheckpoint(cp, { task: 1 })
  assert.equal(v.ok, true, v.errors.join("; "))
  assert.equal(cp.next, "дописать app.js")
  assert.equal(cp.git.available, true)
  assert.ok(cp.git.files.some((f) => f.p === "src/app.js"))
  assert.ok(!cp.git.files.some((f) => P.isProtocolPath(f.p)))
  assert.deepEqual(pointTmp(dir, 1), [], "временных файлов быть не должно")
})

test("checkpoint: история append-only, старые точки не меняются; список показывает последнюю", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const a = run(dir, "checkpoint", "1", "--next", "шаг 1")
  assert.equal(a.code, 0, a.text)
  const first = pointFiles(dir, 1)[0]
  const before = readFileSync(path.join(dir, "workflow/checkpoints/1", first), "utf8")
  const b = run(dir, "checkpoint", "1", "--next", "шаг 2")
  assert.equal(b.code, 0, b.text)
  assert.equal(pointFiles(dir, 1).length, 2)
  assert.equal(readFileSync(path.join(dir, "workflow/checkpoints/1", first), "utf8"), before)
  const list = run(dir, "checkpoint")
  assert.equal(list.code, 0, list.text)
  assert.match(list.text, /№1/)
  assert.match(list.text, /шаг 2|in_progress/)
})

test("checkpoint: --next обязателен, final запрещён, --problem-task привязан к последней проблеме", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const noNext = run(dir, "checkpoint", "1")
  assert.equal(noNext.code, 1)
  assert.match(noNext.text, /--next обязателен/)
  const final = run(dir, "checkpoint", "1", "--next", "x", "--status", "final")
  assert.equal(final.code, 1)
  assert.match(final.text, /final ставит только finish/)
  const closed = run(dir, "checkpoint", "2", "--next", "x")
  assert.equal(closed.code, 1)
  assert.match(closed.text, /уже закрыта/)
  const ok = run(dir, "checkpoint", "1", "--next", "x", "--problem", "p1", "--problem", "p2", "--problem-task", "2")
  assert.equal(ok.code, 0, ok.text)
  const cp = readPoint(dir, 1)
  assert.deepEqual(cp.problems, [{ text: "p1", task: null }, { text: "p2", task: 2 }])
})

test("checkpoint: три процесса — три валидные точки, без .tmp и lock", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const results = await Promise.all([0, 1, 2].map((i) => runProcess(dir, ["checkpoint", "1", "--next", `шаг ${i}`])))
  for (const r of results) assert.equal(r.code, 0, r.text)
  assert.equal(pointFiles(dir, 1).length, 3)
  for (const f of pointFiles(dir, 1)) {
    const cp = JSON.parse(readFileSync(path.join(dir, "workflow/checkpoints/1", f), "utf8"))
    assert.equal(P.validateCheckpoint(cp, { task: 1 }).ok, true)
  }
  assert.deepEqual(pointTmp(dir, 1), [])
  assert.equal(existsSync(lockDir(dir)), false)
})

test("checkpoint: .tmp игнорируется и не считается точкой", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  mkdirSync(path.join(dir, "workflow/checkpoints/1"), { recursive: true })
  writeFileSync(path.join(dir, "workflow/checkpoints/1/.orphan.tmp"), "{}")
  const res = run(dir, "checkpoint", "1", "--next", "x")
  assert.equal(res.code, 0, res.text)
  assert.equal(pointFiles(dir, 1).length, 1)
  assert.ok(pointTmp(dir, 1).includes(".orphan.tmp"))
})

test("checkpoint: EEXIST подбирает новый id, существующий final не перезаписывается", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  mkdirSync(path.join(dir, "workflow/checkpoints/1"), { recursive: true })
  const fixed = "20260101T000000000-deadbeef"
  const old = path.join(dir, "workflow/checkpoints/1", fixed + ".json")
  writeFileSync(old, "OLD")
  const cp = { schema: 1, id: fixed, task: 1, next: "x", status: "in_progress" }
  const published = P.publishNew(dir, 1, cp, { now: new Date("2026-01-01T00:00:00"), randomSuffix: () => "cafebabe" })
  assert.notEqual(published.checkpoint.id, fixed)
  assert.equal(readFileSync(old, "utf8"), "OLD")
  assert.ok(existsSync(published.path))
})

test("diff: повторная правка уже грязного файла видна по h", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/app.js"), "one\n")
  gitRun(dir, ["add", "src/app.js"])
  gitRun(dir, ["commit", "-qm", "add app"])
  writeFileSync(path.join(dir, "src/app.js"), "two\n")
  assert.equal(run(dir, "checkpoint", "1", "--next", "x").code, 0)
  const cp = readPoint(dir, 1)
  writeFileSync(path.join(dir, "src/app.js"), "three\n")
  const diff = P.diffSnapshot(cp.git, P.collectSnapshot(dir))
  assert.ok(diff.changed.includes("src/app.js"), JSON.stringify(diff))
})

test("diff: staged-only виден по i, untracked/delete различаются", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/app.js"), "one\n")
  gitRun(dir, ["add", "src/app.js"])
  gitRun(dir, ["commit", "-qm", "add app"])
  writeFileSync(path.join(dir, "src/app.js"), "two\n")
  assert.equal(run(dir, "checkpoint", "1", "--next", "x").code, 0)
  const cp = readPoint(dir, 1)
  gitRun(dir, ["add", "src/app.js"])
  writeFileSync(path.join(dir, "src/untracked file.txt"), "u\n")
  const diff = P.diffSnapshot(cp.git, P.collectSnapshot(dir))
  assert.ok(diff.stagedChanged.includes("src/app.js"), JSON.stringify(diff))
  assert.ok(diff.added.includes("src/untracked file.txt"), JSON.stringify(diff))
})

test("snapshot: h=null + approx для большого файла; изменение при тех же z/m — unknown", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const bigPath = path.join(dir, "src/big.bin")
  const size = P.CHECKPOINT_LIMITS.maxFileBytes + 1
  const fixed = new Date(Math.floor(Date.now() / 1000) * 1000)
  writeFileSync(bigPath, Buffer.alloc(size, 1))
  utimesSync(bigPath, fixed, fixed)
  assert.equal(run(dir, "checkpoint", "1", "--next", "x").code, 0)
  const cp = readPoint(dir, 1)
  const big = cp.git.files.find((f) => f.p === "src/big.bin")
  assert.equal(big.h, null)
  assert.equal(big.approx, P.CHECKPOINT_APPROX)
  writeFileSync(bigPath, Buffer.alloc(size, 2))
  utimesSync(bigPath, fixed, fixed)
  const diff = P.diffSnapshot(cp.git, P.collectSnapshot(dir))
  assert.ok(diff.unknown.includes("src/big.bin"), JSON.stringify(diff))
  assert.ok(!diff.changed.includes("src/big.bin"))
})

test("snapshot: без Git available=false; fallback-пути хешируются", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const p = path.join(dir, "src/no-git.txt")
  writeFileSync(p, "x\n")
  const prev = process.env.GIT_EXE
  process.env.GIT_EXE = "__definitely_missing_git__"
  try {
    const snap = P.collectSnapshot(dir, ["src/no-git.txt"])
    assert.equal(snap.available, false)
    assert.equal(snap.files[0].p, "src/no-git.txt")
    assert.equal(snap.files[0].h.length, 16)
  } finally {
    if (prev === undefined) delete process.env.GIT_EXE
    else process.env.GIT_EXE = prev
  }
})

test("snapshot: секреты не читаются, h=redacted + approx", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const secret = "SECRET_TOKEN=super-secret-value\n"
  writeFileSync(path.join(dir, ".env"), secret)
  gitRun(dir, ["add", ".env"])
  gitRun(dir, ["commit", "-qm", "secret"])
  writeFileSync(path.join(dir, ".env"), secret + "MORE=1\n")
  const res = run(dir, "checkpoint", "1", "--next", "x")
  assert.equal(res.code, 0, res.text)
  assert.doesNotMatch(res.text, /super-secret-value/)
  const raw = readFileSync(path.join(dir, "workflow/checkpoints/1", pointFiles(dir, 1)[0]), "utf8")
  assert.doesNotMatch(raw, /super-secret-value/)
  const cp = JSON.parse(raw)
  const f = cp.git.files.find((x) => x.p === ".env")
  assert.equal(f.h, "redacted")
  assert.equal(f.approx, P.CHECKPOINT_APPROX)
})

test("publishNew: ENOSYS fail-closed без opt-in", (t) => {
  const dir = fixture(t)
  const cp = { schema: 1, id: "20260101T000000000-aaaaaaaa", task: 1, next: "x", status: "in_progress" }
  const enosys = () => {
    const e = new Error("no hardlink")
    e.code = "ENOSYS"
    throw e
  }
  assert.throws(() => P.publishNew(dir, 1, cp, { linkSync: enosys }), /CHECKPOINT_FS_NO_HARDLINK/)
  assert.equal(pointFiles(dir, 1).length, 0)
  assert.deepEqual(pointTmp(dir, 1), [])
})

test("publishNew: ENOSYS + opt-in создаёт final с предупреждением unsafe", (t) => {
  const dir = fixture(t)
  const cp = { schema: 1, id: "20260101T000000000-bbbbbbbb", task: 1, next: "x", status: "in_progress" }
  const enosys = () => {
    const e = new Error("no hardlink")
    e.code = "ENOSYS"
    throw e
  }
  const published = P.publishNew(dir, 1, cp, { linkSync: enosys, allowUnsafe: true })
  assert.equal(published.unsafe, true)
  assert.ok(existsSync(published.path))
  assert.equal(JSON.parse(readFileSync(published.path, "utf8")).id, published.checkpoint.id)
})

test("publishNew: существующий final не перезаписывается и при opt-in", (t) => {
  const dir = fixture(t)
  mkdirSync(path.join(dir, "workflow/checkpoints/1"), { recursive: true })
  const fixed = "20260101T000000000-cccccccc"
  const old = path.join(dir, "workflow/checkpoints/1", fixed + ".json")
  writeFileSync(old, "OLD")
  const cp = { schema: 1, id: fixed, task: 1, next: "x", status: "in_progress" }
  const enosys = () => {
    const e = new Error("no hardlink")
    e.code = "ENOSYS"
    throw e
  }
  const published = P.publishNew(dir, 1, cp, { linkSync: enosys, allowUnsafe: true, randomSuffix: () => "dddddddd" })
  assert.notEqual(published.checkpoint.id, fixed)
  assert.equal(readFileSync(old, "utf8"), "OLD")
})

test("publishNew: временная EPERM не уходит в unsafe fallback", (t) => {
  const dir = fixture(t)
  const cp = { schema: 1, id: "20260101T000000000-eeeeeeee", task: 1, next: "x", status: "in_progress" }
  let calls = 0
  const eperm = () => {
    calls++
    const e = new Error("busy")
    e.code = "EPERM"
    throw e
  }
  assert.throws(() => P.publishNew(dir, 1, cp, { linkSync: eperm, allowUnsafe: true }), /после 3 попыток/)
  assert.equal(calls, 3)
  assert.equal(pointFiles(dir, 1).length, 0)
})

test("parseGitStatus/parseLsFiles: NUL, пробелы, табы, переводы строк, R/C/D/MM, кириллица", () => {
  const status = Buffer.from(
    " M a b.txt\0?? a\tb\0R  new\nname\0old\nname\0D  del\0MM both\0?? кириллица.txt\0",
    "utf8",
  )
  const rows = P.parseGitStatus(status)
  assert.deepEqual(rows.map((r) => r.p), ["a b.txt", "a\tb", "new\nname", "del", "both", "кириллица.txt"])
  assert.equal(rows[2].o, "old\nname")
  const ls = P.parseLsFiles(Buffer.from("100644 abcdef 0\ta b\tc\0", "utf8"))
  assert.equal(ls.get("a b\tc"), "abcdef")
})

test("checkpoint: фактический git mv даёт p=новый, o=старый", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const old = "src/старое имя.txt"
  const neu = "src/новое имя.txt"
  writeFileSync(path.join(dir, old), "x\n")
  gitRun(dir, ["add", old])
  gitRun(dir, ["commit", "-qm", "old name"])
  gitRun(dir, ["mv", old, neu])
  const snap = P.collectSnapshot(dir)
  const row = snap.files.find((f) => f.p === neu)
  assert.ok(row, JSON.stringify(snap.files))
  assert.equal(row.o, old)
})

test("checkpoint: путь с пробелом и кириллицей сохраняется без trim", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const p = "src/файл с пробелом.txt"
  writeFileSync(path.join(dir, p), "x\n")
  gitRun(dir, ["add", p])
  assert.equal(run(dir, "checkpoint", "1", "--next", "x").code, 0)
  const cp = readPoint(dir, 1)
  const row = cp.git.files.find((f) => f.p === p)
  assert.ok(row, JSON.stringify(cp.git.files))
  assert.equal(row.i.length, 16, "i должен быть из git ls-files для пути с пробелом")
})

/* ============================================================ Stage 2: recovery */

const recoveryNames = (dir) => {
  const d = path.join(dir, "workflow/recovery")
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".json")) : []
}
const recoveryFile = (dir, n) => JSON.parse(read(dir, `workflow/recovery/${n}.json`))
const protocolState = (dir) => [read(dir, "workflow/TASKS.md"), read(dir, "workflow/state.json"), read(dir, "workflow/LOG.md")]
const pointId = (dir, n) => readPoint(dir, n).id

function cancelReady(dir) {
  writeFileSync(path.join(dir, "src/app.js"), "one\n")
  gitRun(dir, ["add", "src/app.js"])
  gitRun(dir, ["commit", "-qm", "app"])
  const cp = run(dir, "checkpoint", "1", "--next", "шаг")
  assert.equal(cp.code, 0, cp.text)
}

test("recover --details: обычная задача без точки — состояние none, только чтение", (t) => {
  const dir = fixture(t)
  const before = protocolState(dir)
  const res = run(dir, "recover", "1", "--details")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /Состояние: none/)
  assert.match(res.text, /Контрольной точки нет/)
  assert.deepEqual(protocolState(dir), before)
  assert.deepEqual(recoveryNames(dir), [])
})

test("recover --details: только сохранённый checked, Git-дрейф и LOG; без записи и тестов", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const cp = run(dir, "checkpoint", "1", "--next", "дописать", "--checked", "node --test: 44/44", "--done", "часть", "--problem", "проблема")
  assert.equal(cp.code, 0, cp.text)
  writeFileSync(path.join(dir, "src/app.js"), "x\n")
  const before = protocolState(dir)
  const res = run(dir, "recover", "1", "--details")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /Состояние: needs_decision/)
  assert.match(res.text, /node --test: 44\/44/, "показываем сохранённый checked")
  assert.match(res.text, /- done: часть/)
  assert.match(res.text, /- проблема: проблема/)
  assert.match(res.text, /GIT-ДРЕЙФ/)
  assert.match(res.text, /src\/app\.js/)
  assert.match(res.text, /ПОСЛЕДНЯЯ ЗАПИСЬ LOG/)
  assert.doesNotMatch(res.text, /Запускаю тесты|node --test$/, "тесты не запускаются и их логи не читаются")
  assert.deepEqual(protocolState(dir), before)
  assert.deepEqual(recoveryNames(dir), [])
})

test("recover --details: битая точка — fail-closed, работа заблокирована", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  mkdirSync(path.join(dir, "workflow/checkpoints/1"), { recursive: true })
  write(dir, "workflow/checkpoints/1/20260101T000000000-deadbeef.json", "{")
  const details = run(dir, "recover", "1", "--details")
  assert.equal(details.code, 0, details.text)
  assert.match(details.text, /Битых контрольных точек: 1/)
  assert.match(details.text, /Состояние: needs_decision/)
  const claim = run(dir, "claim", "1", "--as", "art")
  assert.equal(claim.code, 2, claim.text)
})

test("open/next/context: ТРЕБУЕТСЯ РЕШЕНИЕ и никаких авто-действий", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const before = protocolState(dir)
  const open = run(dir, "open")
  assert.match(open.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/)
  assert.match(open.text, /recover 1 --details/)
  const next = run(dir, "next")
  assert.match(next.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/)
  assert.doesNotMatch(next.text, /СЛЕДУЮЩИЙ ШАГ/)
  const ctx = run(dir, "context")
  assert.match(ctx.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/)
  assert.deepEqual(protocolState(dir), before)
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
  assert.deepEqual(recoveryNames(dir), [])
})

test("точка без решения: claim и finish отклонены, TASKS не тронут", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const before = protocolState(dir)
  const claim = run(dir, "claim", "1", "--as", "art")
  assert.equal(claim.code, 2, claim.text)
  assert.match(claim.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/)
  const finish = run(dir, "finish", "1")
  assert.equal(finish.code, 2, finish.text)
  assert.deepEqual(protocolState(dir), before)
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
})

test("continue: consumed + claim в одной команде; повтор отклонён, active на диске нет", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const id = pointId(dir, 1)
  const res = run(dir, "recover", "1", "--continue", "--as", "art")
  assert.equal(res.code, 0, res.text)
  const rec = recoveryFile(dir, 1)
  assert.equal(rec.schema, 1)
  assert.equal(rec.action, "continue")
  assert.equal(rec.status, "consumed", "активного разрешения на диске быть не должно")
  assert.equal(rec.checkpointId, id)
  assert.equal(rec.decidedAt.length > 0, true)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).owner, "art")
  assert.equal(taskRow(dir, 1).statusWord, "В РАБОТЕ")
  const again = run(dir, "recover", "1", "--continue")
  assert.equal(again.code, 2, again.text)
  assert.equal(recoveryFile(dir, 1).status, "consumed")
})

test("continue сохраняется после новых checkpoint: полный цикл до finish", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "до прерывания").code, 0)
  assert.equal(run(dir, "recover", "1", "--continue", "--as", "art").code, 0)
  assert.equal(run(dir, "recover", "1", "--details").code, 0)
  assert.equal(run(dir, "checkpoint", "1", "--next", "после прерывания").code, 0)
  assert.equal(run(dir, "checkpoint", "1", "--next", "ещё одна точка").code, 0)
  const state = P.recoveryState(dir, 1)
  assert.equal(state, "claimed_working", "checkpoint не отзывает разрешение")
  const finish = await runProcess(dir, ["finish", "1"])
  assert.equal(finish.code, 0, finish.text)
  assert.equal(taskRow(dir, 1).statusWord, "ГОТОВА")
  assert.equal(recoveryFile(dir, 1).status, "applied")
})

test("истёкший claim TTL 3 ч не блокирует новое разрешение", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  assert.equal(run(dir, "recover", "1", "--continue", "--as", "art").code, 0)
  const past = new Date(Date.now() - P.CLAIM_TTL_MS - 60_000).toISOString()
  write(dir, "workflow/claims/1.json", JSON.stringify({ task: 1, owner: "art", takenAt: past, expiresAt: past }) + "\n")
  const finish = run(dir, "finish", "1")
  assert.equal(finish.code, 2, finish.text, "истёкший claim не является основанием для finish")
  const again = run(dir, "recover", "1", "--continue", "--as", "bob")
  assert.equal(again.code, 0, again.text)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).owner, "bob")
})

test("leave: постоянное решение, TASKS/state/checkpoint не меняются, работа заблокирована", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const point = readFileSync(path.join(dir, "workflow/checkpoints/1", pointFiles(dir, 1)[0]), "utf8")
  const before = protocolState(dir)
  const res = run(dir, "recover", "1", "--leave")
  assert.equal(res.code, 0, res.text)
  const rec = recoveryFile(dir, 1)
  assert.equal(rec.action, "leave")
  assert.equal(rec.status, "active")
  assert.deepEqual(protocolState(dir), before)
  assert.equal(readFileSync(path.join(dir, "workflow/checkpoints/1", pointFiles(dir, 1)[0]), "utf8"), point)
  const claim = await runProcess(dir, ["claim", "1", "--as", "bob"])
  assert.equal(claim.code, 2, claim.text)
  assert.match(claim.text, /отложена/)
  const finish = await runProcess(dir, ["finish", "1"])
  assert.equal(finish.code, 2, finish.text)
  const open = run(dir, "open")
  assert.match(open.text, /ОТЛОЖЕНА/)
  const cont = run(dir, "recover", "1", "--continue", "--as", "art")
  assert.equal(cont.code, 0, cont.text, "явное continue снимает leave")
  assert.equal(recoveryFile(dir, 1).action, "continue")
})

test("повреждённое решение recovery — fail-closed и видно в check", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  mkdirSync(path.join(dir, "workflow/recovery"), { recursive: true })
  write(dir, "workflow/recovery/1.json", "{")
  const claim = run(dir, "claim", "1", "--as", "art")
  assert.equal(claim.code, 2, claim.text)
  const details = run(dir, "recover", "1", "--details")
  assert.match(details.text, /решение повреждено/)
  const check = run(dir, "check")
  assert.equal(check.code, 1, check.text)
  assert.match(check.text, /повреждённых 1/)
})

test("cancel: план read-only, --apply восстанавливает только tracked", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  cancelReady(dir)
  writeFileSync(path.join(dir, "src/app.js"), "two\n")
  const before = protocolState(dir)
  const plan = run(dir, "recover", "1", "--cancel")
  assert.equal(plan.code, 0, plan.text)
  assert.match(plan.text, /SAFE/)
  assert.match(plan.text, /src\/app\.js/)
  assert.equal(read(dir, "src/app.js"), "two\n", "план ничего не меняет")
  const applied = run(dir, "recover", "1", "--cancel", "--apply")
  assert.equal(applied.code, 0, applied.text)
  assert.equal(read(dir, "src/app.js").replace(/\r\n/g, "\n"), "one\n")
  assert.deepEqual(protocolState(dir), before)
  assert.equal(recoveryFile(dir, 1).action, "cancel")
  assert.equal(recoveryFile(dir, 1).status, "applied")
})

test("cancel: HEAD изменился — refused, ноль изменений", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  cancelReady(dir)
  writeFileSync(path.join(dir, "src/app.js"), "two\n")
  gitRun(dir, ["add", "src/app.js"])
  gitRun(dir, ["commit", "-qm", "other"])
  const before = protocolState(dir)
  const res = run(dir, "recover", "1", "--cancel", "--apply")
  assert.equal(res.code, 3, res.text)
  assert.match(res.text, /HEAD или ветка изменились/)
  assert.equal(read(dir, "src/app.js"), "two\n")
  assert.deepEqual(protocolState(dir), before)
  assert.deepEqual(recoveryNames(dir), [])
})

test("cancel: staged affected — refused", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  cancelReady(dir)
  writeFileSync(path.join(dir, "src/app.js"), "two\n")
  gitRun(dir, ["add", "src/app.js"])
  const res = run(dir, "recover", "1", "--cancel", "--apply")
  assert.equal(res.code, 3, res.text)
  assert.match(res.text, /staged в checkpoint/)
  assert.equal(read(dir, "src/app.js"), "two\n")
})

test("cancel: untracked требует точный путь, glob и частичное подтверждение — refused", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  cancelReady(dir)
  writeFileSync(path.join(dir, "src/a.txt"), "a\n")
  writeFileSync(path.join(dir, "src/b.txt"), "b\n")
  const plan = run(dir, "recover", "1", "--cancel")
  assert.equal(plan.code, 0, plan.text)
  assert.match(plan.text, /--confirm-untracked "src\/a\.txt"/)
  assert.match(plan.text, /--confirm-untracked "src\/b\.txt"/)
  const none = run(dir, "recover", "1", "--cancel", "--apply")
  assert.equal(none.code, 3, none.text)
  const partial = run(dir, "recover", "1", "--cancel", "--apply", "--confirm-untracked", "src/a.txt")
  assert.equal(partial.code, 3, partial.text)
  const glob = run(dir, "recover", "1", "--cancel", "--apply", "--confirm-untracked", "src/*")
  assert.equal(glob.code, 3, glob.text)
  assert.equal(existsSync(path.join(dir, "src/a.txt")), true)
  assert.equal(existsSync(path.join(dir, "src/b.txt")), true)
  const both = run(
    dir,
    "recover", "1", "--cancel", "--apply",
    "--confirm-untracked", "src/a.txt",
    "--confirm-untracked", "src/b.txt",
  )
  assert.equal(both.code, 0, both.text)
  assert.equal(existsSync(path.join(dir, "src/a.txt")), false)
  assert.equal(existsSync(path.join(dir, "src/b.txt")), false)
})

test("cancel: файл изменился после плана — refused, recheck перед удалением", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  cancelReady(dir)
  writeFileSync(path.join(dir, "src/new.txt"), "u1\n")
  const plan = P.cancelPlan(dir, 1, ["src/new.txt"])
  assert.equal(plan.ok, true, plan.reasons.join("; "))
  writeFileSync(path.join(dir, "src/new.txt"), "u2\n")
  const res = P.applyCancel(dir, 1, plan, { confirm: ["src/new.txt"] })
  assert.equal(res.code, 3, res.text)
  assert.match(res.text, /изменились после плана/)
  assert.equal(read(dir, "src/new.txt"), "u2\n")
  assert.deepEqual(recoveryNames(dir), [])
})

/* ============================================================ Stage 3: plugin */

const PLUGIN = path.resolve(path.dirname(ENGINE), "..", "..", ".opencode", "plugins", "protocol", "index.js")
const pluginModule = () => import(pathToFileURL(PLUGIN).href)

function addTask(dir, n, title) {
  write(dir, "workflow/TASKS.md", read(dir, "workflow/TASKS.md").trimEnd() + `\n| ${n} | ${title} | СВОБОДНА | — | — |\n`)
}

function pluginFixture(t, { enabled = true } = {}) {
  const dir = gitFixture(t)
  if (!dir) return null
  mkdirSync(path.join(dir, "workflow/tools"), { recursive: true })
  cpSync(ENGINE, path.join(dir, "workflow/tools/protocol.mjs"))
  if (enabled) writeFileSync(path.join(dir, "workflow/PROTOCOL-ON"), "on\n")
  return dir
}

/** Минимальная имитация OpenCode: только реально используемые плагином хуки. */
async function pluginSetup(dir, { noContext = false, messages = [] } = {}) {
  const mod = await import(pathToFileURL(PLUGIN).href)
  const hooks = { context: [], prompt: [], "execute.before": [], evaluate: [] }
  const make = () => (name, fn) => {
    hooks[name].push(fn)
    return { dispose: async () => {} }
  }
  const ctx = {
    location: { directory: dir },
    session: {
      hook: (name, fn) => {
        if (noContext && name === "context") throw new Error("хук context недоступен")
        return make()(name, fn)
      },
      context: async () => messages,
    },
    tool: { hook: make() },
    permission: { hook: make() },
  }
  const dispose = await mod.default.setup(ctx)
  return { hooks, dispose }
}

const hasBanner = (text) => /ТРЕБУЕТСЯ РЕШЕНИЕ|ЗАДАЧА ОТЛОЖЕНА/.test(String(text || ""))

test("plugin: новый чат видит banner; агент не продолжает задачу без решения", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const before = protocolState(dir)

  const first = await pluginSetup(dir)
  const system = []
  assert.equal(first.hooks.context.length, 1, "session.context должен быть зарегистрирован")
  first.hooks.context[0]({ sessionID: "s1", system })
  assert.ok(
    system.some((s) => hasBanner(s.text) && /recover 1 --details/.test(s.text)),
    JSON.stringify(system),
  )
  const prompt = { sessionID: "s1", prompt: { text: "привет" } }
  first.hooks.prompt[0](prompt)
  assert.match(prompt.prompt.text, /НЕ начинай без явного решения/)
  assert.match(prompt.prompt.text, /recover N --details/)
  assert.doesNotMatch(prompt.prompt.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/, "banner из context не дублируется")
  await first.dispose()

  assert.deepEqual(protocolState(dir), before)
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
  assert.deepEqual(recoveryNames(dir), [])

  // Новый запуск OpenCode: banner снова виден, решение по-прежнему не принято.
  const second = await pluginSetup(dir)
  const system2 = []
  second.hooks.context[0]({ sessionID: "s2", system: system2 })
  assert.ok(system2.some((s) => hasBanner(s.text)), JSON.stringify(system2))
  await second.dispose()
})

test("plugin: без хука context banner приходит в prompt (degrade to CLI-only)", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const { hooks, dispose } = await pluginSetup(dir, { noContext: true })
  assert.equal(hooks.context.length, 0)
  assert.equal(hooks.prompt.length, 1)
  const prompt = { sessionID: "s1", prompt: { text: "привет" } }
  hooks.prompt[0](prompt)
  assert.match(prompt.prompt.text, /ТРЕБУЕТСЯ РЕШЕНИЕ: задача №1 — recover 1 --details/)
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
  await dispose()
})

test("plugin: нет незавершённой задачи — banner отсутствует", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  const { hooks, dispose } = await pluginSetup(dir)
  const system = []
  hooks.context[0]({ sessionID: "s1", system })
  assert.equal(system.some((s) => hasBanner(s.text)), false, JSON.stringify(system))
  const prompt = { sessionID: "s1", prompt: { text: "привет" } }
  hooks.prompt[0](prompt)
  assert.equal(hasBanner(prompt.prompt.text), false)
  await dispose()
})

test("plugin: leave — banner «ЗАДАЧА ОТЛОЖЕНА» без продолжения", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  assert.equal(run(dir, "recover", "1", "--leave").code, 0)
  const { hooks, dispose } = await pluginSetup(dir)
  const system = []
  hooks.context[0]({ sessionID: "s1", system })
  assert.ok(system.some((s) => /ЗАДАЧА ОТЛОЖЕНА: №1 — recover 1 --details/.test(s.text)), JSON.stringify(system))
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)
  await dispose()
})

test("plugin: kill-switch выключен — banner и напоминания не вливаются", async (t) => {
  const dir = pluginFixture(t, { enabled: false })
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  const { hooks, dispose } = await pluginSetup(dir)
  const system = []
  hooks.context[0]({ sessionID: "s1", system })
  assert.deepEqual(system, [])
  const prompt = { sessionID: "s1", prompt: { text: "привет" } }
  hooks.prompt[0](prompt)
  assert.equal(prompt.prompt.text, "привет")
  await dispose()
})

test("plugin: не запускает shell/процессы и не использует shell.env", () => {
  const src = readFileSync(PLUGIN, "utf8")
  // Плагин печатает готовую команду в prompt, но не запускает процессы сам.
  assert.doesNotMatch(src, /child_process|execFileSync|\bspawn\s*\(|shell\.env/)
})

/* ================================================ completed_early (решение 5) */

test("complete-early: отдельный статус, сохранение done/left, LOG, исключение из незавершённых", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/app.js"), "грязные изменения сохраняем\n")
  const cp = run(dir, "checkpoint", "1", "--next", "доделать тесты", "--done", "часть A", "--left", "часть B", "--problem", "блокер")
  assert.equal(cp.code, 0, cp.text)
  const cpId = pointId(dir, 1)

  const res = run(dir, "recover", "1", "--complete-early")
  assert.equal(res.code, 0, res.text)
  assert.match(res.text, /completed_early/)

  const row = taskRow(dir, 1)
  assert.equal(row.statusWord, P.TASK_STATUS_EARLY)
  assert.match(row.statusText, /completed_early/)
  assert.doesNotMatch(row.statusText, /ГОТОВА/, "не фиктивное выполнение")

  const st = stateOf(dir)
  assert.equal(st.plans.demo.steps[0].status, "completed_early")
  assert.notEqual(st.plans.demo.steps[0].status, "done")
  assert.equal(st.next.kind, "decision")
  assert.equal(st.next.task, null)

  const rec = recoveryFile(dir, 1)
  assert.equal(rec.action, "completed_early")
  assert.equal(rec.status, "applied")
  assert.equal(rec.checkpointId, cpId)
  assert.equal(rec.completedEarly.done, "часть A")
  assert.equal(rec.completedEarly.left, "часть B")
  assert.equal(rec.completedEarly.next, "доделать тесты")

  const top = P.parseLog(read(dir, "workflow/LOG.md"))[0]
  assert.match(top.title, /завершена досрочно \(completed_early\)/)
  assert.match(top.body, /Решение пользователя/)
  assert.match(top.body, /часть A/)
  assert.match(top.body, /часть B/)
  assert.match(top.body, /не ГОТОВА/, "в LOG прямо указано: не отметка о выполнении")
  assert.doesNotMatch(top.body, /Статус: ГОТОВА/, "в LOG нет фиктивной отметки о выполнении")

  assert.equal(read(dir, "src/app.js"), "грязные изменения сохраняем\n", "изменения не откачены")
  assert.equal(pointFiles(dir, 1).length, 1, "checkpoint остался")
  assert.equal(existsSync(path.join(dir, "workflow/claims/1.json")), false)

  const open = run(dir, "open")
  assert.doesNotMatch(open.text, /№1 · Первая задача/)
  const next = run(dir, "next")
  assert.doesNotMatch(next.text, /№1 · Первая задача/)
  const ctx = run(dir, "context")
  assert.doesNotMatch(ctx.text, /№1 · Первая задача/)
  const cps = run(dir, "checkpoint")
  assert.match(cps.text, /нет/, "задача не в списке точек открытых задач")

  assert.equal(run(dir, "claim", "1", "--as", "art").code, 1)
  assert.equal(run(dir, "finish", "1").code, 1)
  assert.equal(run(dir, "checkpoint", "1", "--next", "x").code, 1)
  assert.equal(run(dir, "recover", "1", "--continue").code, 1)
  const details = run(dir, "recover", "1", "--details")
  assert.equal(details.code, 0, details.text)
  assert.match(details.text, /completed_early \/ applied/)

  // STATUS обновлён до сегодняшней даты: проверяем только структурные расхождения.
  write(dir, "workflow/STATUS.md", read(dir, "workflow/STATUS.md").replace("16.11.2026", P.fmtDay(new Date())))
  const check = run(dir, "check")
  assert.equal(check.code, 0, check.text)
  assert.doesNotMatch(check.text, /шаг A открыт|next ссылается/)
})

test("complete-early: повтор не портит TASKS/LOG/state/recovery", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг", "--left", "осталось").code, 0)
  assert.equal(run(dir, "recover", "1", "--complete-early").code, 0)
  const before = [
    read(dir, "workflow/TASKS.md"),
    read(dir, "workflow/LOG.md"),
    read(dir, "workflow/state.json"),
    read(dir, "workflow/recovery/1.json"),
  ]
  const again = run(dir, "recover", "1", "--complete-early")
  assert.equal(again.code, 0, again.text)
  assert.match(again.text, /уже завершена досрочно/)
  const fresh = await runProcess(dir, ["recover", "1", "--complete-early"])
  assert.equal(fresh.code, 0, fresh.text)
  assert.deepEqual(
    [
      read(dir, "workflow/TASKS.md"),
      read(dir, "workflow/LOG.md"),
      read(dir, "workflow/state.json"),
      read(dir, "workflow/recovery/1.json"),
    ],
    before,
  )
})

test("complete-early: без контрольной точки работает и не выдумывает done/left", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  const res = run(dir, "recover", "1", "--complete-early")
  assert.equal(res.code, 0, res.text)
  const rec = recoveryFile(dir, 1)
  assert.equal(rec.action, "completed_early")
  assert.equal(rec.completedEarly.done, "")
  assert.equal(rec.completedEarly.left, "")
  assert.equal(rec.completedEarly.point, null)
  assert.equal(taskRow(dir, 1).statusWord, P.TASK_STATUS_EARLY)
})

test("complete-early: снимает leave по новому явному решению", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг", "--left", "осталось").code, 0)
  assert.equal(run(dir, "recover", "1", "--leave").code, 0)
  assert.equal(recoveryFile(dir, 1).action, "leave")
  const res = run(dir, "recover", "1", "--complete-early")
  assert.equal(res.code, 0, res.text)
  assert.equal(recoveryFile(dir, 1).action, "completed_early")
  assert.equal(taskRow(dir, 1).statusWord, P.TASK_STATUS_EARLY)
})

test("plugin: для completed_early banner не показывается", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  assert.equal(run(dir, "recover", "1", "--complete-early").code, 0)
  const { hooks, dispose } = await pluginSetup(dir)
  const system = []
  hooks.context[0]({ sessionID: "s1", system })
  assert.equal(system.some((s) => hasBanner(s.text)), false, JSON.stringify(system))
  const prompt = { sessionID: "s1", prompt: { text: "привет" } }
  hooks.prompt[0](prompt)
  assert.equal(hasBanner(prompt.prompt.text), false)
  await dispose()
})

/* ================================================== корректирующий аудит */

test("lock: просроченная блокировка с чужим владельцем забирается без остатка", (t) => {
  const dir = fixture(t)
  mkdirSync(lockDir(dir), { recursive: true })
  write(dir, `workflow/.protocol.lock/${P.LOCK_OWNER_FILE}`, JSON.stringify({ token: "other.pid", pid: 999999 }) + "\n")
  const old = new Date(Date.now() - 60_000)
  utimesSync(lockDir(dir), old, old)
  const res = run(dir, "claim", "1", "--as", "art")
  assert.equal(res.code, 0, res.text)
  assert.equal(existsSync(lockDir(dir)), false, "своя блокировка снята")
  const stale = readdirSync(path.join(dir, "workflow")).filter((f) => f.startsWith(".protocol.lock.stale"))
  assert.deepEqual(stale, [], "карантин просроченной блокировки убран")
})

test("claim --force: новый владелец не наследует sessionID прежнего", (t) => {
  const dir = fixture(t)
  assert.equal(run(dir, "claim", "1", "--as", "art", "--session", "old-session").code, 0)
  const forced = run(dir, "claim", "1", "--as", "bob", "--force")
  assert.equal(forced.code, 0, forced.text)
  const claim = JSON.parse(read(dir, "workflow/claims/1.json"))
  assert.equal(claim.owner, "bob")
  assert.equal(claim.session, undefined, "старый sessionID не перенесён")
})

test("claim: продление своим владельцем сохраняет sessionID", (t) => {
  const dir = fixture(t)
  assert.equal(run(dir, "claim", "1", "--as", "art", "--session", "s1").code, 0)
  assert.equal(run(dir, "claim", "1", "--as", "art").code, 0)
  assert.equal(JSON.parse(read(dir, "workflow/claims/1.json")).session, "s1")
})

test("Recovery: активный захват без точки и решения не требует решения", (t) => {
  const dir = fixture(t)
  assert.equal(run(dir, "claim", "1", "--as", "art").code, 0)
  assert.equal(P.recoveryState(dir, 1), "none")
  const open = run(dir, "open")
  assert.doesNotMatch(open.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/)
  const details = run(dir, "recover", "1", "--details")
  assert.match(details.text, /Состояние: none/)
  const finish = run(dir, "finish", "1")
  assert.equal(finish.code, 0, finish.text)
})

test("Continue: смена владельца и потеря захвата требуют нового решения", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  assert.equal(run(dir, "recover", "1", "--continue", "--as", "art").code, 0)
  assert.equal(run(dir, "claim", "1", "--as", "bob", "--force").code, 0)
  assert.equal(P.recoveryState(dir, 1), "needs_decision", "смена владельца отзывается разрешение")
  assert.equal(run(dir, "finish", "1").code, 2)
  assert.equal(run(dir, "release", "1").code, 0)
  assert.equal(P.recoveryState(dir, 1), "needs_decision", "потеря захвата требует решения")
  assert.equal(run(dir, "recover", "1", "--continue", "--as", "bob").code, 0)
  assert.equal(P.recoveryState(dir, 1), "claimed_working")
  assert.equal(run(dir, "finish", "1").code, 0)
})

test("cancel: текущая сессия не блокирует отмену, несколько сессий — отказ", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  cancelReady(dir)
  writeFileSync(path.join(dir, "src/app.js"), "two\n")
  mkdirSync(path.join(dir, "workflow/sessions"), { recursive: true })
  const session = { sessionID: "current", heartbeatAt: new Date().toISOString(), startedAt: new Date().toISOString() }
  write(dir, "workflow/sessions/current.json", JSON.stringify(session) + "\n")
  const ok = run(dir, "recover", "1", "--cancel", "--apply")
  assert.equal(ok.code, 0, ok.text)
  assert.equal(read(dir, "src/app.js").replace(/\r\n/g, "\n"), "one\n")

  const dir2 = gitFixture(t)
  if (!dir2) return
  cancelReady(dir2)
  writeFileSync(path.join(dir2, "src/app.js"), "two\n")
  mkdirSync(path.join(dir2, "workflow/sessions"), { recursive: true })
  for (const id of ["a", "b"]) {
    write(dir2, `workflow/sessions/${id}.json`, JSON.stringify({ sessionID: id, heartbeatAt: new Date().toISOString() }) + "\n")
  }
  const refused = run(dir2, "recover", "1", "--cancel", "--apply")
  assert.equal(refused.code, 3, refused.text)
  assert.match(refused.text, /несколько активных сессий/)
  assert.equal(read(dir2, "src/app.js"), "two\n")
})

test("cancel: удалённый после checkpoint tracked-файл восстанавливается по точному baseline", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/keep.txt"), "baseline\n")
  gitRun(dir, ["add", "src/keep.txt"])
  gitRun(dir, ["commit", "-qm", "keep"])
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  unlinkSync(path.join(dir, "src/keep.txt"))
  const plan = P.cancelPlan(dir, 1, [])
  assert.equal(plan.ok, true, plan.reasons.join("; "))
  assert.ok(plan.restored.some((x) => x.p === "src/keep.txt"), JSON.stringify(plan.restored))
  const res = run(dir, "recover", "1", "--cancel", "--apply")
  assert.equal(res.code, 0, res.text)
  assert.equal(read(dir, "src/keep.txt").replace(/\r\n/g, "\n"), "baseline\n")
  assert.ok(recoveryFile(dir, 1).cancel.restored.includes("src/keep.txt"))
})

test("cancel: удалённый файл без baseline и изменение после плана — отказ", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/keep.txt"), "dirty\n")
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  unlinkSync(path.join(dir, "src/keep.txt"))
  const unsafe = P.cancelPlan(dir, 1, [])
  assert.equal(unsafe.ok, false)
  assert.ok(unsafe.reasons.some((r) => /baseline/.test(r)), unsafe.reasons.join("; "))

  const dir2 = gitFixture(t)
  if (!dir2) return
  writeFileSync(path.join(dir2, "src/keep.txt"), "baseline\n")
  gitRun(dir2, ["add", "src/keep.txt"])
  gitRun(dir2, ["commit", "-qm", "keep"])
  assert.equal(run(dir2, "checkpoint", "1", "--next", "шаг").code, 0)
  unlinkSync(path.join(dir2, "src/keep.txt"))
  const plan = P.cancelPlan(dir2, 1, [])
  assert.equal(plan.ok, true, plan.reasons.join("; "))
  writeFileSync(path.join(dir2, "src/keep.txt"), "другое содержимое\n")
  const res = P.applyCancel(dir2, 1, plan, {})
  assert.equal(res.code, 3, res.text)
  assert.equal(read(dir2, "src/keep.txt"), "другое содержимое\n")
})

test("completed_early: смешанный план — next и check видят только открытые шаги, prune архивирует оба статуса", (t) => {
  const dir = fixture(t)
  const rows = read(dir, "workflow/TASKS.md")
  const extra = [
    "| 2 | Вторая | ГОТОВА (28.11.2026) | OpenCode | 28.11.2026 |",
    "| 3 | Третья | ЗАВЕРШЕНА ДОСРОЧНО (completed_early, 28.11.2026) | OpenCode | 28.11.2026 |",
  ].join("\n")
  write(dir, "workflow/TASKS.md", rows.trimEnd() + "\n" + extra + "\n")
  const st = stateOf(dir)
  st.plans.demo.steps.push(
    { id: "B", task: 2, title: "Второй шаг", status: "done" },
    { id: "C", task: 3, title: "Третий шаг", status: "completed_early" },
  )
  st.next = { kind: "step", task: 1, plan: "demo", text: "Шаг A", why: "первый" }
  write(dir, "workflow/state.json", JSON.stringify(st, null, 2) + "\n")
  const finish = run(dir, "finish", "1")
  assert.equal(finish.code, 0, finish.text)
  const after = stateOf(dir)
  assert.equal(after.plans.demo.steps[0].status, "done")
  assert.equal(after.plans.demo.steps[1].status, "done")
  assert.equal(after.plans.demo.steps[2].status, "completed_early", "различие статусов сохранено")
  assert.equal(after.next.task, null, "next не ведёт на досрочно закрытый шаг")
  const step = run(dir, "step", "demo")
  assert.match(step.text, /C ЗАВЕРШЕНА ДОСРОЧНО/)
  const check = run(dir, "check")
  assert.equal(check.code, 0, check.text)
  const prune = run(dir, "prune", "--days", "0", "--keep", "0")
  assert.equal(prune.code, 0, prune.text)
  const arch = read(dir, "workflow/TASKS-archive.md")
  assert.match(arch, /Вторая/)
  assert.match(arch, /Третья/)
})

test("check: ссылки на спек/план необязательны, но указанные файлы проверяются", (t) => {
  const dir = fixture(t)
  const md = read(dir, "workflow/TASKS.md").replace(
    "| 1 | Первая задача (демо) | СВОБОДНА | — | — |",
    "| 1 | Первая задача spec: project/specs/missing.md | СВОБОДНА | — | — |",
  )
  write(dir, "workflow/TASKS.md", md)
  const bad = run(dir, "check")
  assert.equal(bad.code, 1, bad.text)
  assert.match(bad.text, /spec project\/specs\/missing\.md — файл не найден/)
  mkdirSync(path.join(dir, "project/specs"), { recursive: true })
  write(dir, "project/specs/missing.md", "# spec\n")
  assert.equal(run(dir, "check").code, 0)
  write(dir, "workflow/TASKS.md", read(dir, "workflow/TASKS.md").replace(" spec: project/specs/missing.md", ""))
  const st = stateOf(dir)
  st.plans["project/modules/missing-plan.md"] = { title: "нет", status: "open", steps: [] }
  write(dir, "workflow/state.json", JSON.stringify(st, null, 2) + "\n")
  const badPlan = run(dir, "check")
  assert.equal(badPlan.code, 1, badPlan.text)
  assert.match(badPlan.text, /план project\/modules\/missing-plan\.md: файл не найден/)
})

test("publishNew: EPERM не меняет id; ENOSYS не обещает NTFS/ReFS", (t) => {
  const dir = fixture(t)
  const cp = { schema: 1, id: "20260101T000000000-eeeeeeee", task: 1, next: "x", status: "in_progress" }
  let calls = 0
  const eperm = () => {
    calls++
    const e = new Error("busy")
    e.code = "EPERM"
    throw e
  }
  assert.throws(() => P.publishNew(dir, 1, cp, { linkSync: eperm, allowUnsafe: true }), /после 3 попыток/)
  assert.equal(calls, 3)
  assert.deepEqual(pointFiles(dir, 1), [])

  const enosys = () => {
    const e = new Error("no hardlink")
    e.code = "ENOSYS"
    throw e
  }
  assert.throws(
    () => P.publishNew(dir, 1, cp, { linkSync: enosys }),
    (err) => {
      assert.match(err.message, /CHECKPOINT_FS_NO_HARDLINK/)
      assert.match(err.message, /не поддерживает создание hard links/)
      assert.doesNotMatch(err.message, /NTFS|ReFS/)
      return true
    },
  )
})

test("HELP: не фиксирует устаревшее число тестов", () => {
  assert.doesNotMatch(P.HELP, /44 проверки|25 проверки|70 проверки/)
  assert.match(P.HELP, /node --test/)
})

test("plugin: согласие только от пользователя, с отрицанием и привязкой к действию", async (t) => {
  const risky = "dnf install nginx"
  async function effect(messages) {
    const dir = pluginFixture(t)
    if (!dir) return null
    const { hooks, dispose } = await pluginSetup(dir, { messages })
    const event = { sessionID: "s1", action: "shell", resources: [risky] }
    await hooks.evaluate[0](event)
    await dispose()
    return event.effect
  }
  assert.equal(await effect([{ role: "user", content: "не разрешаю dnf install nginx" }]), "deny")
  assert.equal(await effect([{ role: "user", content: "не подтверждаю dnf install nginx" }]), "deny")
  assert.equal(await effect([{ role: "assistant", content: "подтверждаю dnf install nginx" }]), "deny")
  assert.equal(await effect([{ role: "user", content: "подтверждаю shutdown" }]), "deny")
  assert.equal(await effect([{ role: "user", content: "что дальше?" }]), "deny")
  assert.equal(await effect([{ role: "user", content: "подтверждаю dnf install nginx" }]), undefined)
})

test("plugin: захват продлевается после перезапуска и во время автономной работы", (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "claim", "1", "--as", "art", "--session", "fresh").code, 0)
  const soon = new Date(Date.now() + 1000).toISOString()
  const pastHb = new Date(Date.now() - 60_000).toISOString()
  const p = path.join(dir, "workflow/claims/1.json")
  const claim = JSON.parse(readFileSync(p, "utf8"))
  claim.expiresAt = soon
  claim.heartbeatAt = pastHb
  writeFileSync(p, JSON.stringify(claim, null, 2) + "\n")
  return (async () => {
    const { hooks, dispose } = await pluginSetup(dir) // новый экземпляр: внутренней памяти нет
    hooks.prompt[0]({ sessionID: "fresh", prompt: { text: "привет" } })
    let now = JSON.parse(readFileSync(p, "utf8"))
    assert.ok(Date.parse(now.expiresAt) > Date.now(), "продление после перезапуска")
    now.expiresAt = soon
    now.heartbeatAt = pastHb
    writeFileSync(p, JSON.stringify(now, null, 2) + "\n")
    hooks["execute.before"][0]({ sessionID: "fresh", tool: "shell", input: { command: "node build.js" } })
    now = JSON.parse(readFileSync(p, "utf8"))
    assert.ok(Date.parse(now.expiresAt) > Date.now(), "продление во время автономной работы")
    assert.equal(now.owner, "art")
    await dispose()
  })()
})

/* ============================== последовательные чаты: владельцы захватов */

test("сценарий A: новый чат не продлевает захват предыдущего чата", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5 чата A")
  addTask(dir, 6, "Задача №6 чата B")
  assert.equal(run(dir, "claim", "5", "--as", "A", "--session", "chat-A").code, 0)
  const p = "workflow/claims/5.json"
  const before = read(dir, p)
  const { hooks, dispose } = await pluginSetup(dir)
  hooks.prompt[0]({ sessionID: "chat-B", prompt: { text: "привет" } })
  hooks["execute.before"][0]({ sessionID: "chat-B", tool: "shell", input: { command: "node build.js" } })
  assert.equal(read(dir, p), before, "чужой захват не изменён")
  const mod = await pluginModule()
  assert.deepEqual(mod.foreignClaimTasks(dir, "chat-B"), [5])
  const notice = mod.recoveryNotice(dir, P, Date.now(), "chat-B")
  assert.match(notice, /ТРЕБУЕТСЯ РЕШЕНИЕ: задача №5 — recover 5 --details/)
  await dispose()
})

test("сценарий B: чат продлевает только свой захват", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "claim", "1", "--as", "B", "--session", "chat-B").code, 0)
  const p = "workflow/claims/1.json"
  const old = JSON.parse(read(dir, p))
  const soon = new Date(Date.now() + 1000).toISOString()
  const past = new Date(Date.now() - 60_000).toISOString()
  write(dir, p, JSON.stringify({ ...old, expiresAt: soon, heartbeatAt: past }) + "\n")
  const { hooks, dispose } = await pluginSetup(dir)
  hooks.prompt[0]({ sessionID: "chat-B", prompt: { text: "привет" } })
  hooks["execute.before"][0]({ sessionID: "chat-B", tool: "shell", input: { command: "node build.js" } })
  const now = JSON.parse(read(dir, p))
  assert.ok(Date.parse(now.expiresAt) > Date.now())
  assert.equal(now.owner, "B")
  assert.equal(now.session, "chat-B")
  await dispose()
})

test("сценарий C: Continue передаёт захват новому чату и сохраняется после checkpoint", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5")
  assert.equal(run(dir, "checkpoint", "5", "--next", "до прерывания").code, 0)
  const started = run(dir, "recover", "5", "--continue", "--as", "A", "--session", "chat-A")
  assert.equal(started.code, 0, started.text)
  const transferred = run(dir, "recover", "5", "--continue", "--as", "B", "--session", "chat-B")
  assert.equal(transferred.code, 0, transferred.text)
  const claim = JSON.parse(read(dir, "workflow/claims/5.json"))
  assert.equal(claim.owner, "B")
  assert.equal(claim.session, "chat-B")
  assert.equal(recoveryFile(dir, 5).owner, "B")
  assert.equal(P.recoveryState(dir, 5), "claimed_working")
  assert.equal(run(dir, "checkpoint", "5", "--next", "после Continue").code, 0)
  assert.equal(run(dir, "checkpoint", "5", "--next", "ещё точка").code, 0)
  assert.equal(P.recoveryState(dir, 5), "claimed_working")
  assert.equal(run(dir, "finish", "5").code, 0)
})

test("сценарий D: после передачи старый чат не продлевает захват, новый — может", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5")
  assert.equal(run(dir, "claim", "5", "--as", "A", "--session", "chat-A").code, 0)
  assert.equal(run(dir, "recover", "5", "--continue", "--as", "B", "--session", "chat-B").code, 0)
  const p = "workflow/claims/5.json"
  const before = read(dir, p)
  const mod = await pluginModule()
  mod.refreshClaims(dir, [5], "chat-A", Date.now(), P)
  assert.equal(read(dir, p), before, "старый чат не продлил")
  assert.doesNotMatch(read(dir, p), /chat-A/)
  const old = JSON.parse(before)
  write(dir, p, JSON.stringify({ ...old, expiresAt: new Date(Date.now() + 1000).toISOString() }) + "\n")
  mod.refreshClaims(dir, [5], "chat-B", Date.now(), P)
  assert.ok(Date.parse(JSON.parse(read(dir, p)).expiresAt) > Date.now(), "новый чат продлил")
})

test("сценарий E: отложенная задача не продлевается новым чатом", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5")
  assert.equal(run(dir, "claim", "5", "--as", "A", "--session", "chat-A").code, 0)
  assert.equal(run(dir, "recover", "5", "--leave").code, 0)
  const p = "workflow/claims/5.json"
  const before = read(dir, p)
  const { hooks, dispose } = await pluginSetup(dir)
  hooks.prompt[0]({ sessionID: "chat-B", prompt: { text: "привет" } })
  hooks["execute.before"][0]({ sessionID: "chat-B", tool: "shell", input: { command: "node build.js" } })
  assert.equal(read(dir, p), before)
  const mod = await pluginModule()
  assert.match(mod.recoveryNotice(dir, P, Date.now(), "chat-B"), /ЗАДАЧА ОТЛОЖЕНА: №5/)
  assert.equal(taskRow(dir, 5).statusWord, "В РАБОТЕ", "Отложить не меняет TASKS")
  assert.equal(P.recoveryState(dir, 5), "left")
  await dispose()
})

test("сценарий F: неполные и повреждённые захваты не продлеваются и не присваиваются", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5")
  mkdirSync(path.join(dir, "workflow/claims"), { recursive: true })
  const mod = await pluginModule()
  const base = { task: 5, owner: "A", session: "chat-A", takenAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }
  const variants = [
    JSON.stringify({ ...base, session: undefined }),
    JSON.stringify({ ...base, owner: "" }),
    JSON.stringify({ ...base, session: "unknown" }),
    JSON.stringify({ ...base, expiresAt: "2026-01-01T00:00:00+03:00" }),
    JSON.stringify({ ...base, task: 6 }),
    "{",
  ]
  for (const raw of variants) {
    write(dir, "workflow/claims/5.json", raw + "\n")
    const before = read(dir, "workflow/claims/5.json")
    mod.refreshClaims(dir, [5], "chat-B", Date.now(), P)
    assert.equal(read(dir, "workflow/claims/5.json"), before)
    assert.doesNotMatch(read(dir, "workflow/claims/5.json"), /chat-B/)
  }
  assert.deepEqual(mod.foreignClaimTasks(dir, "chat-B"), [])
})

test("полный сценарий A→B: выбор «Продолжить» без ручных owner и sessionID", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5 чата A")
  const started = run(dir, "recover", "5", "--continue", "--as", "A", "--session", "chat-A")
  assert.equal(started.code, 0, started.text)
  const claimPath = "workflow/claims/5.json"

  const { hooks, dispose } = await pluginSetup(dir)
  const system = []
  hooks.context[0]({ sessionID: "chat-B", system })
  assert.ok(system.some((s) => /ТРЕБУЕТСЯ РЕШЕНИЕ: задача №5/.test(s.text)), JSON.stringify(system))

  // H: обычные действия чата B не продлевают чужой захват.
  const beforePrompt = read(dir, claimPath)
  const prompt = { sessionID: "chat-B", prompt: { text: "продолжить задачу 5" } }
  hooks.prompt[0](prompt)
  hooks["execute.before"][0]({ sessionID: "chat-B", tool: "shell", input: { command: "node build.js" } })
  assert.equal(read(dir, claimPath), beforePrompt)

  // B: пользователь выбирает «Продолжить» — готовая команда уже содержит owner/session.
  const m = prompt.prompt.text.match(/node workflow\/tools\/protocol\.mjs recover 5 --continue --as (\S+) --session (\S+)/)
  assert.ok(m, prompt.prompt.text)
  assert.equal(m[1], "chat-B")
  assert.equal(m[2], "chat-B")
  assert.match(prompt.prompt.text, /Только после явного выбора пользователя/)

  // Агент выполняет подсказанную команду — решение пользователя уже получено.
  const transfer = run(dir, "recover", "5", "--continue", "--as", m[1], "--session", m[2])
  assert.equal(transfer.code, 0, transfer.text)
  assert.equal(JSON.parse(read(dir, claimPath)).owner, "chat-B")
  assert.equal(JSON.parse(read(dir, claimPath)).session, "chat-B")
  assert.equal(recoveryFile(dir, 5).owner, "chat-B")

  // E: прежний чат больше не может обновить переданный захват.
  const mod = await pluginModule()
  const afterTransfer = read(dir, claimPath)
  mod.refreshClaims(dir, [5], "chat-A", Date.now(), P)
  assert.equal(read(dir, claimPath), afterTransfer)

  // D: новые checkpoint не требуют повторного решения, задача завершается штатно.
  assert.equal(run(dir, "checkpoint", "5", "--next", "после передачи").code, 0)
  assert.equal(run(dir, "checkpoint", "5", "--next", "ещё точка").code, 0)
  assert.equal(P.recoveryState(dir, 5), "claimed_working")
  assert.equal(run(dir, "finish", "5").code, 0)
  assert.equal(taskRow(dir, 5).statusWord, "ГОТОВА")

  // F: задача больше не появляется в уведомлении Recovery.
  assert.equal(mod.recoveryNotice(dir, P, Date.now(), "chat-B"), "")
  assert.deepEqual(P.detectRecovery(dir), [])
  await dispose()
})

test("ошибка передачи: без sessionID захват не передан, задача остаётся незавершённой", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  addTask(dir, 5, "Задача №5")
  assert.equal(run(dir, "recover", "5", "--continue", "--as", "A", "--session", "chat-A").code, 0)
  const beforeClaim = read(dir, "workflow/claims/5.json")
  const beforeRecovery = read(dir, "workflow/recovery/5.json")
  const beforeTasks = read(dir, "workflow/TASKS.md")
  const { hooks, dispose } = await pluginSetup(dir)
  hooks.prompt[0]({ sessionID: "chat-B", prompt: { text: "продолжить" } })
  const bad = run(dir, "recover", "5", "--continue", "--as", "B")
  assert.equal(bad.code, 2, bad.text)
  assert.match(bad.text, /--session/)
  assert.equal(read(dir, "workflow/claims/5.json"), beforeClaim)
  assert.equal(read(dir, "workflow/recovery/5.json"), beforeRecovery)
  assert.equal(read(dir, "workflow/TASKS.md"), beforeTasks)
  const mod = await pluginModule()
  assert.match(mod.recoveryNotice(dir, P, Date.now(), "chat-B"), /ТРЕБУЕТСЯ РЕШЕНИЕ: задача №5/)
  await dispose()
})

function ageCheckpoint(dir, task, ms) {
  const files = pointFiles(dir, task)
  assert.equal(files.length, 1)
  const relPath = `workflow/checkpoints/${task}/${files[0]}`
  const cp = JSON.parse(read(dir, relPath))
  cp.createdAt = new Date(Date.now() - ms).toISOString()
  write(dir, relPath, JSON.stringify(cp, null, 2) + "\n")
}

test("checkpoint reminder: до интервала и без изменений напоминания нет", (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  writeFileSync(path.join(dir, "src/app.js"), "правка\n")
  return pluginModule().then((mod) => {
    const early = mod.checkpointReminder(dir, P, "chat-A", {}, Date.now())
    assert.equal(early, "")
    const clean = gitFixture(t)
    if (!clean) return
    assert.equal(run(clean, "checkpoint", "1", "--next", "шаг").code, 0)
    ageCheckpoint(clean, 1, 20 * 60_000)
    assert.equal(mod.checkpointReminder(clean, P, "chat-A", {}, Date.now()), "")
  })
})

test("checkpoint reminder: после интервала с изменениями — одно напоминание, точка не создаётся", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  writeFileSync(path.join(dir, "src/app.js"), "правка\n")
  ageCheckpoint(dir, 1, 20 * 60_000)
  const mod = await pluginModule()
  const remember = {}
  const now = Date.now()
  const note = mod.checkpointReminder(dir, P, "chat-A", remember, now)
  assert.match(note, /№1: прошло \d+ мин/)
  assert.match(note, /контрольной точки нет|последняя точка/)
  assert.match(note, /checkpoint 1 --next/)
  assert.match(note, /прогресса нет — точку не создавай/)
  assert.equal(pointFiles(dir, 1).length, 1, "плагин не создал checkpoint")
  // Повторные события и ещё один интервал не дают спама.
  assert.equal(mod.checkpointReminder(dir, P, "chat-A", remember, now), "")
  assert.equal(mod.checkpointReminder(dir, P, "chat-A", remember, now + 70_000), "")
})

test("checkpoint reminder: после создания новой точки интервал отсчитывается заново", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  writeFileSync(path.join(dir, "src/app.js"), "правка\n")
  ageCheckpoint(dir, 1, 20 * 60_000)
  const mod = await pluginModule()
  const remember = {}
  const now = Date.now()
  assert.ok(mod.checkpointReminder(dir, P, "chat-A", remember, now))
  assert.equal(run(dir, "checkpoint", "1", "--next", "новый шаг").code, 0)
  assert.equal(pointFiles(dir, 1).length, 2)
  assert.equal(mod.checkpointReminder(dir, P, "chat-A", remember, now + 10_000), "")
})

test("checkpoint reminder: новые, изменённые и удалённые файлы видны в отчёте", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  writeFileSync(path.join(dir, "src/base.txt"), "one\n")
  gitRun(dir, ["add", "src/base.txt"])
  gitRun(dir, ["commit", "-qm", "base"])
  writeFileSync(path.join(dir, "src/dirty.txt"), "dirty\n")
  writeFileSync(path.join(dir, "src/gone.txt"), "gone\n")
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  writeFileSync(path.join(dir, "src/dirty.txt"), "dirty-2\n")
  unlinkSync(path.join(dir, "src/gone.txt"))
  writeFileSync(path.join(dir, "src/new.txt"), "new\n")
  ageCheckpoint(dir, 1, 20 * 60_000)
  const mod = await pluginModule()
  const note = mod.checkpointReminder(dir, P, "chat-A", {}, Date.now())
  assert.match(note, /\+1 новых/)
  assert.match(note, /~1 изменён/)
  assert.match(note, /-1 удалён/)
})

test("checkpoint reminder: ошибка Git и битая точка не дают ложного сообщения", async (t) => {
  const dir = gitFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  writeFileSync(path.join(dir, "src/app.js"), "правка\n")
  ageCheckpoint(dir, 1, 20 * 60_000)
  const mod = await pluginModule()
  const prev = process.env.GIT_EXE
  process.env.GIT_EXE = "__definitely_missing_git__"
  try {
    assert.equal(mod.checkpointReminder(dir, P, "chat-A", {}, Date.now()), "")
  } finally {
    if (prev === undefined) delete process.env.GIT_EXE
    else process.env.GIT_EXE = prev
  }
  const broken = gitFixture(t)
  if (!broken) return
  assert.equal(run(broken, "checkpoint", "1", "--next", "шаг").code, 0)
  const relPath = `workflow/checkpoints/1/${pointFiles(broken, 1)[0]}`
  write(broken, relPath, "{")
  assert.equal(mod.checkpointReminder(broken, P, "chat-A", {}, Date.now()), "")
})

test("checkpoint reminder и LOG-напоминание работают независимо", async (t) => {
  const dir = pluginFixture(t)
  if (!dir) return
  assert.equal(run(dir, "checkpoint", "1", "--next", "шаг").code, 0)
  writeFileSync(path.join(dir, "src/app.js"), "правка\n")
  ageCheckpoint(dir, 1, 20 * 60_000)
  const old = new Date(Date.now() - 120_000)
  utimesSync(path.join(dir, "workflow/LOG.md"), old, old)
  const { hooks, dispose } = await pluginSetup(dir)
  hooks["execute.before"][0]({ sessionID: "chat-A", tool: "edit", input: { path: "src/app.js" } })
  const prompt = { sessionID: "chat-A", prompt: { text: "привет" } }
  hooks.prompt[0](prompt)
  assert.match(prompt.prompt.text, /\(protocol\) В этой сессии уже правились файлы/)
  assert.match(prompt.prompt.text, /\[protocol\] №1: прошло \d+ мин/)
  await dispose()
})

test("истёкший или потерянный claim после Continue требует нового решения", (t) => {
  const dir = fixture(t)
  assert.equal(run(dir, "recover", "1", "--continue", "--as", "A", "--session", "chat-A").code, 0)
  assert.equal(P.recoveryState(dir, 1), "claimed_working")
  const past = new Date(Date.now() - P.CLAIM_TTL_MS - 60_000).toISOString()
  write(dir, "workflow/claims/1.json", JSON.stringify({
    task: 1, owner: "A", session: "chat-A", takenAt: past, expiresAt: past,
  }) + "\n")
  assert.equal(P.recoveryState(dir, 1), "needs_decision")
  const plain = run(dir, "claim", "1", "--as", "A")
  assert.equal(plain.code, 2, plain.text)
  assert.match(plain.text, /ТРЕБУЕТСЯ РЕШЕНИЕ/)
  const details = run(dir, "recover", "1", "--details")
  assert.match(details.text, /Состояние: needs_decision/)
  const again = run(dir, "recover", "1", "--continue", "--as", "A", "--session", "chat-B")
  assert.equal(again.code, 0, again.text)
  assert.equal(P.recoveryState(dir, 1), "claimed_working")
})
