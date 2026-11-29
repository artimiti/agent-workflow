#!/usr/bin/env node
/**
 * protocol.mjs — ОДНА точка ответа на вопросы о состоянии проекта.
 *
 * Зачем: STATUS.md (проза), TASKS.md (список) и LOG.md (журнал) отвечают по-разному,
 * и каждый чат выбирает удобный ему ответ. Этот скрипт читает те же файлы + `workflow/state.json`
 * и печатает ОДИН и тот же ответ в любом агенте (OpenCode, freebuff, …): команда — это shell,
 * он есть везде. Фолбэк без shell — сгенерированный `workflow/CONTEXT.md`.
 *
 * Источники правды (в порядке приоритета):
 *   1) workflow/state.json — какой этап, какой шаг плана, что дальше (машиночитаемо);
 *   2) workflow/TASKS.md   — задачи и их статусы (СВОБОДНА / В РАБОТЕ / ПЕРЕХВАЧЕНА / ГОТОВА);
 *   3) workflow/LOG.md     — что реально сделано («Осталось / открытыми» в верхней записи);
 *   4) workflow/claims/    — кто что взял (мягкий захват, TTL 3 ч без активности);
 *   5) workflow/sessions/  — реестр живых сессий OpenCode (TTL 24 ч).
 *
 * Команды:
 *   next                 — какой следующий шаг (этап/шаг плана + задача + свободные задачи)
 *   open                 — что не доделано (задачи + захваты + сессии + «Осталось» из LOG)
 *   step <план>          — последний незакрытый шаг плана; если план закрыт — так и скажет
 *   claim <N> [--force]  — взять задачу (workflow/claims/N.json, TTL 3 ч) + отметить «В РАБОТЕ»
 *   release <N>          — освободить задачу
 *   finish <N>           — закрыть задачу: TASKS → ГОТОВА, шаг плана → done, next пересчитан
 *   checkpoint [N]       — список точек / создать append-only точку (Stage 1)
 *   check                — сверка state ↔ TASKS ↔ LOG (расхождения, свежесть, просрочки)
 *   context [--write]    — компактный бриф (≤4 КБ); --write пишет workflow/CONTEXT.md
 *   sessions             — живые сессии из workflow/sessions
 *   help                 — эта справка
 *
 * Переменные окружения: PROTOCOL_ROOT (корень проекта; по умолчанию cwd),
 * PROTOCOL_OWNER (кто взял задачу), PROTOCOL_TOOL (имя агента для журнала захвата),
 * PROTOCOL_SESSION (id сессии для checkpoint), GIT_EXE (путь к git),
 * CHECKPOINT_ALLOW_UNSAFE_RENAME=1 (осознанный unsafe rename),
 * PROTOCOL_LOCK_WAIT_MS (сколько ждать блокировку; по умолчанию 5000, нужно тестам).
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { createHash, randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { pathToFileURL } from "node:url"

/** Версия движка. Печатается в `check` — чтобы было видно, отстаёт ли проект от шаблона. */
export const ENGINE_VERSION = "0.2.0"

export const CLAIM_TTL_MS = 3 * 60 * 60 * 1000 // 3 часа БЕЗ АКТИВНОСТИ (не «3 часа на задачу»)
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000
export const CONTEXT_LIMIT = 4096 // workflow/CONTEXT.md должен оставаться коротким (байты)

/** Бюджеты, чтобы файлы не раздувались. Превышение — предупреждение в `check`. */
export const BUDGET = {
  context: CONTEXT_LIMIT, // байт
  tasks: 12000, // символов, workflow/TASKS.md
  row: 500, // символов, одна строка задачи
  status: 10000, // символов, workflow/STATUS.md (справочник; в контекст не вливается — см. context)
  logEntry: 2500, // символов, одна запись LOG
}
export const PRUNE_DAYS = 14 // закрытые задачи старше — в архив
export const PRUNE_KEEP = 10 // но последние N закрытых остаются всегда

/* ------------------------------------------------------------- checkpoints */

export const CHECKPOINT_DIR = "workflow/checkpoints"
export const CHECKPOINT_SCHEMA = 1
/** Строгое имя точки: всё остальное в каталоге (.tmp, заметки) точкой не считается. */
export const CHECKPOINT_FILE_RE = /^\d{8}T\d{9}-[0-9a-f]{8}\.json$/
export const CHECKPOINT_LIMITS = {
  maxFiles: 50,
  maxFileBytes: 2 * 1024 * 1024,
  maxReadBytes: 8 * 1024 * 1024,
  next: 400,
  field: 600,
  problem: 300,
  problems: 10,
  owner: 120,
  session: 120,
}
export const CHECKPOINT_STATUSES = ["in_progress", "blocked", "handoff"]
export const CHECKPOINT_APPROX = "size+mtime"
export const CHECKPOINT_FS_NO_HARDLINK = "CHECKPOINT_FS_NO_HARDLINK"
export const CHECKPOINT_CAS_CONFLICT = "CHECKPOINT_CAS_CONFLICT"
export const CHECKPOINT_ALLOW_UNSAFE = () => process.env.CHECKPOINT_ALLOW_UNSAFE_RENAME === "1"

/**
 * Межпроцессная блокировка на изменяющие команды (claim/release/finish/prune).
 * Каталог вместо файла: mkdir атомарен и в Windows, и в POSIX — либо создали мы,
 * либо он уже есть. Никаких зависимостей и отдельных демонов.
 */
export const LOCK_PATH = "workflow/.protocol.lock"
export const LOCK_TTL_MS = 10_000 // дольше 10 с команда не живёт: значит процесс умер
export const LOCK_STEP_MS = 25 // пауза между попытками
const lockWaitMs = () => {
  const v = Number(process.env.PROTOCOL_LOCK_WAIT_MS)
  return Number.isFinite(v) && v >= 0 ? v : 5000
}

const LOG_HEAD_ENTRIES = 3
export const TASK_STATUS_EARLY = "ЗАВЕРШЕНА ДОСРОЧНО"
const STATUS_WORDS = ["СВОБОДНА", "В РАБОТЕ", "ПЕРЕХВАЧЕНА", "ГОТОВА", TASK_STATUS_EARLY]
/** Оба статуса закрытые; early — без отметки о фактическом выполнении. */
export const isClosedTask = (word) => word === "ГОТОВА" || word === TASK_STATUS_EARLY
export const isStepClosed = (s) => Boolean(s && (s.status === "done" || s.status === "completed_early"))

/* ------------------------------------------------------------------ база */

export class ProtocolError extends Error {
  constructor(message, code = 1) {
    super(message)
    this.code = code
  }
}

export function projectRoot() {
  return process.env.PROTOCOL_ROOT ? path.resolve(process.env.PROTOCOL_ROOT) : process.cwd()
}

const rel = (root, p) => path.join(root, p)

export function readText(p) {
  try {
    return readFileSync(p, "utf8")
  } catch {
    return ""
  }
}

function readJson(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"))
  } catch {
    return null
  }
}

/**
 * Запись через временный файл + переименование: файл протокола либо старый, либо новый —
 * недописанного состояния не бывает, даже если процесс убьют посреди записи.
 */
function writeText(p, text) {
  mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    writeFileSync(tmp, text, "utf8")
    renameSync(tmp, p)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // временного файла может и не быть — не мешает основной ошибке
    }
    throw err
  }
}

function writeJson(p, data) {
  writeText(p, JSON.stringify(data, null, 2) + "\n")
}

/** Атомарно СОЗДАЁТ файл: true — создали мы, false — он уже был (кто-то успел раньше). */
function writeJsonNew(p, data) {
  mkdirSync(path.dirname(p), { recursive: true })
  try {
    writeFileSync(p, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", flag: "wx" })
    return true
  } catch (err) {
    if (err.code === "EEXIST") return false
    throw err
  }
}

/** Сон без зависимостей: Atomics.wait ждёт в ядре, не занимая CPU и не требуя таймеров. */
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

export const LOCK_OWNER_FILE = "owner.json"
const lockToken = () => `${process.pid}.${randomBytes(6).toString("hex")}`

function readLockOwner(lockDir) {
  try {
    return readJson(path.join(lockDir, LOCK_OWNER_FILE))
  } catch {
    return null
  }
}

function lockTimeout(wait) {
  return new ProtocolError(
    `не дождался блокировки ${LOCK_PATH}: другая команда протокола ещё работает ` +
      `(ждал ${wait} мс).\nПовтори команду через пару секунд.`,
  )
}

/**
 * Блокировка — каталог с файлом владельца. Просроченную блокировку сначала atomically
 * переименовываем в уникальный карантин и только потом перепроверяем возраст: если
 * владелец успел обновить блокировку, она возвращается на место. Так процесс не
 * удаляет чужую или заново созданную блокировку. Освобождаем только свою.
 */
function withLock(root, fn) {
  const lockDir = path.join(root, LOCK_PATH)
  mkdirSync(path.dirname(lockDir), { recursive: true })
  const wait = lockWaitMs()
  const deadline = Date.now() + wait
  const token = lockToken()
  for (;;) {
    if (Date.now() >= deadline) throw lockTimeout(wait)
    try {
      mkdirSync(lockDir)
      writeJsonNew(path.join(lockDir, LOCK_OWNER_FILE), { token, pid: process.pid, createdAt: nowIso() })
      break
    } catch (err) {
      if (err.code !== "EEXIST") throw err
    }
    let mtime = 0
    try {
      mtime = statSync(lockDir).mtimeMs
    } catch {
      continue // каталог успели снять — пробуем снова
    }
    if (Date.now() - mtime <= LOCK_TTL_MS) {
      sleepMs(LOCK_STEP_MS)
      continue
    }
    const stale = `${lockDir}.stale.${process.pid}.${Date.now().toString(36)}.${randomBytes(4).toString("hex")}`
    try {
      renameSync(lockDir, stale)
    } catch {
      continue // кто-то уже снял или переименовал — пробуем снова
    }
    let staleMtime = 0
    try {
      staleMtime = statSync(stale).mtimeMs
    } catch {
      continue
    }
    if (Date.now() - staleMtime <= LOCK_TTL_MS) {
      // Под переименование попала свежая блокировка: вернуть и подождать.
      try {
        renameSync(stale, lockDir)
      } catch {
        // на месте уже новая блокировка — не трогаем её
      }
      sleepMs(LOCK_STEP_MS)
      continue
    }
    rmSync(stale, { recursive: true, force: true })
  }
  try {
    return fn()
  } finally {
    // Освобождаем только ту блокировку, которой владеем.
    const owner = readLockOwner(lockDir)
    if (owner && owner.token === token) {
      try {
        rmSync(lockDir, { recursive: true, force: true })
      } catch {
        // уборка не должна подменять результат команды
      }
    }
  }
}

const pad = (n) => String(n).padStart(2, "0")

/** Локальное ISO-время со смещением: 2026-11-15T19:05:00+03:00 */
export function nowIso(d = new Date()) {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? "+" : "-"
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

export const fmtDay = (x) => {
  const d = new Date(x)
  return Number.isNaN(d.getTime()) ? "?" : `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`
}

export const fmtClock = (x) => {
  const d = new Date(x)
  return Number.isNaN(d.getTime()) ? "?" : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const today = () => fmtDay(new Date())

function clip(text, max) {
  const t = String(text || "").replace(/\s+/g, " ").trim()
  return t.length <= max ? t : t.slice(0, Math.max(1, max - 1)).trimEnd() + "…"
}

/* --------------------------------------------------------------- TASKS.md */

/**
 * Разбор таблицы задач. Статус ищется по ключевому слову, а не по номеру ячейки:
 * в описаниях встречаются символы «|», из-за которых число ячеек разное.
 */
export function parseTasks(md) {
  const rows = []
  const lines = md.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith("|")) continue
    const cells = line.split("|")
    const num = Number(String(cells[1] || "").trim())
    if (!Number.isInteger(num)) continue
    let statusIdx = -1
    let statusWord = ""
    for (let c = 2; c < cells.length; c++) {
      const v = cells[c].trim()
      const word = STATUS_WORDS.find((w) => v.startsWith(w))
      if (word) {
        statusIdx = c
        statusWord = word
        break
      }
    }
    if (statusIdx < 0) continue
    rows.push({
      num,
      title: cells.slice(2, statusIdx).join("|").trim(),
      statusWord,
      statusText: cells[statusIdx].trim(),
      statusIdx,
      cells,
      line,
      lineIndex: i,
    })
  }
  return rows
}

function withStatus(task, text) {
  const cells = task.cells.slice()
  cells[task.statusIdx] = ` ${text} `
  return cells.join("|")
}

function saveTasks(root, md, task, text) {
  const crlf = md.includes("\r\n")
  const lines = md.split(/\r?\n/)
  lines[task.lineIndex] = withStatus(task, text)
  writeText(rel(root, "workflow/TASKS.md"), lines.join(crlf ? "\r\n" : "\n"))
}

/** Дата задачи: последняя ячейка с полной датой (dd.MM.yyyy). Нет даты → null (не архивируем). */
function taskDate(task) {
  const cells = task.cells.slice(1, task.cells.length - 1)
  for (let i = cells.length - 1; i >= 0; i--) {
    const m = cells[i].match(/(\d{2})\.(\d{2})\.(\d{4})/)
    if (m) return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]))
  }
  return null
}

/* ----------------------------------------------------------------- LOG.md */

export function parseLog(md) {
  return md
    .split(/^## \[/m)
    .slice(1)
    .map((chunk) => {
      const body = chunk.trim()
      const lines = body.split(/\r?\n/)
      const head = lines[0]
      // Дата — первые dd.MM.yyyy в заголовке; после даты бывает и время, и текст («утро», «вечер»).
      const m = head.match(/^(\d{2}\.\d{2}\.\d{4})(.*?)\]\s*—\s*(.*)$/)
      const time = m ? (m[2].match(/(\d{2}:\d{2})/) || [])[1] || "" : ""
      return {
        head,
        date: m ? m[1] : "",
        time,
        title: m ? m[3] : head,
        body,
        leftover: leftoverOf(lines),
      }
    })
}

