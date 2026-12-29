import { diagnostic, renderMessage, type Diagnostic } from "simetra/compiler"
import { ApplyConnectionLost, ApplyDbError } from "simetra/schema"
import { parse as parseConnectionString } from "pg-connection-string"
import {
  ShadowCreateRefusedError,
  ShadowServerError,
  ShadowTemplateMissingError,
  shadowDropOf,
} from "../schema-engine/errors"
import type { DatabaseContext, DatabaseResource } from "../tools/types"
import { UsageError } from "./usage-error"

/**
 * Відмова виклику бази з текстом, який уже безпечно показати: без рядка
 * підключення, користувача й пароля. Помилка використання — викликач може
 * виправити її сам (змінна середовища, сервер тіні).
 */
export class DatabaseRefusal extends UsageError {
  override name = "DatabaseRefusal"
}

/**
 * `host:port/db` — єдине про підключення, що можна показати. Рядок, який не
 * розбирається як URL, не цитуємо: він міг би бути самим паролем.
 */
export function describeConnection(url: string): string {
  // Без схеми `pg-connection-string` читає рядок як відносний URL і віддав би
  // його як ім'я бази — а це міг бути сам пароль
  if (!/^postgres(ql)?:\/\//i.test(url)) return UNDESCRIBED
  try {
    const c = parseConnectionString(url)
    // Порожній хост — типовий `localhost` у `pg`; IPv6 у дужках, щоб порт читався
    const host = c.host === null || c.host === "" ? "localhost" : c.host
    const shown = host.includes(":") ? `[${host}]` : host
    return `${shown}:${c.port === null || c.port === "" ? "5432" : c.port}/${c.database ?? ""}`
  } catch {
    return UNDESCRIBED
  }
}

const UNDESCRIBED = "the configured database"

/**
 * Ресурс запуску з імен змінних, зафіксованих при запуску. Без змінної цілі
 * ресурсу немає — `invoke` відмовить з її ім'ям. Значення читається тут, а
 * пули відкриває лише виклик інструмента бази.
 */
export function databaseResource(
  env: NodeJS.ProcessEnv,
  names: { url: string }
): DatabaseResource | undefined {
  const url = env[names.url]
  if (url === undefined || url === "") return undefined
  const describe = describeConnection(url)
  return {
    describe,
    connect: () => Promise.resolve({ target: { url }, describe }),
  }
}

/** Мережеві коди Node: база недосяжна, і повторити варто після виправлення адреси. */
const UNREACHABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
])

/**
 * Код Node (`EPIPE`, `ERR_INVALID_URL`) перевіряється раніше за SQLSTATE: обидва
 * бувають п'ятисимвольними, а класу SQLSTATE на `E` у Postgres немає.
 */
const NODE_CODE = /^E[A-Z_]+$/
const SQLSTATE = /^[0-9A-Z]{5}$/

/**
 * Збій драйвера без коду, що означає втрачене чи не встановлене з'єднання.
 * Текст лише розпізнається, ніколи не цитується.
 */
const LOST_CONNECTION = /^Connection terminated|^timeout expired/

/**
 * Код помилки: драйвер і Node кладуть його в `code`, а порт виконання T2 —
 * SQLSTATE в `sqlstate` (клас T2 не знає драйвера й не імітує його поле).
 */
