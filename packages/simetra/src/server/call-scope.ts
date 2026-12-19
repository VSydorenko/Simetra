import { AsyncLocalStorage } from "node:async_hooks"
import {
  causeOf,
  databaseSchema,
  readTextField,
  sqlstateOf,
  type DiagnosticEvent,
  type DiagnosticRecord,
  type DiagnosticSink,
} from "simetra/model"
import { outsideCommand } from "./hook-context"

// Область виклику (Р-368-16, спека журналу «Сервер» §5.2): кожен виклик
// рантайму має `callId` і буфер записів; приймач отримує пакет один раз, коли
// виклик завершився, поза транзакцією й кадром команди. Хоста всередині
// транзакції не кличе ніхто: запис — лише в буфер.

// Ідентифікатори журналу — власне посилання на генератор, узяте на
// завантаженні: підміна `crypto.randomUUID` для id рядків, які генерує T3
// (тести фаз), не має витрачатися на `callId` і `eventId`.
const webCrypto = globalThis.crypto
const { randomUUID: uuidOf } = webCrypto
const randomUUID = (): string => uuidOf.call(webCrypto)

/** Місця буфера: 64 разом із зарезервованими — переповненням і `runtime.call` (Ж2). */
export const CALL_RECORDS_MAX = 64
/** Подробиці виклику: решта місць зарезервована. */
export const CALL_DETAILS_MAX = CALL_RECORDS_MAX - 2

/** Ідентифікатори помилки бази: лише поля, що пройшли схему групи. */
type DatabaseFields = NonNullable<DiagnosticEvent["database"]>

/**
 * Подробиця виклику: ім'я події, її власні поля й кинуте значення, з якого
 * будується причина для оператора. Поля виклику (`callId`) і подію будує
 * область, тож запис не кидає й не несе значень поза причиною.
 */
export type Detail =
  | {
      name: "runtime.database-error"
      attempt?: number
      database: DatabaseFields
      error: unknown
    }
  | {
      name: "runtime.hook-error"
      attempt?: number
      object: string
      phase: number
      error: unknown
    }
  | { name: "runtime.late-action"; attempt?: number }
  | { name: "runtime.release-error"; attempt?: number; error: unknown }
  | { name: "runtime.after-commit-error"; error: unknown }

/** Подробиця спроби транзакції: черга додає номер спроби сама. */
export type AttemptDetail = Exclude<
  Detail,
  { name: "runtime.after-commit-error" }
>

type EventName = Detail["name"] | "runtime.buffer-overflow"

// Рівень за іменем — правило виробника (спека §5.1, таблиця імен).
const SEVERITY = {
  "runtime.database-error": "error",
  "runtime.hook-error": "error",
  "runtime.late-action": "warn",
  "runtime.release-error": "warn",
  "runtime.after-commit-error": "error",
  "runtime.buffer-overflow": "warn",
} as const satisfies Record<EventName, "warn" | "error">

const DATABASE_FIELDS = ["schema", "table", "column", "constraint"] as const

/**
 * Група `database` з кинутого значення: SQLSTATE предикатом T0 і рядкові
 * ідентифікатори, кожен — лише коли проходить свою схему. Зовнішнє поле, що
 * не пройшло, пропущене, а не кидок: збій журналу не змінює виклику.
 */
export function databaseOf(raw: unknown): DatabaseFields {
  const fields: DatabaseFields = {}
  const sqlstate = sqlstateOf(raw)
  if (sqlstate !== undefined) fields.sqlstate = sqlstate
  for (const key of DATABASE_FIELDS) {
    const value = readTextField(raw, key)
    if (
      value !== undefined &&
      databaseSchema.shape[key].safeParse(value).success
    ) {
      fields[key] = value
    }
  }
  return fields
}

/** Кинуте значення (помилка бази чи виняток): ідентифікатори — з нього ж. */
export const thrownDetail = (error: unknown): AttemptDetail => ({
  name: "runtime.database-error",
  database: databaseOf(error),
  error,
})

/** Аномалія відповіді бази: група без ідентифікаторів, причина — виняток з текстом. */
export const anomalyDetail = (text: string): AttemptDetail => ({
  name: "runtime.database-error",
  database: {},
  error: new Error(text),
})

// Область поточного виклику: вхід оболонки бере з неї пакет один раз, на
// створенні черги, а не на кожен запис — збережена ручка пише у свій виклик.
const calls = new AsyncLocalStorage<CallJournal>()

/**
 * Стан останньої транзакції виклику, як його пише кінець оболонки (Р-Ж2-1,
 * спека §5.3): `commit-sent` — `COMMIT` запису надіслано, кінця ще немає;
 * `begun` — `BEGIN` надіслано, `COMMIT` ні.
 */
export type TransactionState =
  "none" | "begun" | "commit-sent" | "committed" | "rolled_back" | "unknown"

/** Стан транзакції, як його читає подія: залишки `commit-sent` і `begun` — за правилом 4 спеки. */
export type EventTransactionState = Exclude<
  TransactionState,
  "begun" | "commit-sent"
>

/**
 * Пакет записів виклику: буфер до {@link CALL_DETAILS_MAX} подробиць і одна
 * доставка. Запис після доставки — нікуди.
 */