/** «Осталось / открытыми: …» верхней записи — то, что нельзя потерять при компактном брифе. */
function leftoverOf(lines) {
  const i = lines.findIndex((l) => /^\s*[-*]\s*Осталось/.test(l))
  if (i < 0) return ""
  const out = [lines[i].replace(/^\s*[-*]\s*Осталось[^:]*:\s*/, "")]
  for (let j = i + 1; j < lines.length; j++) {
    if (/^\s*$/.test(lines[j])) break
    if (/^\s*[-*]\s/.test(lines[j])) break
    out.push(lines[j].trim())
  }
  return out.join(" ").trim()
}

/* ------------------------------------------------------------- state.json */

export function loadState(root) {
  const p = rel(root, "workflow/state.json")
  const s = readJson(p)
  if (!s) throw new ProtocolError("workflow/state.json не найден или битый JSON — восстановите из git")
  if (!s.plans) s.plans = {}
  return s
}

function saveState(root, state) {
  state.updated = nowIso()
  writeJson(rel(root, "workflow/state.json"), state)
}

/* ---------------------------------------------------------------- claims */

export function claimsDir(root) {
  return rel(root, "workflow/claims")
}

export function listClaims(root, now = Date.now()) {
  const dir = claimsDir(root)
  if (!existsSync(dir)) return []
  const out = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    const info = readJson(path.join(dir, file))
    if (!info || !Number.isInteger(info.task)) continue
    const exp = Date.parse(info.expiresAt)
    const hb = Date.parse(info.heartbeatAt || info.takenAt)
    out.push({
      ...info,
      active: Number.isFinite(exp) && exp > now,
      ageMin: Number.isFinite(hb) ? Math.max(0, Math.round((now - hb) / 60000)) : null,
      expires: Number.isFinite(exp) ? exp : null,
    })
  }
  return out.sort((a, b) => a.task - b.task)
}

/**
 * Продлить захват может только его владелец с тем же sessionID. Всё проверяется
 * повторно под блокировкой — чужие и неполные записи остаются без изменений.
 */
export function refreshOwnedClaim(root, task, owner, sessionID, now = Date.now()) {
  if (!Number.isInteger(task) || task < 1) return false
  if (!owner || typeof owner !== "string") return false
  if (!sessionID || typeof sessionID !== "string") return false
  return withLock(root, () => {
    const p = rel(root, `workflow/claims/${task}.json`)
    const info = readJson(p)
    if (!info || info.task !== task) return false
    if (info.owner !== owner || !info.session || info.session !== sessionID) return false
    const exp = Date.parse(info.expiresAt)
    const hb = Date.parse(info.heartbeatAt || info.takenAt)
    if (!Number.isFinite(exp) || exp <= now || !Number.isFinite(hb)) return false
    writeJson(p, {
      ...info,
      heartbeatAt: nowIso(new Date(now)),
      expiresAt: nowIso(new Date(now + CLAIM_TTL_MS)),
    })
    return true
  })
}

/* -------------------------------------------------------------- sessions */

export function listSessions(root, now = Date.now()) {
  const dir = rel(root, "workflow/sessions")
  if (!existsSync(dir)) return []
  const out = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    const info = readJson(path.join(dir, file))
    if (!info || !info.sessionID) continue
    const hb = Date.parse(info.heartbeatAt)
    if (!Number.isFinite(hb) || now - hb > SESSION_TTL_MS) continue
    out.push({ ...info, ageMin: Math.max(0, Math.round((now - hb) / 60000)) })
  }
  return out.sort((a, b) => Date.parse(b.heartbeatAt) - Date.parse(a.heartbeatAt))
}

/* ------------------------------------------------------------ checkpoints */

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex")
export const hash16 = (buf) => sha256(buf).slice(0, 16)
export const sha256Full = (buf) => sha256(buf)

/** Локальное ISO-время с миллисекундами: 2026-11-28T14:45:12.123+03:00 */
export function nowIsoMs(d = new Date()) {
  const base = nowIso(d)
  const ms = String(d.getMilliseconds()).padStart(3, "0")
  return base.replace(/(\d{2}:\d{2}:\d{2})([+-])/, `$1.${ms}$2`)
}

/** Локальная метка для имени точки: YYYYMMDDTHHMMSSmmm. */
export function checkpointStamp(d = new Date()) {
  return (
    String(d.getFullYear()) +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    "T" +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds()) +
    String(d.getMilliseconds()).padStart(3, "0")
  )
}

export function makeCheckpointId(d = new Date(), suffix = randomBytes(4).toString("hex")) {
  return `${checkpointStamp(d)}-${suffix}`
}

const gitExe = () => process.env.GIT_EXE || "git"

/** Один Git-процесс; ошибка не бросается — вызывающий решает, деградировать или нет. */
function runGit(root, args, { buffer = false } = {}) {
  try {
    const out = execFileSync(gitExe(), args, {
      cwd: root,
      encoding: buffer ? null : "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    })
    return { ok: true, out: buffer ? Buffer.from(out) : out }
  } catch (err) {
    return { ok: false, error: err, code: err.code, out: err.stdout || "", stderr: err.stderr || "" }
  }
}

function splitNulBuffer(buf) {
  const parts = []
  let start = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) continue
    parts.push(buf.subarray(start, i))
    start = i + 1
  }
  if (start < buf.length) parts.push(buf.subarray(start))
  return parts
}

/**
 * `git status --porcelain=v1 -z --untracked-files=all`.
 * Записи разделены NUL; путь начинается после `XY ` и НЕ обрезается trim().
 * R/C: следующий NUL-рекорд — старый путь (`o`), текущий — новый (`p`).
 */
export function parseGitStatus(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8")
  const records = splitNulBuffer(buf)
  const out = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.length < 4) continue
    const code = rec.subarray(0, 2).toString("utf8")
    const p = rec.subarray(3).toString("utf8")
    if (!p) continue
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      const old = records[i + 1] ? records[i + 1].toString("utf8") : ""
      if (old) i++
      out.push({ code, p, o: old || undefined })
    } else {
      out.push({ code, p })
    }
  }
  return out
}

/**
 * `git ls-files -s -z -- <paths>`.
 * Формат: `mode SP sha SP stage TAB path NUL`; делим по первому TAB.
 */
export function parseLsFiles(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8")
  const map = new Map()
  for (const rec of splitNulBuffer(buf)) {
    const tab = rec.indexOf(9)
    if (tab < 0) continue
    const meta = rec.subarray(0, tab).toString("utf8")
    const p = rec.subarray(tab + 1).toString("utf8")
    const sha = meta.split(" ")[1]
    if (p && sha) map.set(p, sha.slice(0, 16))
  }
  return map
}

const slashPath = (p) => String(p || "").replace(/\\/g, "/")
const displayPath = (p) => JSON.stringify(String(p || "")).slice(1, -1)
export const isProtocolPath = (p) => {
  const n = slashPath(p)
  return (
    n === "workflow/TASKS.md" ||
    n === "workflow/state.json" ||
    n === "workflow/CONTEXT.md" ||
    n.startsWith("workflow/checkpoints/") ||
    n === "workflow/.protocol.lock" ||
    n.startsWith("workflow/.protocol.lock/") ||
    n.startsWith("workflow/claims/") ||
    n.startsWith("workflow/sessions/") ||
    n.startsWith("workflow/recovery/") ||
    n.startsWith("workflow/tasks/")
  )
}

export function isSecretPath(p) {
  const base = path.basename(String(p || "")).toLowerCase()
  return (
    /^\.env(\.|$)/.test(base) ||
    /\.(pem|key|p12|pfx)$/.test(base) ||
    /^id_rsa/.test(base) ||
    /^id_ed25519/.test(base) ||
    /^credentials/.test(base) ||
    base === ".npmrc"
  )
}

function inside(root, p) {
  const abs = path.resolve(root, p)
  const r = path.relative(root, abs)
  if (!r || r === ".." || r.startsWith(".." + path.sep) || path.isAbsolute(r)) return null
  return abs
}

function fsyncDir(dir) {
  try {
    const fd = openSync(dir, "r")
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Windows не открывает каталог как файл — best-effort
  }
}

function fileEntry(repoRoot, entry, indexMap, budget) {
  const abs = inside(repoRoot, entry.p)
  if (!abs) return null
  const out = { p: entry.p, s: entry.code }
  if (entry.o) out.o = entry.o
  const secret = isSecretPath(entry.p)
  const i = indexMap.get(entry.p)
  const deleted = entry.code.includes("D")

  if (deleted) {
    out.h = "deleted"
    out.i = i || "deleted"
    out.z = 0
    return out
  }

  let st
  try {
    st = lstatSync(abs)
  } catch {
    out.h = "deleted"
    out.i = i || null
    out.z = 0
    return out
  }

  if (secret) {
    out.h = "redacted"
    out.i = "redacted"
    out.z = st.size
    out.m = st.mtimeMs
    out.approx = CHECKPOINT_APPROX
    return out
  }

  out.i = entry.code === "??" ? null : i || null
  out.z = st.size

  if (st.isSymbolicLink()) {
    try {
      out.h = hash16(Buffer.from(readlinkSync(abs), "utf8"))
    } catch {
      out.h = "unreadable"
    }
    return out
  }

  if (!st.isFile()) {
    out.h = "unreadable"
    return out
  }

  if (st.size > CHECKPOINT_LIMITS.maxFileBytes || st.size > budget.left) {
    out.h = null
    out.m = st.mtimeMs
    out.approx = CHECKPOINT_APPROX
    return out
  }

  try {
    const buf = readFileSync(abs)
    budget.left -= buf.length
    out.h = hash16(buf)
    out.z = buf.length
    return out
  } catch {
    out.h = "unreadable"
    out.approx = CHECKPOINT_APPROX
    out.m = st.mtimeMs
    return out
  }
}

/**
 * Снимок рабочего дерева для checkpoint. Git опционален: без него хешируются только
 * переданные fallbackPaths (пути из прошлой точки).
 */
export function collectSnapshot(root, fallbackPaths = [], io = {}) {
  const git = io.runGit || runGit
  const top = git(root, ["rev-parse", "--show-toplevel"])
  const available = top.ok && String(top.out || "").trim().length > 0
  const collectedAt = nowIsoMs()

  if (!available) {
    const budget = { left: CHECKPOINT_LIMITS.maxReadBytes }
    const files = []
    const seen = new Set()
    for (const p of Array.isArray(fallbackPaths) ? fallbackPaths : []) {
      if (!p || seen.has(p) || isProtocolPath(p)) continue
      seen.add(p)
      const e = fileEntry(root, { code: "--", p }, new Map(), budget)
      if (e) files.push(e)
    }
    return {
      available: false,
      branch: null,
      head: null,
      headShort: null,
      headSubject: null,
      hashAlgo: "sha256-16",
      dirtyCount: files.length,
      truncated: false,
      files: files.slice(0, CHECKPOINT_LIMITS.maxFiles),
      collectedAt,
    }
  }

  const repoRoot = String(top.out).trim()
  const head = git(repoRoot, ["rev-parse", "HEAD"])
  const headShort = git(repoRoot, ["rev-parse", "--short", "HEAD"])
  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (!head.ok || !headShort.ok || !branch.ok) {
    return {
      available: false,
      branch: null,
      head: null,
      headShort: null,
      headSubject: null,
      hashAlgo: "sha256-16",
      dirtyCount: 0,
      truncated: false,
      files: [],
      collectedAt,
    }
  }

  const status = git(repoRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { buffer: true })
  if (!status.ok) {
    return {
      available: false,
      branch: null,
      head: null,
      headShort: null,
      headSubject: null,
      hashAlgo: "sha256-16",
      dirtyCount: 0,
      truncated: false,
      files: [],
      collectedAt,
    }
  }

  const subject = git(repoRoot, ["log", "-1", "--pretty=%s"])
  const all = parseGitStatus(status.out).filter((e) => !isProtocolPath(e.p))
  all.sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0))
  const total = all.length
  const entries = all.slice(0, CHECKPOINT_LIMITS.maxFiles)

  let indexMap = new Map()
  if (entries.length) {
    const listed = git(repoRoot, ["ls-files", "-s", "-z", "--", ...entries.map((e) => e.p)], { buffer: true })
    if (listed.ok) indexMap = parseLsFiles(listed.out)
  }

  const budget = { left: CHECKPOINT_LIMITS.maxReadBytes }
  const files = []
  for (const e of entries) {
    const item = fileEntry(repoRoot, e, indexMap, budget)
    if (item) files.push(item)
  }

  return {
    available: true,
    branch: String(branch.out).trim(),
    head: String(head.out).trim(),
    headShort: String(headShort.out).trim(),
    headSubject: subject.ok ? String(subject.out).trim() : null,
    hashAlgo: "sha256-16",
    dirtyCount: total,
    truncated: total > CHECKPOINT_LIMITS.maxFiles,
    files,
    collectedAt,
  }
}

/**
 * Сравнение снимков. `unknown` — точное сравнение невозможно (approx-файл с теми же
 * z/m); он НЕ входит в hasChanges и не даёт права утверждать «изменено».
 */
export function diffSnapshot(cp, now) {
  const result = {
    hasChanges: false,
    added: [],
    removed: [],
    changed: [],
    stagedChanged: [],
    restaged: [],
    approxChanged: [],
    unknown: [],
    headMoved: false,
    branchChanged: false,
    truncated: Boolean(now && now.truncated),
    available: Boolean(now && now.available),
  }
  if (!cp) {
    result.hasChanges = Boolean(now && now.dirtyCount > 0)
    result.added = now && Array.isArray(now.files) ? now.files.map((f) => f.p) : []
    return result
  }
  if (cp.head && now && now.head && cp.head !== now.head) result.headMoved = true
  if (cp.branch && now && now.branch && cp.branch !== now.branch) result.branchChanged = true

  const oldMap = new Map((cp.files || []).map((f) => [f.p, f]))
  const newMap = new Map(((now && now.files) || []).map((f) => [f.p, f]))
  const keys = new Set([...oldMap.keys(), ...newMap.keys()])
  for (const p of keys) {
    const a = oldMap.get(p)
    const b = newMap.get(p)
    if (!a) {
      result.added.push(p)
      continue
    }
    if (!b) {
      result.removed.push(p)
      continue
    }
    const approx = a.approx || b.approx || a.h === null || b.h === null || a.h === "redacted" || b.h === "redacted"
    if (approx) {
      if (a.z !== b.z || a.m !== b.m) result.approxChanged.push(p)
      else result.unknown.push(p)
      continue
    }
    if (a.h !== b.h) result.changed.push(p)
    else if (a.i !== b.i) result.stagedChanged.push(p)
    else if (a.s !== b.s) result.restaged.push(p)
  }
  result.truncated = Boolean((cp && cp.truncated) || (now && now.truncated))
  result.hasChanges = Boolean(
    result.headMoved ||
      result.branchChanged ||
      result.added.length ||
      result.removed.length ||
      result.changed.length ||
      result.stagedChanged.length ||
      result.restaged.length ||
      result.approxChanged.length,
  )
  return result
}