function codeOf(error: Error): string | undefined {
  if (error instanceof ApplyDbError) return error.sqlstate
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

/** Адреса, якою межа називає сервер збою. */
export interface DatabaseNames {
  target: string
}

/**
 * Класифікація помилки бази на межі. `refusal` — підключення не відбулося
 * чи його не можна вживати (немає зв'язку, автентифікації, бази, права,
 * адреса хибна): викликач виправляє це сам, код 2. Решта — збій самої
 * роботи з базою (`failure`): діагностика `database.failed`, код 1.
 */
export type DatabaseErrorClass =
  | { kind: "refusal"; message: string }
  | {
      kind: "failure"
      params: { database: string; error: string; sqlstate?: string }
      /** Тінь, яку не вдалося видалити (`engine.shadow-drop-failed`). */
      shadowDrop?: Diagnostic
    }

const refusal = (message: string, note = ""): DatabaseErrorClass => ({
  kind: "refusal",
  message: `${message}${note} Nothing changed.`,
})

/**
 * Тінь потребує сесійної семантики (`CREATE DATABASE`, підключення до нової
 * бази за іменем, сесійні `SET` завантажувача), а детектора режиму пулера
 * немає (спека designer §3.2): збій тіні з нерозпізнаною причиною лише
 * називає вимогу. Відмова без `CREATEDB` її не
 * отримує — причина там уже відома.
 */
const SHADOW_CONNECTION =
  " The shadow needs a direct or session-mode connection; a transaction-mode pooler is not guaranteed to support it."

/**
 * Єдина межа, на якій помилка підключення чи запиту стає текстом для
 * виводу. Текст складається лише зі стабільних фраз, адреси `host:port/db` і
 * коду помилки: повідомлення драйвера й двигуна не цитуються, бо несуть ім'я
 * користувача («password authentication failed for user …»), а інші —
 * будь-що з рядка підключення. Наші власні відмови вже безпечні й ідуть як є.
 */
export function classifyDatabaseError(
  error: unknown,
  names: DatabaseNames
): DatabaseErrorClass {
  const c = classify(error, names, "")
  // Невидалена тінь — не причина відмови, а залишок на кластері: її ім'я
  // йде поруч із причиною, а не замість неї
  const drop = shadowDropOf(error)
  if (drop === undefined) return c
  const shadowDrop = diagnostic(
    "engine.shadow-drop-failed",
    "",
    "",
    drop.params
  )
  return c.kind === "refusal"
    ? { kind: "refusal", message: `${c.message} ${shadowDrop.message}` }
    : { ...c, shadowDrop }
}

/** `note` — речення перед «Nothing changed.» у кожній відмові. */
function classify(
  error: unknown,
  names: DatabaseNames,
  note: string
): DatabaseErrorClass {
  const describe = names.target
  const refused = (message: string) => refusal(message, note)
  if (error instanceof DatabaseRefusal)
    return { kind: "refusal", message: error.message }
  if (error instanceof ShadowTemplateMissingError)
    return refusal(
      `The shadow template database "${error.template}" is missing or is not sealed by a superuser. Run \`simetra roles\` as a superuser to prepare it.`
    )
  if (error instanceof ShadowCreateRefusedError)
    return refusal(
      `A shadow database cannot be created on ${describe}: the connecting role lacks CREATEDB. Grant CREATEDB to the role.`
    )
  // Збій тіні — та сама класифікація з адресою сервера цілі, де мала
  // з'явитися тінь. Збій роботи з базою тут теж стає відмовою: «підключення вдалося»
  // з підказки `database.failed` про тінь неправда, а вимогу треба назвати
  if (error instanceof ShadowServerError) {
    const c = classify(error.cause, names, SHADOW_CONNECTION)
    if (c.kind === "refusal") return c
    const { error: name, sqlstate } = c.params
    return refusal(
      `A shadow database could not be created or reached on ${describe} (${name}${sqlstate === undefined ? "" : `, SQLSTATE ${sqlstate}`}).`,
      SHADOW_CONNECTION
    )
  }
  if (error instanceof AggregateError && error.errors.length > 0)
    return classify(error.errors[0], names, note)
  if (!(error instanceof Error))
    return { kind: "failure", params: { database: describe, error: "unknown" } }
  // Порт виконання вже розпізнав обрив (клас `08`, `57P01`, транспорт): код
  // драйвера в ньому не зберігся, тож текст не вгадується наново
  if (error instanceof ApplyConnectionLost)
    return refused(
      `The connection to the database at ${describe} was lost or timed out.`
    )
  const code = codeOf(error)
  if (code !== undefined && NODE_CODE.test(code)) {
    if (UNREACHABLE.has(code))
      return refused(
        `The database at ${describe} is unreachable (${code}). Check the host and port in the connection string.`
      )
    if (code === "ERR_INVALID_URL")
      return refused("The connection string is not a valid URL.")
    return {
      kind: "failure",
      params: { database: describe, error: `${error.name} ${code}` },
    }
  }
  if (code !== undefined && SQLSTATE.test(code)) {
    if (code.startsWith("28"))
      return refused(
        `Authentication to the database at ${describe} failed. Check the user and password in the connection string.`
      )
    if (code.startsWith("08"))
      return refused(
        `The connection to the database at ${describe} failed (SQLSTATE ${code}).`
      )
    if (code === "3D000")
      return refused(`The database at ${describe} does not exist.`)
    if (code === "42501")
      return refused(
        `The connecting role lacks a privilege this tool needs on ${describe} (SQLSTATE 42501).`
      )
    return {
      kind: "failure",
      params: { database: describe, error: error.name, sqlstate: code },
    }
  }
  if (code === undefined && LOST_CONNECTION.test(error.message))
    return refused(
      `The connection to the database at ${describe} was lost or timed out.`
    )
  return { kind: "failure", params: { database: describe, error: error.name } }
}

/**
 * Текст класифікованої помилки для виводу: відмова — її стабільна фраза,
 * збій — англійський текст `database.failed`, той самий, що в діагностиці.
 */
export function connectionErrorMessage(
  error: unknown,
  describe: string,
  tool = "database"
): string {
  const c = classifyDatabaseError(error, { target: describe })
  if (c.kind === "refusal") return c.message
  const failed = renderMessage({
    code: "database.failed",
    params: { tool, ...c.params },
  }).message
  return c.shadowDrop === undefined
    ? failed
    : `${failed} ${c.shadowDrop.message}`
}

/**
 * Помилка програми, а не бази: вбудовані класи JS без коду драйвера чи Node
 * (у Node `TypeError` буває з кодом `ERR_*`, як `ERR_INVALID_URL`). Драйвер
 * кидає `Error` чи `DatabaseError`, тож його текст сюди не потрапляє, а
 * баг не маскується під збій бази.
 */
export function isProgramBug(error: unknown): boolean {
  return (
    (error instanceof TypeError ||
      error instanceof RangeError ||
      error instanceof ReferenceError ||
      error instanceof SyntaxError) &&
    codeOf(error) === undefined
  )
}

export type DatabaseOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; diagnostic: Diagnostic; shadowDrop?: Diagnostic }