export class CallJournal {
  readonly #records: DiagnosticRecord[] = []
  #dropped = 0
  #delivered = false
  #transaction: TransactionState = "none"
  #attempt = 0
  #writes = false

  constructor(
    readonly callId: string,
    private readonly sink: DiagnosticSink
  ) {}

  /** Подробиця в буфер; понад межу — лише лік відкинутих. */
  write(detail: Detail): void {
    if (this.#delivered) return
    if (this.#records.length >= CALL_DETAILS_MAX) {
      this.#dropped++
      return
    }
    const { name, error, ...own } = detail as Detail & { error?: unknown }
    const event = this.#event(name, own)
    this.#records.push(
      "error" in detail ? { event, cause: causeOf(error) } : { event }
    )
  }

  /**
   * `BEGIN` пішов до порту (лише кінець оболонки): починається остання
   * транзакція виклику — її стан, номер спроби й ознака; `writes` — рядок
   * режиму `commitFailure: "judge"`. Спроба, що не надіслала `BEGIN`
   * (зокрема збій `connect` повтору), лишає факти попередньої; `none` —
   * лише коли виклик не надіслав жодного `BEGIN`.
   */
  beginTransaction(attempt: number, writes: boolean): void {
    this.#transaction = "begun"
    this.#attempt = attempt
    this.#writes = writes
  }

  /** Новий стан останньої транзакції; пише лише кінець оболонки. */
  markTransaction(state: TransactionState): void {
    this.#transaction = state
  }

  /**
   * Стан останньої транзакції для події: `commit-sent` без кінця — `unknown`,
   * `begun` без `COMMIT` — `rolled_back`. `attempt` — номер спроби, `writes` —
   * ознака «транзакція запису» (від кінця оболонки, не від імені методу).
   */
  get transaction(): {
    state: EventTransactionState
    attempt: number
    writes: boolean
    sent: boolean
  } {
    const raw = this.#transaction
    return {
      state:
        raw === "commit-sent"
          ? "unknown"
          : raw === "begun"
            ? "rolled_back"
            : raw,
      attempt: this.#attempt,
      writes: this.#writes,
      // `COMMIT` запису надіслано, а кінець не завершився: межа ставить `commitUnknown`.
      sent: raw === "commit-sent",
    }
  }

  /**
   * Окремий пакет того самого виклику: `afterCommit` і `defer` завершуються
   * після основного пакета (спека §5.2), тож мають власну доставку.
   */
  packet(): CallJournal {
    return new CallJournal(this.callId, this.sink)
  }

  /**
   * Єдина доставка: приймач — синхронно, поза кадром команди й поза
   * областю виклику, тож виклик рантайму з нього — нова команда. Виняток і
   * відмову приймача поглинаємо без очікування: приймач сам обробляє свої
   * збої, а результату виклику вони не змінюють.
   */
  deliver(): void {
    if (this.#delivered) return
    this.#delivered = true
    if (this.#dropped > 0) {
      this.#records.push({
        event: this.#event("runtime.buffer-overflow", {
          counts: { dropped: this.#dropped },
        }),
      })
    }
    // Порожній пакет нічого не каже: подію завершення додає Ж2.
    if (this.#records.length === 0) return
    const records: readonly DiagnosticRecord[] = [...this.#records]
    outsideCommand(() =>
      calls.exit(() => {
        try {
          Promise.resolve(this.sink(records)).catch(() => undefined)
        } catch {
          // приймач недоступний — виклик іде своїм шляхом
        }
      })
    )
  }

  #event(name: EventName, fields: Partial<DiagnosticEvent>): DiagnosticEvent {
    return {
      schema: 1,
      eventId: randomUUID(),
      time: new Date().toISOString(),
      name,
      severity: SEVERITY[name],
      source: "server",
      callId: this.callId,
      ...fields,
    }
  }
}

/**
 * Runs `work` as one runtime call: a fresh `callId` and buffer; the batch
 * goes to `sink` once, after `work` settled and before its result returns.
 */
export async function inCall<T>(
  sink: DiagnosticSink,
  work: () => Promise<T>
): Promise<T> {
  const journal = new CallJournal(randomUUID(), sink)
  try {
    return await calls.run(journal, work)
  } finally {
    journal.deliver()
  }
}

/**
 * Runs `work` outside every runtime call: work that outlives its call
 * (`afterCommit`, `defer`) must not find that call's journal, which may be
 * delivered already.
 */
export function outsideCall<T>(work: () => T): T {
  return calls.exit(work)
}

/** The journal of the current runtime call; a shell entry outside a call is a T3 defect. */
export function currentCall(): CallJournal {
  const journal = calls.getStore()
  if (journal === undefined) {
    throw new Error(
      "runtime call scope is missing: every runtime method runs in inCall (call-scope.ts)"
    )
  }
  return journal
}

/**
 * The default sink of T3: every `warn` and `error` event as one JSON line on
 * `console.error`, without the operator cause.
 */
export const defaultSink: DiagnosticSink = (records) => {
  for (const { event } of records) {
    if (event.severity === "warn" || event.severity === "error") {
      console.error(JSON.stringify(event))
    }
  }
}