/** Временный файл + fsync + link: final либо отсутствует, либо полон. */
export function publishNew(root, task, checkpoint, io = {}) {
  const dir = rel(root, path.join(CHECKPOINT_DIR, String(task)))
  mkdirSync(dir, { recursive: true })
  const link = io.linkSync || linkSync
  const rename = io.renameSync || renameSync
  const exists = io.existsSync || existsSync
  const now = io.now || new Date()
  const random = io.randomSuffix || (() => randomBytes(4).toString("hex"))
  const allowUnsafe = io.allowUnsafe !== undefined ? io.allowUnsafe : CHECKPOINT_ALLOW_UNSAFE()
  let cp = { ...checkpoint }
  if (!cp.id) cp.id = makeCheckpointId(now, random())

  for (let attempt = 0; attempt < 3; attempt++) {
    const final = rel(root, path.join(CHECKPOINT_DIR, String(task), `${cp.id}.json`))
    const tmp = path.join(dir, `.${cp.id}.${process.pid}.${random()}.tmp`)
    let fd
    try {
      fd = openSync(tmp, "wx")
      writeSync(fd, Buffer.from(JSON.stringify(cp, null, 2) + "\n", "utf8"))
      fsyncSync(fd)
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
      try {
        unlinkSync(tmp)
      } catch {}
      throw err
    }
    try {
      closeSync(fd)
    } catch {}

    try {
      link(tmp, final)
      try {
        unlinkSync(tmp)
      } catch {}
      fsyncDir(dir)
      return { checkpoint: cp, path: final, unsafe: false }
    } catch (err) {
      const unsupported = ["ENOSYS", "EXDEV", "EOPNOTSUPP", "ENOTSUP"].includes(err.code)
      if (unsupported && allowUnsafe) {
        return unsafePublish(root, task, cp, tmp, rename, exists, random, dir)
      }
      try {
        unlinkSync(tmp)
      } catch {}
      // Новый id нужен только при коллизии имени.
      if (err.code === "EEXIST") {
        cp = { ...cp, id: makeCheckpointId(now, random()) }
        continue
      }
      if (unsupported) {
        throw new ProtocolError(
          `${CHECKPOINT_FS_NO_HARDLINK}: файловая система не поддерживает создание hard links ` +
            `(${err.code}). Перенесите проект на файловую систему с поддержкой hard links ` +
            `или явно включите CHECKPOINT_ALLOW_UNSAFE_RENAME=1 (без гарантии атомарности).`,
        )
      }
      if (err.code === "EPERM" || err.code === "EBUSY") {
        if (attempt < 2) {
          sleepMs(LOCK_STEP_MS)
          continue // тот же id: ошибка не связана с коллизией имени
        }
        throw new ProtocolError(
          `не удалось опубликовать checkpoint после 3 попыток (${err.code}); ` +
            `unsafe fallback не используется — повторите команду.`,
        )
      }
      throw err
    }
  }
  throw new ProtocolError("не удалось подобрать уникальное имя checkpoint (3 попытки)")
}

function unsafePublish(root, task, cp, tmp, rename, exists, random, dir) {
  // Opt-in только по явному CHECKPOINT_ALLOW_UNSAFE_RENAME=1. По возможности не
  // перезаписываем существующий final: при коллизии берём новый id.
  for (let i = 0; i < 3; i++) {
    const final = rel(root, path.join(CHECKPOINT_DIR, String(task), `${cp.id}.json`))
    if (!exists(final)) {
      try {
        rename(tmp, final)
        fsyncDir(dir)
        return { checkpoint: cp, path: final, unsafe: true }
      } catch (err) {
        try {
          unlinkSync(tmp)
        } catch {}
        throw err
      }
    }
    cp = { ...cp, id: makeCheckpointId(new Date(), random()) }
    // temp уже содержит старый id: переписываем, иначе final будет с чужим id.
    try {
      writeFileSync(tmp, JSON.stringify(cp, null, 2) + "\n", "utf8")
    } catch (err) {
      try {
        unlinkSync(tmp)
      } catch {}
      throw err
    }
  }
  try {
    unlinkSync(tmp)
  } catch {}
  throw new ProtocolError("unsafe rename: не удалось подобрать свободное имя final")
}

/** Валидация схемы. Возвращает {ok, errors, legacyFinal}; не бросает. */
export function validateCheckpoint(cp, { task = null } = {}) {
  const errors = []
  const bad = (m) => errors.push(m)
  if (!cp || typeof cp !== "object" || Array.isArray(cp)) return { ok: false, errors: ["checkpoint: не объект"], legacyFinal: false }
  if (cp.schema !== CHECKPOINT_SCHEMA) bad("schema должен быть 1")
  if (!Number.isInteger(cp.task) || cp.task < 1) bad("task: целое > 0")
  if (task !== null && cp.task !== task) bad(`task ${cp.task} не совпадает с каталогом ${task}`)
  if (typeof cp.id !== "string" || !/^\d{8}T\d{9}-[0-9a-f]{8}$/.test(cp.id)) bad("id: неверный формат")
  if (typeof cp.createdAt !== "string" || Number.isNaN(Date.parse(cp.createdAt))) bad("createdAt: неверная дата")
  if (typeof cp.engine !== "string" || !cp.engine) bad("engine: пусто")
  if (typeof cp.owner !== "string" || !cp.owner) bad("owner: пусто")
  if (cp.session != null && typeof cp.session !== "string") bad("session: не строка")
  if (!["in_progress", "blocked", "handoff", "final"].includes(cp.status)) bad("status: неверный")
  const final = cp.status === "final"
  if (!final && (typeof cp.next !== "string" || !cp.next.trim())) bad("next: обязателен")
  if (typeof cp.next === "string" && cp.next.length > CHECKPOINT_LIMITS.next) bad("next: > 400 символов")
  for (const k of ["done", "checked", "started", "left"]) {
    if (cp[k] != null && (typeof cp[k] !== "string" || cp[k].length > CHECKPOINT_LIMITS.field)) bad(`${k}: > 600 символов`)
  }
  if (!Array.isArray(cp.problems) || cp.problems.length > CHECKPOINT_LIMITS.problems) bad("problems: > 10")
  for (const p of cp.problems || []) {
    if (!p || typeof p.text !== "string" || !p.text || p.text.length > CHECKPOINT_LIMITS.problem) bad("problems[].text: пусто или > 300")
    if (p && p.task != null && !Number.isInteger(p.task)) bad("problems[].task: не целое")
  }
  if (!cp.git || typeof cp.git !== "object") bad("git: обязателен")
  else {
    if (typeof cp.git.available !== "boolean") bad("git.available: не bool")
    if (!Array.isArray(cp.git.files) || cp.git.files.length > CHECKPOINT_LIMITS.maxFiles) bad("git.files: > 50")
    for (const f of cp.git.files || []) {
      if (!f || typeof f.p !== "string" || !f.p) bad("git.files[].p: пусто")
      if (typeof f.s !== "string" || f.s.length !== 2) bad("git.files[].s: не XY")
      if (typeof f.z !== "number" || f.z < 0) bad("git.files[].z: не число")
      const exact = typeof f.h === "string" && f.h !== "redacted" && f.h !== "deleted" && f.h !== "unreadable"
      if (!exact && f.h !== null && !["redacted", "deleted", "unreadable"].includes(f.h)) bad("git.files[].h: неверное")
      if (exact && !/^[0-9a-f]{16}$/.test(f.h)) bad("git.files[].h: не 16 hex")
      if (f.i != null && !["redacted", "deleted"].includes(f.i) && !/^[0-9a-f]{16}$/.test(f.i)) bad("git.files[].i: не 16 hex")
      if ((f.h === null || f.h === "redacted") && f.approx !== CHECKPOINT_APPROX) bad("git.files[].approx: обязателен")
      if (f.approx != null && f.approx !== CHECKPOINT_APPROX) bad("git.files[].approx: неверное")
      if (f.i != null && typeof f.i !== "string") bad("git.files[].i: неверное")
      if (f.o != null && typeof f.o !== "string") bad("git.files[].o: неверное")
      if (f.m != null && typeof f.m !== "number") bad("git.files[].m: неверное")
    }
  }
  let legacyFinal = false
  if (final) {
    if (!cp.finish || typeof cp.finish !== "object") legacyFinal = true
    else {
      for (const k of ["tasksBefore", "tasksAfter", "stateBefore", "stateAfter"]) {
        if (typeof cp.finish[k] !== "string" || !/^[0-9a-f]{64}$/.test(cp.finish[k])) bad(`finish.${k}: не 64 hex`)
      }
    }
  } else if (cp.finish) bad("finish: только у final")
  return { ok: errors.length === 0, errors, legacyFinal }
}

export function checkpointPath(root, task, id) {
  return rel(root, path.join(CHECKPOINT_DIR, String(task), `${id}.json`))
}

export function listTaskCheckpoints(root, task) {
  const dir = rel(root, path.join(CHECKPOINT_DIR, String(task)))
  if (!existsSync(dir)) return { valid: [], invalid: [] }
  const valid = []
  const invalid = []
  for (const name of readdirSync(dir)) {
    if (!CHECKPOINT_FILE_RE.test(name)) continue
    const file = path.join(dir, name)
    let cp
    try {
      cp = JSON.parse(readFileSync(file, "utf8"))
    } catch (err) {
      invalid.push({ file: name, error: "битый JSON" })
      continue
    }
    const id = name.slice(0, -5)
    const v = validateCheckpoint(cp, { task })
    if (v.ok && cp.id === id) valid.push({ ...cp, file: name })
    else invalid.push({ file: name, error: v.errors.join("; ") || "id не совпадает с именем" })
  }
  valid.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  return { valid, invalid }
}

export function latestCheckpoint(root, task) {
  return listTaskCheckpoints(root, task).valid[0] || null
}

function cleanField(value, max, name) {
  const s = String(value ?? "").replace(/\r?\n/g, " ").trim()
  if (s.length > max) throw new ProtocolError(`${name}: максимум ${max} символов (получено ${s.length})`)
  return s
}

function parseCheckpointArgs(rest) {
  const args = [...rest]
  let task = null
  let status = "in_progress"
  let next = null
  let done = null
  let checked = null
  let started = null
  let left = null
  const problems = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^\d+$/.test(a) && task === null) {
      task = Number(a)
      continue
    }
    const val = () => {
      if (i + 1 >= args.length) throw new ProtocolError(`флаг ${a} требует значения`)
      return args[++i]
    }
    if (a === "--next") next = val()
    else if (a === "--done") done = val()
    else if (a === "--checked") checked = val()
    else if (a === "--started") started = val()
    else if (a === "--left") left = val()
    else if (a === "--status") status = val()
    else if (a === "--problem") problems.push({ text: val(), task: null })
    else if (a === "--problem-task") {
      if (!problems.length) throw new ProtocolError("--problem-task без предшествующего --problem")
      const n = Number(val())
      if (!Number.isInteger(n) || n < 1) throw new ProtocolError("--problem-task: нужен номер задачи")
      problems[problems.length - 1].task = n
    } else throw new ProtocolError(`неизвестный флаг checkpoint: ${a}`)
  }
  return { task, status, next, done, checked, started, left, problems }
}

function cmdCheckpointList(root) {
  const tasks = parseTasks(readText(rel(root, "workflow/TASKS.md"))).filter((t) => !isClosedTask(t.statusWord))
  const lines = ["КОНТРОЛЬНЫЕ ТОЧКИ (workflow/checkpoints)"]
  let found = 0
  for (const t of tasks) {
    const cp = latestCheckpoint(root, t.num)
    if (!cp) continue
    found++
    lines.push(`- №${t.num} · ${fmtClock(cp.createdAt)} · ${cp.status} · ${cp.file}`)
  }
  if (!found) lines.push("- нет (у открытых задач контрольных точек нет)")
  return { code: 0, text: lines.join("\n") }
}