/** Діагностики невдалого виклику: збій і, якщо була, невидалена тінь. */
export function failureDiagnostics(outcome: {
  diagnostic: Diagnostic
  shadowDrop?: Diagnostic
}): Diagnostic[] {
  return outcome.shadowDrop === undefined
    ? [outcome.diagnostic]
    : [outcome.diagnostic, outcome.shadowDrop]
}

/**
 * Підключення одного виклику — єдина межа помилок бази. Відмова
 * (`DatabaseRefusal`) летить до `invoke` і стає кодом 2; збій роботи з базою
 * стає діагностикою `database.failed` (код 1, MCP `isError`). Сирий виняток
 * бази далі не йде: SDK MCP показав би агенту його текст. Баг програми
 * (`isProgramBug`) летить далі як є — шлях внутрішньої помилки `invoke`.
 * Пули відкриває й закриває двигун усередині `fn`.
 */
export async function withDatabase<T>(
  resource: DatabaseResource,
  tool: string,
  fn: (db: DatabaseContext) => Promise<T>
): Promise<DatabaseOutcome<T>> {
  try {
    return { ok: true, value: await fn(await resource.connect()) }
  } catch (error) {
    if (isProgramBug(error)) throw error
    const c = classifyDatabaseError(error, { target: resource.describe })
    if (c.kind === "refusal") throw new DatabaseRefusal(c.message)
    return {
      ok: false,
      diagnostic: diagnostic("database.failed", "", "", { tool, ...c.params }),
      ...(c.shadowDrop === undefined ? {} : { shadowDrop: c.shadowDrop }),
    }
  }
}
