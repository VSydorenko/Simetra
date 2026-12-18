import type { OperatorCause } from "./diagnostics"

// Причина для оператора з будь-якого кинутого значення (спека журналу
// «Сервер» §5.1). T0: без Node API; `TextEncoder` не потрібен, байти UTF-8
// рахуємо за кодовими точками.

/**
 * Мережеві коди Node. Мають форму SQLSTATE (`EPIPE`), але від бази не
 * приходять: їх не можна віддати за SQLSTATE.
 */
export const NETWORK_ERROR_CODES = [
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
] as const

const NETWORK_CODES: ReadonlySet<string> = new Set(NETWORK_ERROR_CODES)
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/

/** Межа `message` і кожного текстового поля причини, у байтах UTF-8. */
export const CAUSE_TEXT_MAX_BYTES = 8 * 1024
/** Межа `stack`, у байтах UTF-8. */
export const CAUSE_STACK_MAX_BYTES = 16 * 1024

/**
 * Читає рядкове поле (власне чи успадковане) і не кидає: кинути може
 * відкликаний `Proxy` чи геттер. Не рядок — `undefined`; значення не
 * приводиться до рядка.
 */
export function readTextField(value: unknown, key: string): string | undefined {
  try {
    if (typeof value !== "object" || value === null) return undefined
    const field: unknown = (value as Record<string, unknown>)[key]
    return typeof field === "string" ? field : undefined
  } catch {
    return undefined
  }
}

/**
 * SQLSTATE помилки бази: рядковий `code` форми `^[0-9A-Z]{5}$`, який не є
 * мережевим кодом Node. Інакше `undefined`.
 */
export function sqlstateOf(value: unknown): string | undefined {
  const code = readTextField(value, "code")
  if (code === undefined || NETWORK_CODES.has(code)) return undefined
  return SQLSTATE_PATTERN.test(code) ? code : undefined
}

/**
 * Обрізає рядок до `maxBytes` байтів UTF-8, не розриваючи кодової точки.
 * Спершу різ у кодових одиницях (кожна ≥ 1 байта), тож вартість не залежить
 * від довжини входу.
 */
function bounded(text: string, maxBytes: number): string {
  let head = text.length > maxBytes ? text.slice(0, maxBytes) : text
  if (head.length < text.length) {
    // Різ міг розірвати пару: висячий старший сурогат відкидаємо.
    const last = head.charCodeAt(head.length - 1)
    const next = text.charCodeAt(head.length)
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      head = head.slice(0, -1)
    }
  }
  let bytes = 0
  let end = 0
  for (const point of head) {
    const code = point.codePointAt(0) as number
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes > maxBytes) break
    end += point.length
  }
  return head.slice(0, end)
}

const text = (value: unknown, key: string, max = CAUSE_TEXT_MAX_BYTES) => {
  const field = readTextField(value, key)
  return field === undefined ? undefined : bounded(field, max)
}

/**
 * Причина для оператора з кинутого значення. Копіює лише білий перелік
 * полів, не кидає ні на чому й не читає ланцюг `cause`.
 */
export function causeOf(value: unknown): OperatorCause {
  if (typeof value === "string") {
    return {
      kind: "exception",
      name: "Error",
      message: bounded(value, CAUSE_TEXT_MAX_BYTES),
    }
  }
  const message = text(value, "message") ?? ""
  const sqlstate = sqlstateOf(value)
  if (sqlstate !== undefined) {
    const optional = (key: string) => {
      const field = text(value, key)
      return field === undefined ? {} : { [key]: field }
    }
    return {
      kind: "database",
      sqlstate,
      message,
      ...optional("detail"),
      ...optional("hint"),
      ...optional("where"),
      ...optional("schema"),
      ...optional("table"),
      ...optional("column"),
      ...optional("constraint"),
      ...optional("routine"),
    }
  }
  const stack = text(value, "stack", CAUSE_STACK_MAX_BYTES)
  return {
    kind: "exception",
    name: text(value, "name") ?? "Error",
    message,
    ...(stack === undefined ? {} : { stack }),
  }
}