function createCheckpoint(root, opts) {
  if (!opts.task) throw new ProtocolError("укажите номер задачи: protocol checkpoint 7 --next \"…\"")
  return withLock(root, () => {
    const md = readText(rel(root, "workflow/TASKS.md"))
    const task = parseTasks(md).find((t) => t.num === opts.task)
    if (!task) throw new ProtocolError(`задачи №${opts.task} нет в workflow/TASKS.md`)
    if (isClosedTask(task.statusWord)) throw new ProtocolError(`задача №${opts.task} уже закрыта`)
    if (!["in_progress", "blocked", "handoff"].includes(opts.status)) {
      throw new ProtocolError(`--status: допустимо in_progress | blocked | handoff (final ставит только finish)`)
    }
    if (!opts.next || !String(opts.next).trim()) throw new ProtocolError("--next обязателен")
    const next = cleanField(opts.next, CHECKPOINT_LIMITS.next, "--next")
    const problems = opts.problems.map((p) => ({
      text: cleanField(p.text, CHECKPOINT_LIMITS.problem, "--problem"),
      task: p.task,
    }))
    if (problems.length > CHECKPOINT_LIMITS.problems) throw new ProtocolError(`--problem: максимум ${CHECKPOINT_LIMITS.problems}`)
    const cp = {
      schema: CHECKPOINT_SCHEMA,
      id: makeCheckpointId(),
      task: opts.task,
      createdAt: nowIsoMs(),
      engine: ENGINE_VERSION,
      owner: cleanField(opts.as || process.env.PROTOCOL_OWNER || "agent", CHECKPOINT_LIMITS.owner, "owner"),
      session: opts.session || process.env.PROTOCOL_SESSION
        ? cleanField(opts.session || process.env.PROTOCOL_SESSION, CHECKPOINT_LIMITS.session, "session")
        : undefined,
      status: opts.status,
      done: opts.done == null ? undefined : cleanField(opts.done, CHECKPOINT_LIMITS.field, "--done"),
      checked: opts.checked == null ? undefined : cleanField(opts.checked, CHECKPOINT_LIMITS.field, "--checked"),
      started: opts.started == null ? undefined : cleanField(opts.started, CHECKPOINT_LIMITS.field, "--started"),
      left: opts.left == null ? undefined : cleanField(opts.left, CHECKPOINT_LIMITS.field, "--left"),
      next,
      problems,
      git: collectSnapshot(root),
    }
    for (const k of Object.keys(cp)) if (cp[k] === undefined) delete cp[k]
    const v = validateCheckpoint(cp, { task: opts.task })
    if (!v.ok) throw new ProtocolError(`checkpoint не прошёл валидацию:\n${v.errors.join("\n")}`)
    const published = publishNew(root, opts.task, cp)
    const g = published.checkpoint.git
    const gitLine = g.available
      ? `Git: ${g.branch} @ ${g.headShort}, грязных файлов ${g.dirtyCount}${g.truncated ? " (список обрезан)" : ""}`
      : "Git: недоступен (снимок без Git)"
    const gitFiles = (g.files || []).map((f) => {
      const old = f.o ? ` ← ${displayPath(f.o)}` : ""
      return `- ${f.s} ${displayPath(f.p)}${old} · h=${f.h === null ? "null" : f.h}${f.i != null ? " · i=" + f.i : ""}${f.approx ? " · approx=" + f.approx : ""}`
    })
    return {
      code: 0,
      text: [
        `Контрольная точка создана: ${path.relative(root, published.path).replace(/\\/g, "/")}`,
        `id: ${published.checkpoint.id}`,
        gitLine,
        ...gitFiles,
        published.unsafe ? "ВНИМАНИЕ: unsafe rename (CHECKPOINT_ALLOW_UNSAFE_RENAME=1); гарантии атомарности нет." : "",
        "Правило: LOG/STATUS — в конце задачи; checkpoint — только при значимом прогрессе.",
      ]
        .filter(Boolean)
        .join("\n"),
    }
  })
}

function cmdCheckpoint(root, rest, opts = {}) {
  const parsed = parseCheckpointArgs(rest)
  if (!parsed.task) {
    if (rest.length) throw new ProtocolError("укажите номер задачи: protocol checkpoint 7 --next \"…\"")
    return cmdCheckpointList(root)
  }
  return createCheckpoint(root, { ...parsed, as: opts.as, session: opts.session })
}

/* --------------------------------------------------------------- recovery */

export const RECOVERY_DIR = "workflow/recovery"
export const RECOVERY_SCHEMA = 1
export const RECOVERY_ACTIONS = ["continue", "leave", "cancel", "completed_early"]
export const RECOVERY_STATUSES = ["active", "consumed", "applied", "refused"]

export function recoveryDir(root) {
  return rel(root, RECOVERY_DIR)
}

export function recoveryPath(root, task) {
  return rel(root, path.join(RECOVERY_DIR, `${task}.json`))
}

/**
 * Решение пользователя. Отсутствие файла — null; повреждение — запись с invalid:true.
 * Повреждённое решение НЕ даёт права на работу (fail-closed).
 */
export function readRecovery(root, task) {
  const p = recoveryPath(root, task)
  if (!existsSync(p)) return null
  let data
  try {
    data = JSON.parse(readFileSync(p, "utf8"))
  } catch {
    return { task, action: null, status: null, invalid: true, error: "битый JSON", file: p }
  }
  const bad = (error) => ({
    task,
    ...(data && typeof data === "object" && !Array.isArray(data) ? data : {}),
    invalid: true,
    error,
    file: p,
  })
  if (!data || typeof data !== "object" || Array.isArray(data)) return bad("решение не объект")
  if (data.schema !== RECOVERY_SCHEMA) return bad("schema должен быть 1")
  if (!Number.isInteger(data.task) || data.task !== task) return bad("task не совпадает с файлом")
  if (!RECOVERY_ACTIONS.includes(data.action)) return bad("action: неверное значение")
  if (!RECOVERY_STATUSES.includes(data.status)) return bad("status: неверное значение")
  return { ...data, invalid: false }
}

export function listRecovery(root) {
  const dir = recoveryDir(root)
  if (!existsSync(dir)) return []
  const out = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue
    const n = Number(file.slice(0, -5))
    if (!Number.isInteger(n) || n < 1) continue
    out.push(readRecovery(root, n))
  }
  return out.sort((a, b) => a.task - b.task)
}

/** Атомарная запись; вызывается только под withLock. */
export function writeRecovery(root, task, data) {
  const rec = {
    schema: RECOVERY_SCHEMA,
    task,
    action: data.action,
    status: data.status,
    decidedAt: data.decidedAt || nowIso(),
    checkpointId: data.checkpointId || null,
    note: cleanField(data.note || "", 600, "note"),
    cancel: data.cancel || null,
    completedEarly: data.completedEarly || null,
    owner: data.owner || null,
  }
  writeJson(recoveryPath(root, task), rec)
  return rec
}

/**
 * Состояние задачи: none / needs_decision / left / claimed_working.
 * Continue не живёт в active; разрешение действует, пока задача у того же владельца.
 * Новые checkpoint разрешение не отзывают. Активный захват сам по себе не требует решения.
 */
export function recoveryState(root, task, now = Date.now()) {
  const row = parseTasks(readText(rel(root, "workflow/TASKS.md"))).find((t) => t.num === task)
  if (!row || isClosedTask(row.statusWord)) return "none"
  const rec = readRecovery(root, task)
  if (rec && rec.invalid) return "needs_decision"
  if (rec && rec.action === "completed_early") return "none"
  if (rec && rec.action === "leave" && rec.status === "active") return "left"
  const points = listTaskCheckpoints(root, task)
  const cp = points.valid[0] || null
  const claim = listClaims(root, now).find((c) => c.task === task && c.active)
  if (rec && rec.action === "continue" && rec.status === "consumed") {
    // Право на работу живёт, пока захват у того же владельца. Потеря или смена
    // владельца требует нового явного решения — иначе состояние выглядело как none.
    if (!claim || (rec.owner && rec.owner !== claim.owner)) return "needs_decision"
    return "claimed_working"
  }
  if (points.invalid.length || cp) return "needs_decision"
  return "none"
}

/** Все открытые задачи, которые требуют решения или уже имеют решение. */
export function detectRecovery(root, now = Date.now()) {
  const tasks = parseTasks(readText(rel(root, "workflow/TASKS.md"))).filter((t) => !isClosedTask(t.statusWord))
  const out = []
  for (const t of tasks) {
    const state = recoveryState(root, t.num, now)
    if (state !== "none") out.push({ task: t.num, state, title: t.title, statusWord: t.statusWord })
  }
  return out.sort((a, b) => a.task - b.task)
}

/** Гейт применяется только к задачам, у которых есть точка или решение (Stage 1 — без изменений). */
function hasRecoveryContext(root, task) {
  const rec = readRecovery(root, task)
  const points = listTaskCheckpoints(root, task)
  return Boolean(rec || points.valid.length || points.invalid.length)
}

export function assertDecisionForWork(root, task, now = Date.now()) {
  const state = recoveryState(root, task, now)
  if (state === "needs_decision") {
    throw new ProtocolError(
      `задача №${task}: ТРЕБУЕТСЯ РЕШЕНИЕ — recover ${task} --details. Продолжение без решения запрещено`,
      2,
    )
  }
  if (state === "left") {
    throw new ProtocolError(
      `задача №${task}: отложена через recover ${task} --leave. Для продолжения нужно новое решение: recover ${task} --continue`,
      2,
    )
  }
}

function recoveryBlock(root, limit = 5) {
  const items = detectRecovery(root)
  const lines = ["ВОССТАНОВЛЕНИЕ (решение пользователя)"]
  if (!items.length) {
    lines.push("- нет")
    return lines
  }
  for (const it of items.slice(0, limit)) {
    if (it.state === "needs_decision") lines.push(`- №${it.task}: ТРЕБУЕТСЯ РЕШЕНИЕ — recover ${it.task} --details`)
    else if (it.state === "left") lines.push(`- №${it.task}: ОТЛОЖЕНА — recover ${it.task} --details`)
    else lines.push(`- №${it.task}: в работе после Continue — recover ${it.task} --details`)
  }
  if (items.length > limit) lines.push(`- … и ещё ${items.length - limit}: recover <N> --details`)
  lines.push("Отчёт не продолжает работу; решение принимает пользователь.")
  return lines
}

/* ----------------------------------------------------------- safe cancel */

function cancelText(task, plan, applied) {
  const lines = [`ОТМЕНА №${task}${applied ? " — ВЫПОЛНЕНА" : " — ПЛАН (ничего не изменено)"}`]
  if (plan.ok) {
    lines.push("Статус: SAFE")
    lines.push(`- восстановить tracked (git restore --worktree): ${plan.tracked.map((x) => x.p).join(", ") || "нет"}`)
    lines.push(`- восстановить удалённые (по точному baseline): ${(plan.restored || []).map((x) => x.p).join(", ") || "нет"}`)
    lines.push(`- удалить untracked (только точные пути): ${plan.untracked.map((x) => x.p).join(", ") || "нет"}`)
    lines.push("TASKS/state/LOG/коммиты и checkpoint не трогаются.")
    if (!applied) lines.push(`Применить: recover ${task} --cancel --apply${plan.untracked.length ? " " + plan.untracked.map((x) => `--confirm-untracked "${x.p}"`).join(" ") : ""}`)
  } else {
    lines.push("Статус: REFUSED — изменения не вносятся")
    for (const r of plan.reasons) lines.push(`- ${r}`)
  }
  return lines.join("\n")
}

/**
 * План безопасной отмены: только то, что можно откатить точными действиями.
 * staged / dirty-at-checkpoint / HEAD/branch mismatch / чужие захваты и сессии — отказ.
 */
export function cancelPlan(root, task, confirms = [], now = Date.now()) {
  const md = readText(rel(root, "workflow/TASKS.md"))
  const row = parseTasks(md).find((t) => t.num === task)
  if (!row) throw new ProtocolError(`задачи №${task} нет в workflow/TASKS.md`)
  if (isClosedTask(row.statusWord)) throw new ProtocolError(`задача №${task} уже закрыта`)
  const reasons = []
  const points = listTaskCheckpoints(root, task)
  if (!points.valid.length) {
    reasons.push("нет валидной контрольной точки — нечего откатывать")
    return { ok: false, reasons, tracked: [], untracked: [], restored: [], confirms: [...confirms] }
  }
  const cp = points.valid[0]
  const snap = collectSnapshot(root)
  const diff = cp.git ? diffSnapshot(cp.git, snap) : null
  if (!cp.git || !cp.git.available || !diff) reasons.push("checkpoint без Git-снимка — отмена небезопасна")
  if (diff && (diff.headMoved || diff.branchChanged)) reasons.push("HEAD или ветка изменились с момента checkpoint")
  for (const f of cp.git && Array.isArray(cp.git.files) ? cp.git.files : []) {
    if (f.approx || f.h === null || f.h === "redacted" || f.h === "unreadable") {
      reasons.push(`dirty-at-checkpoint (нет точного baseline): ${f.p}`)
    }
  }
  const others = listClaims(root, now).filter((c) => c.active && c.task !== task)
  if (others.length) reasons.push(`активные захваты других задач: ${others.map((c) => "№" + c.task).join(", ")}`)
  // Текущий чат не должен блокировать собственную отмену heartbeat-ом своей сессии.
  // В принятой модели один чат; несколько живых сессий — неоднозначность → отказ.
  const sessions = listSessions(root, now)
  const current = process.env.PROTOCOL_SESSION
  // Без явного sessionID единственную живую сессию считаем текущим чатом.
  const otherSessions = current ? sessions.filter((s) => s.sessionID !== current) : sessions.length === 1 ? [] : sessions
  if (otherSessions.length) {
    reasons.push(
      current
        ? `активные сессии OpenCode, кроме текущей: ${otherSessions.map((s) => s.sessionID).join(", ")}`
        : "несколько активных сессий OpenCode — неясно, какая из них текущая",
    )
  }

  if (diff) {
    for (const p of [...diff.stagedChanged, ...diff.restaged]) reasons.push(`staged в checkpoint — отмена не поддерживается: ${p}`)
    for (const p of [...diff.unknown, ...diff.approxChanged]) reasons.push(`нет точного сравнения: ${p}`)
  }

  const nowMap = new Map((snap.files || []).map((f) => [f.p, f]))
  const cpMap = new Map(((cp.git && cp.git.files) || []).map((f) => [f.p, f]))
  const tracked = []
  const untracked = []
  const restored = []
  const consider = (p) => {
    if (!p || isProtocolPath(p) || isSecretPath(p) || !inside(root, p)) {
      reasons.push(`путь вне проекта или служебный: ${p}`)
      return
    }
    if (cpMap.has(p)) {
      reasons.push(`файл уже был грязным в checkpoint: ${p}`)
      return
    }
    const e = nowMap.get(p)
    if (!e || e.h === null || e.approx || e.h === "unreadable" || e.h === "redacted") {
      reasons.push(`нет точного текущего снимка: ${p}`)
      return
    }
    const code = String(e.s || "")
    if (code !== "??" && /^[MADRCU]/.test(code)) {
      reasons.push(`staged в checkpoint — отмена не поддерживается: ${p}`)
      return
    }
    if (e.h === "deleted") {
      // Удалённый файл восстанавливаем только из точного индексного хеша.
      if (e.i && /^[0-9a-f]{16}$/.test(e.i) && !cpMap.has(p)) {
        restored.push({ p, h: e.i, i: e.i, s: e.s })
      } else {
        reasons.push(`нет точного baseline для удалённого файла: ${p}`)
      }
      return
    }
    const item = { p, h: e.h, z: e.z, i: e.i, s: e.s, m: e.m }
    if (String(e.s || "").includes("?")) {
      if (!confirms.includes(p)) reasons.push(`untracked ${p}: нужно --confirm-untracked "${p}"`)
      else untracked.push(item)
    } else {
      tracked.push(item)
    }
  }
  if (diff) {
    for (const p of [...diff.changed, ...diff.added]) consider(p)
    // Файл, который был в точке и исчез: если восстановить нечем, отмена неполная → отказ.
    for (const p of diff.removed) {
      if (!p || isProtocolPath(p) || isSecretPath(p) || !inside(root, p)) {
        reasons.push(`путь вне проекта или служебный: ${p}`)
      } else {
        reasons.push(`удалённый файл без достоверного baseline: ${p}`)
      }
    }
  }
  if (!tracked.length && !untracked.length && !restored.length && !reasons.length) {
    reasons.push("нет изменений после checkpoint — отменять нечего")
  }
  return { ok: reasons.length === 0, reasons, tracked, untracked, restored, confirms: [...confirms], cp }
}

/** Повторная проверка + применение. Любая неопределённость → code 3, ноль изменений. */
export function applyCancel(root, task, plan, opts = {}) {
  const extra = Array.isArray(opts.confirm) ? opts.confirm : []
  const confirms = [...(plan.confirms || []), ...extra]
  return withLock(root, () => {
    const fresh = cancelPlan(root, task, confirms)
    if (!fresh.ok) return { code: 3, text: cancelText(task, fresh, false) }
    const expected = [...plan.tracked, ...plan.untracked, ...(plan.restored || [])]
    const actual = [...fresh.tracked, ...fresh.untracked, ...fresh.restored]
    const same =
      expected.length === actual.length &&
      actual.every((a) => {
        const b = expected.find((x) => x.p === a.p)
        return b && b.h === a.h && b.z === a.z && b.m === a.m && b.i === a.i
      })
    if (!same) {
      const drift = { ok: false, reasons: ["файлы изменились после плана отмены — повторите recover --cancel"], tracked: [], untracked: [] }
      return { code: 3, text: cancelText(task, drift, false) }
    }

    for (const item of fresh.restored) {
      const abs = inside(root, item.p)
      if (!abs || isProtocolPath(item.p) || isSecretPath(item.p) || !/^[0-9a-f]{16}$/.test(item.h)) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["ненадёжный baseline: " + item.p], tracked: [], untracked: [] }, false) }
      }
      // Перед изменением ещё раз проверяем, что файл действительно отсутствует.
      if (existsSync(abs)) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["файл появился после плана: " + item.p], tracked: [], untracked: [] }, false) }
      }
      const r = runGit(root, ["restore", "--worktree", "--", item.p])
      // Индексный хеш Git ≠ hash16() содержимого: сверяем с индексом и чистоту worktree.
      const clean = runGit(root, ["diff", "--quiet", "--", item.p])
      if (!r.ok || !existsSync(abs) || !clean.ok) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["восстановление не совпало с baseline: " + item.p], tracked: [], untracked: [] }, false) }
      }
    }

    for (const item of fresh.tracked) {
      const abs = inside(root, item.p)
      if (!abs || isProtocolPath(item.p) || isSecretPath(item.p)) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["ненадёжный путь: " + item.p], tracked: [], untracked: [] }, false) }
      }
      const r = runGit(root, ["restore", "--worktree", "--", item.p])
      if (!r.ok) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["git restore не удался: " + (r.stderr || item.p)], tracked: [], untracked: [] }, false) }
      }
    }

    for (const item of fresh.untracked) {
      if (!confirms.includes(item.p)) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["нет подтверждения: " + item.p], tracked: [], untracked: [] }, false) }
      }
      const abs = inside(root, item.p)
      if (!abs || isProtocolPath(item.p) || isSecretPath(item.p)) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["ненадёжный путь: " + item.p], tracked: [], untracked: [] }, false) }
      }
      let st
      try {
        st = lstatSync(abs)
      } catch {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["файл исчез: " + item.p], tracked: [], untracked: [] }, false) }
      }
      if (!st.isFile()) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["не обычный файл: " + item.p], tracked: [], untracked: [] }, false) }
      }
      const buf = readFileSync(abs)
      if (hash16(buf) !== item.h || buf.length !== item.z) {
        return { code: 3, text: cancelText(task, { ok: false, reasons: ["файл изменился после проверки: " + item.p], tracked: [], untracked: [] }, false) }
      }
      unlinkSync(abs)
    }

    writeRecovery(root, task, {
      action: "cancel",
      status: "applied",
      checkpointId: fresh.cp ? fresh.cp.id : null,
      note: "отмена применена",
      cancel: {
        tracked: fresh.tracked.map((x) => x.p),
        restored: fresh.restored.map((x) => x.p),
        untracked: fresh.untracked.map((x) => x.p),
      },
    })
    return { code: 0, text: cancelText(task, fresh, true) }
  })
}

/* ----------------------------------------------------------- recover CLI */

/** Чита-only отчёт: без записи, без запуска тестов, только сохранённые данные. */
export function recoveryDetails(root, task) {
  const md = readText(rel(root, "workflow/TASKS.md"))
  const row = parseTasks(md).find((t) => t.num === task)
  if (!row) throw new ProtocolError(`задачи №${task} нет в workflow/TASKS.md`)
  let state = recoveryState(root, task)
  const rec = readRecovery(root, task)
  const points = listTaskCheckpoints(root, task)
  const cp = points.valid[0] || null
  const activeClaim = listClaims(root).find((c) => c.task === task && c.active)
  const currentSession = process.env.PROTOCOL_SESSION
  if (activeClaim && currentSession && activeClaim.session && activeClaim.session !== currentSession) {
    state = "needs_decision" // захват другого чата: нужно явное решение пользователя
  }
  const lines = [
    `ВОССТАНОВЛЕНИЕ №${task}`,
    `Задача: ${clip(row.title, 150)} · ${row.statusWord}`,
    `Состояние: ${state}${rec && rec.invalid ? " (решение повреждено: " + rec.error + ")" : ""}`,
  ]
  if (activeClaim) {
    lines.push(`Захват: «${activeClaim.owner}», сессия ${activeClaim.session || "?"}, истекает ${fmtClock(activeClaim.expiresAt)}`)
    if (currentSession && activeClaim.session && activeClaim.session !== currentSession) {
      lines.push("Захват принадлежит другому чату — продолжение только по явному решению пользователя.")
    }
  }
  if (rec && !rec.invalid) {
    lines.push(`Решение: ${rec.action} / ${rec.status} (${rec.decidedAt || "?"})`)
    if (rec.note) lines.push(`  заметка: ${clip(rec.note, 300)}`)
  }
  if (points.invalid.length) lines.push(`Битых контрольных точек: ${points.invalid.length}`)
  if (!cp) {
    lines.push("Контрольной точки нет.")
  } else {
    lines.push(
      `ПОСЛЕДНЯЯ ТОЧКА: ${cp.file} · ${fmtClock(cp.createdAt)} · ${cp.status} · ${cp.id}`,
      `- next: ${clip(cp.next, 400)}`,
    )
    for (const k of ["done", "checked", "started", "left"]) {
      if (cp[k]) lines.push(`- ${k}: ${clip(cp[k], 600)}`)
    }
    if (cp.problems && cp.problems.length) {
      for (const p of cp.problems) lines.push(`- проблема: ${clip(p.text, 300)}${p.task ? " (задача №" + p.task + ")" : ""}`)
    }
    const snap = collectSnapshot(root)
    const d = diffSnapshot(cp.git, snap)
    lines.push("GIT-ДРЕЙФ")
    lines.push(`- Git: ${cp.git && cp.git.available ? `${cp.git.branch} @ ${cp.git.headShort}` : "недоступен"}`)
    if (d.headMoved) lines.push("- HEAD изменился")
    if (d.branchChanged) lines.push("- ветка изменилась")
    for (const [name, list] of [
      ["изменены", d.changed],
      ["добавлены", d.added],
      ["удалены", d.removed],
      ["staged", d.stagedChanged],
      ["переиндексированы", d.restaged],
      ["приблизительно", d.approxChanged],
      ["неизвестно", d.unknown],
    ]) {
      if (list.length) lines.push(`- ${name}: ${list.map(displayPath).join(", ")}`)
    }
    if (!d.hasChanges && !d.truncated) lines.push("- изменений после точки нет")
    if (d.truncated) lines.push("- список файлов обрезан")
    lines.push("ОТМЕНА")
    let cancelLines
    try {
      cancelLines = cancelText(task, cancelPlan(root, task, []), false).split("\n")
    } catch {
      cancelLines = ["ОТМЕНА №" + task + " — недоступна (задача закрыта)"]
    }
    lines.push(...cancelLines.map((x) => "  " + x))
  }

  const top = parseLog(readText(rel(root, "workflow/LOG.md")))[0]
  if (top) {
    lines.push("", `ПОСЛЕДНЯЯ ЗАПИСЬ LOG (${top.date}${top.time ? " " + top.time : ""}): ${clip(top.title, 200)}`)
    if (top.leftover) lines.push(`  Осталось: ${clip(top.leftover, 600)}`)
  }
  lines.push("", "ДЕЙСТВИЯ: recover " + task + " --continue (продолжить) | --leave (отложить) | --cancel (отменить) [--apply]")
  lines.push("Просмотр не продолжает работу и не запускает тесты; решение принимает пользователь.")
  return lines.join("\n")
}

function cmdRecover(root, rest, opts = {}) {
  const args = [...rest]
  if (!args.length || !/^\d+$/.test(args[0])) throw new ProtocolError("укажите номер задачи: protocol recover 7 --details")
  const task = Number(args.shift())
  let action = null
  let apply = false
  const confirm = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--details" || a === "--continue" || a === "--leave" || a === "--cancel" || a === "--complete-early") {
      const next = a.slice(2)
      if (action && action !== next) throw new ProtocolError("укажите только одно действие recover")
      action = next
    } else if (a === "--apply") {
      apply = true
    } else if (a === "--confirm-untracked") {
      const v = args[++i]
      if (!v) throw new ProtocolError("--confirm-untracked требует точный путь")
      confirm.push(v)
    } else {
      throw new ProtocolError(`неизвестный флаг recover: ${a}`)
    }
  }
  action = action || "details"
  if (action !== "cancel" && (apply || confirm.length)) {
    throw new ProtocolError("--apply и --confirm-untracked только с --cancel")
  }

  const checkOpen = () => {
    const row = parseTasks(readText(rel(root, "workflow/TASKS.md"))).find((t) => t.num === task)
    if (!row) throw new ProtocolError(`задачи №${task} нет в workflow/TASKS.md`)
    if (isClosedTask(row.statusWord)) throw new ProtocolError(`задача №${task} уже закрыта`)
    return row
  }

  if (action === "details") {
    return { code: 0, text: recoveryDetails(root, task) }
  }

  if (action === "continue") {
    return withLock(root, () => {
      checkOpen()
      const rec = readRecovery(root, task)
      if (rec && rec.invalid) throw new ProtocolError(`решение по задаче №${task} повреждено: ${rec.error}`, 2)
      const active = listClaims(root).find((c) => c.task === task && c.active)
      const nextOwner = opts.as || process.env.PROTOCOL_OWNER || "agent"
      const explicitOwner = Boolean(opts.as || process.env.PROTOCOL_OWNER)
      const explicitSession = Boolean(opts.session || process.env.PROTOCOL_SESSION)
      const transfer = active && explicitOwner && explicitSession && active.owner !== nextOwner
      if (active && !transfer) {
        throw new ProtocolError(
          `задача №${task}: уже есть активный захват и разрешение. ` +
            `Для передачи другому чату укажите --as <владелец> --session <id чата>`,
          2,
        )
      }
      const cp = latestCheckpoint(root, task)
      // Явный Continue в новом чате передаёт захват новому владельцу с его sessionID.
      const claimed = claimLocked(root, task, {
        force: Boolean(active),
        as: nextOwner,
        session: opts.session || process.env.PROTOCOL_SESSION,
        recoveryAuthorized: true,
      })
      if (claimed.code !== 0) return claimed
      writeRecovery(root, task, {
        action: "continue",
        status: "consumed",
        checkpointId: cp ? cp.id : null,
        owner: nextOwner,
        note: active
          ? "задача передана новому владельцу по явному решению пользователя"
          : "явное разрешение пользователя; действует, пока владелец задачи не сменился",
      })
      return {
        code: 0,
        text: [
          `Задача №${task}: разрешение пользователя получено и ПОТРЕБЛЕНО (запись consumed, активного разрешения на диске нет).`,
          claimed.text,
          "Работа этой командой не запускается.",
        ].join("\n"),
      }
    })
  }

  if (action === "leave") {
    return withLock(root, () => {
      checkOpen()
      const rec = readRecovery(root, task)
      if (rec && rec.invalid) throw new ProtocolError(`решение по задаче №${task} повреждено: ${rec.error}`, 2)
      const cp = latestCheckpoint(root, task)
      writeRecovery(root, task, {
        action: "leave",
        status: "active",
        checkpointId: cp ? cp.id : null,
        note: "отложено пользователем; без TTL",
      })
      return {
        code: 0,
        text: [
          `Задача №${task}: ОТЛОЖЕНА. Решение хранится в workflow/recovery/${task}.json без TTL.`,
          "TASKS/state/checkpoint не изменены; claim и finish заблокированы до нового решения.",
          "Снять решение: recover " + task + " --continue (явное разрешение) или --cancel --apply.",
        ].join("\n"),
      }
    })
  }

  if (action === "complete-early") return completeEarly(root, task)

  const plan = cancelPlan(root, task, confirm)
  if (!apply) return { code: 0, text: cancelText(task, plan, false) }
  return applyCancel(root, task, plan, { confirm })
}

/* ------------------------------------------------- completed_early (решение 5) */

/** Дописать запись ВВЕРХУ LOG, не переписывая историю. */
function prependLogEntry(root, title, lines) {
  const p = rel(root, "workflow/LOG.md")
  const md = readText(p)
  const d = new Date(nowIso())
  const stamp = `${fmtDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  const entry = [`## [${stamp}] — ${title}`, ...lines.map((x) => `- ${x}`), ""].join("\n") + "\n"
  const header = md.match(/^#[^\r\n]*\r?\n\r?\n/)
  writeText(p, header ? header[0] + entry + md.slice(header[0].length) : entry + md)
}

/**
 * «Завершить как есть»: отдельный закрытый статус без отметки о выполнении.
 * Повтор на уже завершённой досрочно задаче — успех без записей (идемпотентно).
 */
export function completeEarly(root, n) {
  if (!Number.isInteger(n)) throw new ProtocolError("укажите номер задачи: protocol recover 7 --complete-early")
  return withLock(root, () => {
    const md = readText(rel(root, "workflow/TASKS.md"))
    const task = parseTasks(md).find((t) => t.num === n)
    if (!task) throw new ProtocolError(`задачи №${n} нет в workflow/TASKS.md`)
    if (task.statusWord === TASK_STATUS_EARLY) {
      return { code: 0, text: `Задача №${n} уже завершена досрочно (${TASK_STATUS_EARLY}); TASKS/LOG/state не изменены.` }
    }
    if (task.statusWord === "ГОТОВА") throw new ProtocolError(`задача №${n} уже закрыта через finish`)

    const cp = latestCheckpoint(root, n)
    const done = cp && cp.done ? cp.done : ""
    const left = cp && cp.left ? cp.left : ""
    const next = cp && cp.next ? cp.next : ""

    saveTasks(root, md, task, `${TASK_STATUS_EARLY} (completed_early, ${today()})`)

    const claimPath = rel(root, `workflow/claims/${n}.json`)
    if (existsSync(claimPath)) unlinkSync(claimPath)

    const state = loadState(root)
    let stepInfo = null
    for (const [key, plan] of Object.entries(state.plans || {})) {
      const step = (plan.steps || []).find((s) => s.task === n)
      if (!step) continue
      if (!isStepClosed(step)) step.status = "completed_early"
      const openSteps = (plan.steps || []).filter((s) => !isStepClosed(s))
      if (!openSteps.length && plan.status !== "closed") {
        plan.status = "closed"
        plan.closed = today()
      }
      stepInfo = { key, plan, openSteps }
      break
    }
    if (stepInfo) {
      if (stepInfo.openSteps.length) {
        const s = stepInfo.openSteps[0]
        state.next = {
          kind: "step",
          task: s.task,
          plan: stepInfo.key,
          text: `Шаг ${s.id} плана «${stepInfo.plan.title}»: ${s.title}`,
          why: "следующий незакрытый шаг после досрочного завершения задачи",
        }
      } else {
        state.next = {
          kind: "decision",
          task: null,
          text: `План «${stepInfo.plan.title}» закрыт ${today()}. Выбрать следующий этап по project/roadmap.md`,
          why: "в плане не осталось незакрытых шагов",
        }
        if (state.stage && state.stage.plan === stepInfo.key) {
          state.stage.status = "closed"
          if (!state.stage.closed) state.stage.closed = today()
        }
      }
    } else if (state.next && state.next.task === n) {
      state.next = {
        kind: "decision",
        task: null,
        text: "Задача завершена досрочно. Определить следующий шаг: workflow/STATUS.md, project/roadmap.md",
        why: `задача №${n} завершена досрочно`,
      }
    }
    saveState(root, state)

    writeRecovery(root, n, {
      action: "completed_early",
      status: "applied",
      checkpointId: cp ? cp.id : null,
      note: "завершена досрочно по решению пользователя",
      completedEarly: { done, left, next, point: cp ? cp.file : null, decidedAt: nowIso() },
    })

    prependLogEntry(root, `Задача №${n} — завершена досрочно (completed_early)`, [
      `Решение пользователя: «Завершить как есть». Статус: ${TASK_STATUS_EARLY} (completed_early), не ГОТОВА.`,
      `Контрольная точка: ${cp ? cp.id + " (" + cp.file + ")" : "нет"}.`,
      "Сохранено дословно из точки БЕЗ новых отметок о выполнении: " +
        `done: ${done || "—"}; left: ${left || "—"}; next: ${next || "—"}.`,
      `Решение записано в workflow/recovery/${n}.json; агент НЕ запускался и дополнительную работу не выполнял.`,
    ])

    return {
      code: 0,
      text: [
        `Задача №${n}: ${TASK_STATUS_EARLY} (completed_early) — закрыта по решению пользователя.`,
        "TASKS не помечена как ГОТОВА; шаг плана — completed_early, а не done.",
        `Невыполненные пункты сохранены в workflow/recovery/${n}.json и в верхней записи workflow/LOG.md без фиктивного выполнения.`,
        "Агент не запускался; задача исключена из незавершённых.",
      ].join("\n"),
    }
  })
}

/* ---------------------------------------------------------------- рендер */

function stageLine(state) {
  const s = state.stage
  if (!s) return "Этап: не задан в workflow/state.json"
  const status = s.status === "closed" ? `ЗАКРЫТ${s.closed ? " " + s.closed : ""}` : "ОТКРЫТ"
  return `Этап ${s.id} «${s.title}» — ${status}`
}

function stagesLine(state) {
  if (!Array.isArray(state.stages) || !state.stages.length) return ""
  const done = state.stages.filter((s) => s.status === "done").map((s) => s.id)
  const open = state.stages.filter((s) => s.status !== "done").map((s) => s.id)
  const parts = []
  if (done.length) parts.push("готово: " + done.join(", "))
  if (open.length) parts.push("не начато: " + open.join(", "))
  return parts.join(" · ")
}

function nextBlock(state, tasks) {
  const n = state.next
  if (!n) return ["Следующий шаг: не задан в workflow/state.json"]
  const lines = [`СЛЕДУЮЩИЙ ШАГ: ${n.text || "—"}`]
  if (Number.isInteger(n.task)) {
    const t = tasks.find((x) => x.num === n.task)
    lines.push(
      t
        ? `→ задача №${n.task} · ${t.statusWord} — ${clip(t.title, 120)}`
        : `→ задача №${n.task}: В TASKS НЕ НАЙДЕНА (workflow/state.json рассинхронизирован — запусти check)`,
    )
  }
  if (n.why) lines.push(`  почему: ${clip(n.why, 200)}`)
  return lines
}

/* ------------------------------------------------------------- команды */

function cmdNext(root) {
  const state = loadState(root)
  const tasks = parseTasks(readText(rel(root, "workflow/TASKS.md")))
  const open = tasks.filter((t) => !isClosedTask(t.statusWord))
  const lines = [
    `СОСТОЯНИЕ — workflow/state.json (обновлено ${fmtClock(state.updated)}, ${fmtDay(state.updated)})`,
    stageLine(state),
  ]
  const st = stagesLine(state)
  if (st) lines.push(st)
  const need = detectRecovery(root).filter((r) => r.state === "needs_decision")
  if (need.length) {
    lines.push("", "ТРЕБУЕТСЯ РЕШЕНИЕ (работа НЕ продолжается автоматически)")
    for (const r of need) lines.push(`- №${r.task}: recover ${r.task} --details`)
    lines.push("Пользователь решает; следующий шаг не выполняется до решения.")
  } else {
    lines.push("", ...nextBlock(state, tasks), "")
  }
  if (open.length) {
    lines.push(`Незакрытые задачи (${open.length}):`)
    for (const t of open) lines.push(`- №${t.num} · ${t.statusWord} — ${clip(t.title, 110)}`)
  } else {
    lines.push("Незакрытых задач нет.")
  }
  lines.push("", "Подробнее: node workflow/tools/protocol.mjs open | step <план> | check")
  return lines.join("\n")
}

function cmdOpen(root) {
  const state = loadState(root)
  const tasks = parseTasks(readText(rel(root, "workflow/TASKS.md")))
  const open = tasks.filter((t) => !isClosedTask(t.statusWord))
  const claims = listClaims(root)
  const sessions = listSessions(root)
  const log = parseLog(readText(rel(root, "workflow/LOG.md")))
  const lines = [`НЕЗАКРЫТЫЕ ЗАДАЧИ (${open.length})`]
  if (!open.length) lines.push("- нет")
  for (const t of open) {
    lines.push(`- №${t.num} · ${t.statusWord} — ${clip(t.title, 150)}`)
  }

  lines.push("", ...recoveryBlock(root))

  lines.push("", "ЗАХВАТЫ (workflow/claims, TTL 3 ч без активности)")
  const active = claims.filter((c) => c.active)
  const stale = claims.filter((c) => !c.active)
  if (!active.length && !stale.length) lines.push("- нет")
  for (const c of active) {
    lines.push(
      `- №${c.task} — занята «${c.owner}»${c.session ? " (сессия " + c.session + ")" : ""}, взята ${fmtClock(
        c.takenAt,
      )}, истекает ${fmtClock(c.expiresAt)}${c.ageMin === null ? "" : ", активность " + c.ageMin + " мин назад"}`,
    )
  }
  for (const c of stale) lines.push(`- №${c.task} — захват просрочен (${fmtClock(c.expiresAt)}), можно перехватить`)

  lines.push("", "СЕССИИ (workflow/sessions, TTL 24 ч)")
  if (!sessions.length) lines.push("- нет")
  for (const s of sessions) {
    lines.push(`- ${clip(s.topic || "(без темы)", 90)} — активность ${s.ageMin} мин назад, старт ${fmtClock(s.startedAt)}`)
  }

  const top = log[0]
  if (top) {
    lines.push("", `ПОСЛЕДНЯЯ ЗАПИСЬ LOG (${top.date}${top.time ? " " + top.time : ""})`, `- ${clip(top.title, 200)}`)
    if (top.leftover) lines.push(`  Осталось: ${clip(top.leftover, 600)}`)
  }

  if (state.next && state.next.text) {
    lines.push("", ...nextBlock(state, tasks))
  }
  return lines.join("\n")
}

function resolvePlan(state, arg) {
  const plans = state.plans || {}
  if (plans[arg]) return arg
  const norm = (s) => String(s).toLowerCase().replace(/\\/g, "/").trim()
  const a = norm(arg)
  const exact = Object.keys(plans).find((k) => norm(k) === a)
  if (exact) return exact
  const base = a.split("/").pop().replace(/\.md$/, "")
  const found = Object.keys(plans).find((k) => {
    const kb = norm(k).split("/").pop().replace(/\.md$/, "")
    return kb === base || kb.includes(base)
  })
  return found || null
}

function cmdStep(root, arg) {
  const state = loadState(root)
  const keys = Object.keys(state.plans || {})
  if (!arg) {
    if (!keys.length) return "В workflow/state.json нет описанных планов."
    return ["Известные планы:", ...keys.map((k) => `- ${k} — «${state.plans[k].title}»`)].join("\n")
  }
  const key = resolvePlan(state, arg)
  if (!key) {
    throw new ProtocolError(
      `план «${arg}» не описан в workflow/state.json.\nИзвестные: ${keys.length ? keys.join(", ") : "(нет)"}`,
    )
  }
  const plan = state.plans[key]
  const steps = plan.steps || []
  const openSteps = steps.filter((s) => !isStepClosed(s))
  const lines = [
    `ПЛАН ${key} — этап ${plan.stage || "?"} «${plan.title}»`,
    (plan.status === "closed" ? `Статус: ЗАКРЫТ ${plan.closed || ""}` : "Статус: ОТКРЫТ").trim(),
    "Шаги: " +
      steps
        .map((s) => `${s.id} ${s.status === "done" ? "ГОТОВ" : s.status === "completed_early" ? "ЗАВЕРШЕНА ДОСРОЧНО" : "ОТКРЫТ"}`)
        .join(" · "),
    "",
  ]
  if (!openSteps.length) {
    const last = steps[steps.length - 1]
    lines.push("Незакрытых шагов НЕТ — план закрыт.")
    if (last) lines.push(`Последний шаг ${last.id} закрыт${last.done ? " " + last.done : ""}${last.task ? ` (задача №${last.task})` : ""}.`)
    lines.push("Не переделывай закрытые шаги: сначала спроси пользователя, что делать дальше.")
    if (state.next && state.next.text) lines.push("", ...nextBlock(state, parseTasks(readText(rel(root, "workflow/TASKS.md")))))
    return lines.join("\n")
  }
  const s = openSteps[0]
  lines.push(`Следующий незакрытый шаг: ${s.id}. ${s.title}`)
  if (s.task) {
    const t = parseTasks(readText(rel(root, "workflow/TASKS.md"))).find((x) => x.num === s.task)
    if (t) lines.push(`Задача: №${s.task} · ${t.statusWord}`)
    else {
      const arch = parseTasks(readText(rel(root, "workflow/TASKS-archive.md"))).find((x) => x.num === s.task)
      lines.push(`Задача: №${s.task}${arch ? " · ГОТОВА (в workflow/TASKS-archive.md)" : " (ни в TASKS, ни в архиве не найдена!)"}`)
    }
  }
  lines.push(`Всего открытых шагов: ${openSteps.length} (${openSteps.map((x) => x.id).join(", ")})`)
  return lines.join("\n")
}

function cmdClaim(root, n, opts) {
  if (!Number.isInteger(n)) throw new ProtocolError("укажите номер задачи: protocol claim 7")
  return withLock(root, () => claimLocked(root, n, opts))
}

function claimLocked(root, n, opts) {
  const md = readText(rel(root, "workflow/TASKS.md"))
  const task = parseTasks(md).find((t) => t.num === n)
  if (!task) {
    const arch = parseTasks(readText(rel(root, "workflow/TASKS-archive.md"))).find((t) => t.num === n)
    if (arch) throw new ProtocolError(`задача №${n} в архиве (workflow/TASKS-archive.md) — закрыта, брать нечего`)
    throw new ProtocolError(`задачи №${n} нет в workflow/TASKS.md`)
  }
  if (isClosedTask(task.statusWord)) throw new ProtocolError(`задача №${n} уже закрыта`)
  if (!opts.recoveryAuthorized && hasRecoveryContext(root, n)) assertDecisionForWork(root, n)

  const owner = opts.as || process.env.PROTOCOL_OWNER || "agent"
  const tool = process.env.PROTOCOL_TOOL || "cli"
  const claimPath = rel(root, `workflow/claims/${n}.json`)
  const prev = readJson(claimPath)
  const now = Date.now()
  const prevActive = prev && Date.parse(prev.expiresAt) > now
  const busyText = (info) =>
    [
      `Задача №${n} уже занята: «${info.owner}»${info.session ? " (сессия " + info.session + ")" : ""}.`,
      `Взята ${fmtClock(info.takenAt)}, истекает ${fmtClock(info.expiresAt)}.`,
      "Не перехватывай вслепую — спроси пользователя.",
      `Если он разрешил: node workflow/tools/protocol.mjs claim ${n} --force`,
    ].join("\n")

  if (prevActive && prev.owner !== owner && !opts.force) return { code: 2, text: busyText(prev) }

  // Сессию прежнего владельца переносим только при продлении своего захвата.
  // Принудительный перехват создаёт захват с данными нового владельца.
  const carrySession = !opts.force && prevActive && prev.owner === owner && prev.session
  const claim = {
    task: n,
    owner,
    tool,
    ...(opts.session ? { session: opts.session } : carrySession ? { session: prev.session } : {}),
    takenAt: prevActive && prev.takenAt ? prev.takenAt : nowIso(),
    heartbeatAt: nowIso(),
    expiresAt: nowIso(new Date(now + CLAIM_TTL_MS)),
  }
  if (prevActive) {
    writeJson(claimPath, claim) // продление своего захвата или --force
  } else if (!writeJsonNew(claimPath, claim)) {
    // Пока читали — захват успел создать другой чат: файл создаётся атомарно («wx»), победитель один.
    const rival = readJson(claimPath)
    if (rival && Date.parse(rival.expiresAt) > Date.now() && rival.owner !== owner && !opts.force) {
      return { code: 2, text: busyText(rival) }
    }
    writeJson(claimPath, claim)
  }
  if (task.statusWord !== "В РАБОТЕ") {
    saveTasks(root, md, task, `В РАБОТЕ (${today()}, ${owner})`)
  }
  return {
    code: 0,
    text: [
      `Взял задачу №${n} — ${clip(task.title, 120)}`,
      `Захват: workflow/claims/${n}.json (владелец «${owner}»), истекает ${fmtClock(nowIso(new Date(now + CLAIM_TTL_MS)))}.`,
      task.statusWord !== "В РАБОТЕ" ? `workflow/TASKS.md: статус → В РАБОТЕ (${today()}, ${owner}).` : "workflow/TASKS.md уже был «В РАБОТЕ».",
      "Правило: пока чат пишет сообщения — захват продлевается; 3 ч молчания → задачу можно перехватить.",
    ].join("\n"),
  }
}

function cmdRelease(root, n) {
  if (!Number.isInteger(n)) throw new ProtocolError("укажите номер задачи: protocol release 7")
  return withLock(root, () => {
    const p = rel(root, `workflow/claims/${n}.json`)
    const existed = existsSync(p)
    if (existed) unlinkSync(p)
    const md = readText(rel(root, "workflow/TASKS.md"))
    const task = parseTasks(md).find((t) => t.num === n)
    if (task && task.statusWord === "В РАБОТЕ") saveTasks(root, md, task, `СВОБОДНА (освобождена ${today()})`)
    return `Задача №${n}: захват ${existed ? "снят" : "отсутствовал"}${task && task.statusWord === "В РАБОТЕ" ? ", статус → СВОБОДНА" : ""}.`
  })
}

function cmdFinish(root, n) {
  if (!Number.isInteger(n)) throw new ProtocolError("укажите номер задачи: protocol finish 7")
  return withLock(root, () => finishLocked(root, n))
}

function finishLocked(root, n) {
  const md = readText(rel(root, "workflow/TASKS.md"))
  const task = parseTasks(md).find((t) => t.num === n)
  if (!task) {
    const arch = parseTasks(readText(rel(root, "workflow/TASKS-archive.md"))).find((t) => t.num === n)
    if (arch) throw new ProtocolError(`задача №${n} уже в архиве (workflow/TASKS-archive.md)`)
    throw new ProtocolError(`задачи №${n} нет в workflow/TASKS.md`)
  }
  const was = task.statusWord
  if (isClosedTask(was)) throw new ProtocolError(`задача №${n} уже закрыта`)
  if (hasRecoveryContext(root, n)) assertDecisionForWork(root, n)

  saveTasks(root, md, task, `ГОТОВА (${today()}: закрыто \`protocol finish\`)`)
  const claimPath = rel(root, `workflow/claims/${n}.json`)
  if (existsSync(claimPath)) unlinkSync(claimPath)

  const state = loadState(root)
  const lines = [`Задача №${n} закрыта: ${was} → ГОТОВА (${today()}).`]

  let planInfo = null
  for (const [key, plan] of Object.entries(state.plans || {})) {
    const step = (plan.steps || []).find((s) => s.task === n)
    if (!step) continue
    if (!isStepClosed(step)) {
      step.status = "done"
      step.done = today()
      lines.push(`Шаг ${step.id} плана ${key} → ГОТОВ.`)
    }
    const open = (plan.steps || []).filter((s) => !isStepClosed(s))
    if (!open.length && plan.status !== "closed") {
      plan.status = "closed"
      plan.closed = today()
      lines.push(`План ${key} закрыт (${today()}).`)
    }
    planInfo = { key, plan, open }
    break
  }

  if (planInfo) {
    if (planInfo.open.length) {
      const s = planInfo.open[0]
      state.next = {
        kind: "step",
        task: s.task,
        plan: planInfo.key,
        text: `Шаг ${s.id} плана «${planInfo.plan.title}»: ${s.title}`,
        why: `следующий незакрытый шаг плана ${planInfo.key}`,
      }
    } else {
      state.next = {
        kind: "decision",
        task: null,
        text: `План «${planInfo.plan.title}» закрыт ${today()}. Выбрать следующий этап по project/roadmap.md`,
        why: "в плане не осталось незакрытых шагов",
      }
      if (state.stage && state.stage.plan === planInfo.key) {
        state.stage.status = "closed"
        if (!state.stage.closed) state.stage.closed = today()
      }
    }
  } else if (state.next && state.next.task === n) {
    state.next = {
      kind: "decision",
      task: null,
      text: "Предыдущий шаг закрыт. Определить следующий шаг: workflow/STATUS.md, project/roadmap.md",
      why: `задача №${n} закрыта`,
    }
  }

  saveState(root, state)
  const usedDecision = readRecovery(root, n)
  if (usedDecision && !usedDecision.invalid && usedDecision.action === "continue" && usedDecision.status === "consumed") {
    writeRecovery(root, n, { ...usedDecision, status: "applied" })
  }
  lines.push(`workflow/state.json: next → ${state.next.text}`)
  lines.push("НЕ ЗАБУДЬ (протокол): запись в workflow/LOG.md сверху + обновить workflow/STATUS.md.")
  return lines.join("\n")
}

function cmdPrune(root, opts = {}) {
  return withLock(root, () => pruneLocked(root, opts))
}

function pruneLocked(root, opts) {
  const md = readText(rel(root, "workflow/TASKS.md"))
  if (!md) throw new ProtocolError("workflow/TASKS.md не найден")
  const crlf = md.includes("\r\n")
  const lines = md.split(/\r?\n/)
  const tasks = parseTasks(md)
  const openCount = tasks.filter((t) => !isClosedTask(t.statusWord)).length
  const closed = tasks.filter((t) => isClosedTask(t.statusWord))
  const keepCount = Number.isInteger(opts.keep) ? opts.keep : PRUNE_KEEP
  const days = Number.isInteger(opts.days) ? opts.days : PRUNE_DAYS
  // keepCount = 0 → не оставляем ничего (slice(-0) вернул бы весь массив).
  const keepSet = new Set((keepCount > 0 ? closed.slice(-keepCount) : []).map((t) => t.lineIndex))
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  const move = []
  const undated = []
  for (const t of closed) {
    if (keepSet.has(t.lineIndex)) continue
    const ts = taskDate(t)
    if (ts === null) {
      undated.push(t)
      continue
    }
    if (ts < cutoff) move.push(t)
  }
  const undatedNote = undated.length
    ? `\nБез полной даты (не переносил): ${undated.map((t) => "№" + t.num).join(", ")}`
    : ""
  if (!move.length) {
    return {
      code: 0,
      text:
        `Нечего переносить: закрытых ${closed.length}, старше ${days} дн. — 0 ` +
        `(последние ${keepCount} закрытых остаются всегда).${undatedNote}`,
    }
  }
  if (opts.dry) {
    return {
      code: 0,
      text: [
        `ПЕРЕНЕСЁТ В workflow/TASKS-archive.md (${move.length}) — это предпросмотр, ничего не изменено:`,
        ...move.map((t) => `- №${t.num} · ${clip(t.title, 80)} · ${fmtDay(taskDate(t))}`),
        "",
        `Останется в TASKS.md: открытых ${openCount}, закрытых ${closed.length - move.length}.`,
      ].join("\n"),
    }
  }

  const archivePath = rel(root, "workflow/TASKS-archive.md")
  const header =
    "# TASKS-archive — закрытые задачи (история)\n\n" +
    "> Перенесено из `workflow/TASKS.md` командой `node workflow/tools/protocol.mjs prune`.\n" +
    "> В `workflow/TASKS.md` остаются незакрытые и последние 10 закрытых.\n\n" +
    "| # | Задача | Статус | Кто взял | Когда |\n" +
    "|---|--------|--------|----------|-------|"
  const prev = readText(archivePath)
  const body = (prev ? prev.replace(/\s*$/, "") : header) + "\n"
  writeText(archivePath, body + move.map((t) => t.line).join("\n") + "\n")

  const drop = new Set(move.map((t) => t.lineIndex))
  writeText(rel(root, "workflow/TASKS.md"), lines.filter((_, i) => !drop.has(i)).join(crlf ? "\r\n" : "\n"))

  return {
    code: 0,
    text: [
      `Перенесено в workflow/TASKS-archive.md: ${move.length}`,
      ...move.map((t) => `- №${t.num} · ${clip(t.title, 80)} · ${fmtDay(taskDate(t))}`),
      "",
      `В workflow/TASKS.md осталось: открытых ${openCount}, закрытых ${closed.length - move.length}.${undatedNote}`,
    ].join("\n"),
  }
}

/** Бюджет файлов: чтобы «километры текста» не возвращались. */
function budgetReport(root) {
  const statusMd = readText(rel(root, "workflow/STATUS.md"))
  const tasksMd = readText(rel(root, "workflow/TASKS.md"))
  const logMd = readText(rel(root, "workflow/LOG.md"))
  const ctxMd = readText(rel(root, "workflow/CONTEXT.md"))
  const tasks = parseTasks(tasksMd)
  const longestTask = tasks.reduce((a, t) => (!a || t.line.length > a.line.length ? t : a), null)
  const log = parseLog(logMd)
  // Проверяем свежую запись: история append-only, её длину изменить нельзя.
  const latestEntry = log[0] || null

  const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n))
  const line = (name, value, max, unit, extra = "") => {
    const ok = value <= max
    return { ok, text: `- ${name}: ${fmt(value)} / ${fmt(max)} ${unit} ${ok ? "✓" : "✗ ПРЕВЫШЕНИЕ"}${extra}` }
  }
  const rows = [
    line("CONTEXT.md", Buffer.byteLength(ctxMd, "utf8"), BUDGET.context, "байт"),
    line("TASKS.md", tasksMd.length, BUDGET.tasks, "симв."),
    line(
      "TASKS: макс. строка",
      longestTask ? longestTask.line.length : 0,
      BUDGET.row,
      "симв.",
      longestTask && longestTask.line.length > BUDGET.row ? ` (№${longestTask.num})` : "",
    ),
    line("STATUS.md", statusMd.length, BUDGET.status, "симв."),
    line(
      "LOG: верхняя запись",
      latestEntry ? latestEntry.body.length : 0,
      BUDGET.logEntry,
      "симв.",
      latestEntry && latestEntry.body.length > BUDGET.logEntry ? ` (${latestEntry.date || "?"})` : "",
    ),
  ]
  return { rows, warnings: rows.filter((r) => !r.ok).length }
}

function cmdCheck(root) {
  const state = loadState(root)
  const tasksMd = readText(rel(root, "workflow/TASKS.md"))
  const logMd = readText(rel(root, "workflow/LOG.md"))
  const tasks = parseTasks(tasksMd)
  const byNum = new Map(tasks.map((t) => [t.num, t]))
  // Архив (`prune`) — те же задачи, только перенесённые; шаги плана и next должны их видеть.
  const archivedByNum = new Map(
    parseTasks(readText(rel(root, "workflow/TASKS-archive.md"))).map((t) => [t.num, t]),
  )
  const findTask = (num) => byNum.get(num) || archivedByNum.get(num)
  const problems = []

  if (!tasks.length) problems.push("workflow/TASKS.md: таблица задач не распознана")

  // Ссылки на спек/план необязательны; если указаны — проверяем existence файла.
  const refRe = /\b(spec|plan)\s*:\s*([^\s|,;]+)/gi
  for (const t of tasks) {
    for (const m of String(t.title).matchAll(refRe)) {
      const ref = String(m[2]).replace(/^["'`]|["'`]$/g, "")
      if (!existsSync(rel(root, ref))) {
        problems.push(`задача №${t.num}: ${m[1].toLowerCase()} ${ref} — файл не найден`)
      }
    }
  }
  for (const key of Object.keys(state.plans || {})) {
    if ((key.includes("/") || key.endsWith(".md")) && !existsSync(rel(root, key))) {
      problems.push(`план ${key}: файл не найден`)
    }
  }

  let stepsTotal = 0
  let stepsDone = 0
  for (const [key, plan] of Object.entries(state.plans || {})) {
    for (const s of plan.steps || []) {
      stepsTotal++
      if (s.status === "done") stepsDone++
      if (!Number.isInteger(s.task)) continue
      const t = findTask(s.task)
      if (!t) {
        problems.push(`${key}: шаг ${s.id} ссылается на задачу №${s.task}, которой нет ни в TASKS, ни в архиве`)
        continue
      }
      if (s.status === "done" && !isClosedTask(t.statusWord)) {
        problems.push(`${key}: шаг ${s.id} помечен done, но задача №${s.task} — ${t.statusWord}`)
      }
      if (!isStepClosed(s) && t.statusWord === "ГОТОВА") {
        problems.push(`${key}: шаг ${s.id} открыт, но задача №${s.task} уже ГОТОВА`)
      }
      if (!isStepClosed(s) && t.statusWord === TASK_STATUS_EARLY) {
        problems.push(`${key}: шаг ${s.id} открыт, но задача №${s.task} завершена досрочно`)
      }
    }
  }

  if (state.next && Number.isInteger(state.next.task)) {
    const t = findTask(state.next.task)
    if (!t) problems.push(`next ссылается на задачу №${state.next.task}, которой нет ни в TASKS, ни в архиве`)
    else if (isClosedTask(t.statusWord)) {
      const where = byNum.has(state.next.task) ? "закрытую задачу" : "задачу из архива"
      problems.push(`next ссылается на уже ${where} №${t.num}`)
    }
  }

  const claims = listClaims(root)
  const staleClaims = claims.filter((c) => !c.active)
  const decisions = listRecovery(root)
  const badDecisions = decisions.filter((r) => r.invalid)
  for (const r of badDecisions) problems.push(`workflow/recovery/${r.task}.json: ${r.error}`)

  const log = parseLog(logMd)
  const topDate = log[0] ? log[0].date : ""
  const statusMd = readText(rel(root, "workflow/STATUS.md"))
  const m = statusMd.match(/Обновлено:\**\s*(\d{2}\.\d{2}\.\d{4})/)
  const statusDate = m ? m[1] : ""
  const toTs = (d) => {
    const [dd, mm, yy] = String(d).split(".")
    return Date.UTC(Number(yy), Number(mm) - 1, Number(dd))
  }
  const dateDrift = []
  if (topDate && statusDate && toTs(topDate) > toTs(statusDate)) {
    dateDrift.push(`workflow/STATUS.md отстаёт от журнала: STATUS ${statusDate}, верхняя запись LOG ${topDate}`)
  }
  if (topDate && state.updated && toTs(topDate) > toTs(fmtDay(state.updated))) {
    dateDrift.push(`workflow/state.json отстаёт от журнала: state ${fmtDay(state.updated)}, LOG ${topDate}`)
  }
  problems.push(...dateDrift)

  const open = tasks.filter((t) => !isClosedTask(t.statusWord))
  const fresh = dateDrift.length === 0 ? "fresh" : "stale"
  const lines = [
    "ПРОВЕРКА ПРОТОКОЛА",
    `движок: v${ENGINE_VERSION} (workflow/tools/protocol.mjs)`,
    `state.json: ${state.updated ? "обновлён " + fmtClock(state.updated) : "нет поля updated"}`,
    `задачи: ${tasks.length} строк, открытых ${open.length}`,
    `шаги планов: ${stepsDone}/${stepsTotal} закрыто (${Object.keys(state.plans || {}).length} план(ов))`,
    `захваты: активных ${claims.filter((c) => c.active).length}, просроченных ${staleClaims.length}`,
    `решение recovery: ${decisions.length}, повреждённых ${badDecisions.length}`,
    `свежесть: STATUS ${statusDate || "?"} · LOG ${topDate || "?"} → ${fresh}`,
    "",
  ]
  const budget = budgetReport(root)
  lines.push("", "БЮДЖЕТ (лимиты против разрастания)")
  lines.push(...budget.rows.map((r) => r.text))
  if (budget.warnings) {
    lines.push(
      `Предупреждений по бюджету: ${budget.warnings} (не блокирует; сократить — или \`protocol prune\`, или детали в workflow/tasks/<N>.md)`,
    )
  }
  lines.push("")
  if (problems.length) {
    lines.push(`РАСХОЖДЕНИЯ (${problems.length}):`)
    for (const p of problems) lines.push(`- ${p}`)
  } else {
    lines.push("Расхождений нет.")
  }
  return { code: problems.length ? 1 : 0, text: lines.join("\n") }
}

function cmdSessions(root) {
  const sessions = listSessions(root)
  if (!sessions.length) return "Живых сессий нет (workflow/sessions пуст или все старше 24 ч)."
  return [
    `ЖИВЫЕ СЕССИИ (${sessions.length}, TTL 24 ч)`,
    ...sessions.map(
      (s) =>
        `- ${s.sessionID} — активность ${s.ageMin} мин назад, старт ${fmtClock(s.startedAt)}, сообщений ${s.userMessages || 0}\n  тема: «${clip(s.topic || "(без темы)", 120)}»`,
    ),
  ].join("\n")
}

export function buildContext(root, level = 0) {
  const state = loadState(root)
  const tasks = parseTasks(readText(rel(root, "workflow/TASKS.md")))
  const open = tasks.filter((t) => !isClosedTask(t.statusWord))
  const log = parseLog(readText(rel(root, "workflow/LOG.md")))
  const claims = listClaims(root).filter((c) => c.active)
  const sessions = listSessions(root)
  const titleMax = level === 0 ? 90 : level === 1 ? 60 : 40
  const logCount = level === 0 ? LOG_HEAD_ENTRIES : level === 1 ? 2 : 1

  const L = []
  L.push("# CONTEXT — что происходит в проекте (краткий бриф)")
  L.push("")
  L.push(`> Сгенерировано \`node workflow/tools/protocol.mjs context --write\` в ${fmtClock(new Date())}.`)
  L.push("> Вручную не править: перегенерировать командой. Полные данные — `workflow/STATUS.md`, `workflow/TASKS.md`, `workflow/LOG.md`.")
  L.push("")
  L.push("## Этап")
  L.push(stageLine(state))
  const st = stagesLine(state)
  if (st) L.push(st)
  L.push("")
  L.push("## Следующий шаг")
  L.push(...nextBlock(state, tasks))
  L.push("")
  L.push("## Задачи")
  const working = open.filter((t) => t.statusWord === "В РАБОТЕ")
  L.push("В работе: " + (working.length ? working.map((t) => `№${t.num} «${clip(t.title, 60)}»`).join("; ") : "нет"))
  if (open.length) {
    L.push(`Свободно/открыто (${open.length}):`)
    for (const t of open) L.push(`- №${t.num} · ${t.statusWord} — ${clip(t.title, titleMax)}`)
  } else {
    L.push("Незакрытых задач нет.")
  }
  const recoveryItems = detectRecovery(root)
  if (recoveryItems.length) {
    L.push("")
    L.push(...recoveryBlock(root, 3))
  }
  L.push("")
  L.push("## Захваты (TTL 3 ч)")
  if (!claims.length) L.push("нет активных")
  for (const c of claims) L.push(`- №${c.task} — «${c.owner}», истекает ${fmtClock(c.expiresAt)}`)
  if (sessions.length) {
    L.push("")
    L.push("## Живые сессии OpenCode")
    for (const s of sessions) L.push(`- «${clip(s.topic || "(без темы)", 60)}» — ${s.ageMin} мин назад`)
  }
  L.push("")
  L.push("## Последние записи журнала")
  for (const e of log.slice(0, logCount)) {
    L.push(`- ${e.date}${e.time ? " " + e.time : ""} — ${clip(e.title, titleMax + 40)}`)
    if (e.leftover) L.push(`  Осталось: ${clip(e.leftover, level === 0 ? 300 : 150)}`)
  }
  L.push("")
  L.push("## Как отвечать на вопросы о состоянии")
  L.push("Только командами (не по памяти): `node workflow/tools/protocol.mjs next` — что дальше;")
  L.push("`open` — что не доделано; `step <план>` — незакрытый шаг плана; `claim N` / `finish N` — взял/закрыл.")
  L.push("")
  return L.join("\n")
}

/** Бриф для инъекции: то же, что пишет `context --write`, с авто-сжатием до лимита. */
export function contextText(root) {
  let text = buildContext(root, 0)
  for (const level of [1, 2]) {
    if (Buffer.byteLength(text, "utf8") <= CONTEXT_LIMIT) break
    text = buildContext(root, level)
  }
  return text
}

function cmdContext(root, write) {
  const text = contextText(root)
  const bytes = Buffer.byteLength(text, "utf8")
  if (write) {
    writeText(rel(root, "workflow/CONTEXT.md"), text)
    return `workflow/CONTEXT.md записан: ${bytes} байт (лимит ${CONTEXT_LIMIT}).\n\n` + text
  }
  const over = bytes > CONTEXT_LIMIT ? `\n(внимание: ${bytes} байт — больше лимита ${CONTEXT_LIMIT})` : ""
  return text + over
}

export const HELP = `protocol — единый ответ о состоянии проекта (любой агент, shell)

  node workflow/tools/protocol.mjs next                какой следующий шаг
  node workflow/tools/protocol.mjs open                что не доделано (задачи, захваты, сессии, LOG)
  node workflow/tools/protocol.mjs step <план>         последний незакрытый шаг плана
  node workflow/tools/protocol.mjs claim <N>           взять задачу (TTL 3 ч) + TASKS → В РАБОТЕ
  node workflow/tools/protocol.mjs release <N>         освободить задачу
  node workflow/tools/protocol.mjs finish <N>          закрыть: TASKS → ГОТОВА, шаг плана → done, next пересчёт
  node workflow/tools/protocol.mjs checkpoint [N]      список точек / создать точку (--next обязателен)
  node workflow/tools/protocol.mjs recover <N> --details|--continue|--leave|--cancel|--complete-early
                                                   действия: продолжить / отложить / отменить / завершить как есть
                                                   --details — отчёт; --cancel [--apply] — отмена (без авто-продолжения)
  node workflow/tools/protocol.mjs check               сверка state ↔ TASKS ↔ LOG + бюджет файлов
  node workflow/tools/protocol.mjs prune [--dry]       закрытые >14 дн. → workflow/TASKS-archive.md (последние 10 остаются)
  node workflow/tools/protocol.mjs context [--write]   компактный бриф (--write → workflow/CONTEXT.md)
  node workflow/tools/protocol.mjs sessions            живые сессии OpenCode
  node --test                          тесты движка (node --test, без зависимостей)

Флаги: --force (перехватить чужой активный захват), --as <имя> (кто взял),
       --write (записать workflow/CONTEXT.md), --dry (предпросмотр prune),
       --days N / --keep N (настройки prune).
       checkpoint: --next "…" (обязателен), --done/--checked/--started/--left,
       --problem "…" [--problem-task N] (пара повторяется), --status in_progress|blocked|handoff.
        recover: --details (read-only), --continue (продолжить), --leave (отложить, без TTL),
        --cancel (план), --cancel --apply [--confirm-untracked "path"] (точная отмена),
        --complete-early (завершить как есть: отдельный статус, без отметки о выполнении).
        Коды: 0 ok, 1 ошибка, 2 требуется решение, 3 отмена отклонена.
Окружение: PROTOCOL_ROOT, PROTOCOL_OWNER, PROTOCOL_TOOL, PROTOCOL_SESSION,
       GIT_EXE (путь к git), CHECKPOINT_ALLOW_UNSAFE_RENAME=1 (только осознанно).
Бюджеты (check): строка задачи ≤500, TASKS ≤12k, STATUS ≤10k, запись LOG ≤2500, CONTEXT ≤4k.`

/* ----------------------------------------------------------------- main */

function takeFlag(args, name) {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}

function takeValue(args, name) {
  const i = args.indexOf(name)
  if (i < 0 || i + 1 >= args.length) return null
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}

export function main(argv = process.argv.slice(2)) {
  const args = [...argv]
  const force = takeFlag(args, "--force")
  const write = takeFlag(args, "--write")
  const dry = takeFlag(args, "--dry")
  const as = takeValue(args, "--as")
  const session = takeValue(args, "--session")
  const days = takeValue(args, "--days")
  const keep = takeValue(args, "--keep")
  const cmd = (args.shift() || "help").toLowerCase()
  const rest = args
  const root = projectRoot()
  const num = rest.length && /^\d+$/.test(rest[0]) ? Number(rest[0]) : NaN

  try {
    switch (cmd) {
      case "next":
        return { code: 0, text: cmdNext(root) }
      case "open":
        return { code: 0, text: cmdOpen(root) }
      case "step":
        return { code: 0, text: cmdStep(root, rest.join(" ").trim()) }
      case "claim":
        return cmdClaim(root, num, { force, as, session })
      case "release":
        return { code: 0, text: cmdRelease(root, num) }
      case "finish":
        return { code: 0, text: cmdFinish(root, num) }
      case "check":
        return cmdCheck(root)
      case "prune":
        return cmdPrune(root, {
          dry,
          days: days && /^\d+$/.test(days) ? Number(days) : undefined,
          keep: keep && /^\d+$/.test(keep) ? Number(keep) : undefined,
        })
      case "context":
        return { code: 0, text: cmdContext(root, write) }
      case "checkpoint":
        return cmdCheckpoint(root, rest, { as, session })
      case "recover":
        return cmdRecover(root, rest, { as, session })
      case "sessions":
        return { code: 0, text: cmdSessions(root) }
      case "help":
      case "--help":
      case "-h":
        return { code: 0, text: HELP }
      default:
        return { code: 1, text: `Неизвестная команда «${cmd}».\n\n${HELP}` }
    }
  } catch (err) {
    return { code: err.code || 1, text: "protocol: " + (err.message || String(err)) }
  }
}

const invokedDirectly = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  const res = main()
  const stream = res.code === 0 ? process.stdout : process.stderr
  stream.write(res.text + "\n")
  process.exitCode = res.code
}
