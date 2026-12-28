import { AsyncLocalStorage } from "node:async_hooks"
import type { z } from "zod"
import {
  COMMAND_ERROR_OUTCOME,
  CommandFailure,
  causeOf,
  countsSchema,
  databaseSchema,
  actorSchema,
  diagnosticEventSchema,
  initiatorSchema,
  isAnonymousClaimValue,
  readTextField,
  sessionClaimsSchema,
  sqlstateOf,
  type CommandError,
  type CommandErrorCode,
  type DiagnosticEvent,
  type DiagnosticRecord,
  type DiagnosticSink,
  type MetadataRef,
  type SessionClaims,
} from "simetra/model"
import { FILE_STORE_REASON_OUTCOME, FileStoreError } from "./file-store"
import { outsideCommand, type MarkTarget } from "./hook-context"
import {
  callFate,
  keptFate,
  withoutFate,
  type CallFacts,
  type MethodFate,
} from "./write-fate"

// Область виклику (спека журналу «Сервер» §5.2): кожен виклик
// рантайму має `callId` і буфер записів; приймач отримує пакет один раз, коли
// виклик завершився, поза транзакцією й кадром команди. Хоста всередині
// транзакції не кличе ніхто: запис — лише в буфер.

// Ідентифікатори журналу — власне посилання на генератор, узяте на
// завантаженні: підміна `crypto.randomUUID` для id рядків, які генерує T3
// (тести фаз), не має витрачатися на `callId` і `eventId`.
const webCrypto = globalThis.crypto
const { randomUUID: uuidOf } = webCrypto
export const randomUUID = (): string => uuidOf.call(webCrypto)

/** Місця буфера: 64 разом із зарезервованими — переповненням і `runtime.call` (Ж2). */
export const CALL_RECORDS_MAX = 64
/** Подробиці виклику: решта місць зарезервована. */
export const CALL_DETAILS_MAX = CALL_RECORDS_MAX - 2

/** Ідентифікатори помилки бази: лише поля, що пройшли схему групи. */
type DatabaseFields = NonNullable<DiagnosticEvent["database"]>

/**
 * Код аномалії: ядро в базі відповіло формою іншої збірки `simetra`. Текст
 * винятку типовий приймач не пише (ADR-0173), тож причину оператор бачить за
 * кодом.
 */
export const SAVE_SHAPE_MISMATCH = "runtime.save-shape-mismatch"

/**
 * Код аномалії: перелік цілей позначки назвав довідник, якого каталог хоста
 * не знає. UUID довідника подія несе в `object`.
 */
export const MARK_TARGET_UNKNOWN = "runtime.mark-target-unknown"

/** Закритий перелік кодів аномалій: довільний рядок міг би занести в журнал значення. */
export type AnomalyCode =
  typeof SAVE_SHAPE_MISMATCH | typeof MARK_TARGET_UNKNOWN

/**
 * Подробиця виклику: ім'я події, її власні поля й кинуте значення, з якого
 * будується причина для оператора. Поля виклику (`callId`) і подію будує
 * область, тож запис не кидає й не несе значень поза причиною.
 */
export type Detail =
  | {
      name: "runtime.database-error"
      attempt?: number
      code?: AnomalyCode
      object?: string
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
  | {
      name: "runtime.target-refused"
      attempt?: number
      object: string
      phase: number
      code: CommandErrorCode
      reason?: string
    }
  | { name: "runtime.internal-error"; attempt?: number; error: unknown }
  | { name: "runtime.late-action"; attempt?: number }
  | { name: "runtime.release-error"; attempt?: number; error: unknown }
  | { name: "runtime.after-commit-error"; error: unknown }
  | AppDetail

/**
 * Подія застосунку з `ctx.diagnose` (Р-Ж2-12): `input` — те, що передав хук,
 * тож перевіряє його область, а не тип. Назви події тут немає: вона з `input`.
 */
export interface AppDetail {
  name: "app.event"
  attempt?: number
  object: string
  phase: number
  input: unknown
}

/** Скільки подій `app.*` виклик приймає; решта — лише лік у `counts.dropped` події завершення. */
export const APP_EVENTS_MAX = 16

const APP_SEVERITIES: readonly unknown[] = ["debug", "info", "warn", "error"]

/** Подробиця спроби транзакції: черга додає номер спроби сама. */
export type AttemptDetail = Exclude<
  Detail,
  { name: "runtime.after-commit-error" }
>

type EventName =
  | Exclude<Detail["name"], "app.event">
  | "runtime.buffer-overflow"
  | "runtime.call"

// Рівень за іменем — правило виробника (спека §5.1, таблиця імен).
const SEVERITY = {
  // Подія завершення: `error` лише для `failed`, рівень ставить побудова події.
  "runtime.call": "info",
  "runtime.internal-error": "error",
  "runtime.database-error": "error",
  "runtime.hook-error": "error",
  // `warn`, а не `info`: назовні причину зведено, тож типовий приймач, який
  // пише від `warn`, — єдине місце, де оператор її побачить.
  "runtime.target-refused": "warn",
  "runtime.late-action": "warn",
  "runtime.release-error": "warn",
  "runtime.after-commit-error": "error",
  "runtime.buffer-overflow": "warn",
} as const satisfies Record<EventName, "info" | "warn" | "error">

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

/**
 * Кинуте значення (помилка бази чи виняток): ідентифікатори — з нього ж;
 * `code` — лише від місця, що назвало причину аномалії.
 */
export const thrownDetail = (
  error: unknown,
  code?: AnomalyCode,
  object?: string
): AttemptDetail => ({
  name: "runtime.database-error",
  ...(code === undefined ? {} : { code }),
  ...(object === undefined ? {} : { object }),
  database: databaseOf(error),
  error,
})

/**
 * Первинна відмова всередині фази цілі позначки: назовні йде зведена. Без
 * шляху, версії й id рядка. Причину `ctx.reject` пише застосунок, тож вона
 * входить лише за схемою поля: інакше приймач відкинув би всю подію.
 */
export const targetRefusedDetail = (
  target: MarkTarget,
  { code, reason }: CommandError
): AttemptDetail => ({
  name: "runtime.target-refused",
  object: target.object,
  phase: target.phase,
  code,
  ...(reason !== undefined &&
  diagnosticEventSchema.shape.reason.safeParse(reason).success
    ? { reason }
    : {}),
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
 * спека §5.3): `in-doubt` — `COMMIT` запису надіслано, кінця ще немає;
 * `begun` — `BEGIN` надіслано, `COMMIT` ні.
 */
export type TransactionState =
  "none" | "begun" | "in-doubt" | "committed" | "rolled_back" | "unknown"

/** Стан транзакції, як його читає подія: залишки `in-doubt` і `begun` — за правилом 4 спеки. */
export type EventTransactionState = Exclude<
  TransactionState,
  "begun" | "in-doubt"
>

/**
 * Контекст запиту виклику (Р-Ж2-9): перевірені примітиви, а не об'єкт
 * викликача; його несе кожна подія виклику, зокрема пакет `afterCommit`.
 */
export interface CallRequest {
  requestId: string
  traceId?: string
  spanId?: string
}

type Counts = NonNullable<DiagnosticEvent["counts"]>

/** Що межа знає про виклик методу рантайму (Р-Ж2-5): без нього подія завершення не будується. */
export interface CallSpec {
  method: string
  /** Клас методу для долі запису (спека журналу «Сервер» §5.3): лише `write*` несуть `fate`. */
  fate: MethodFate
  /** Claim анонімності провайдера: за ним `actor` бачить гостя. */
  anonymousClaim?: string
  request?: CallRequest
  /** Лічильники результату; кидок чи недійсне значення відкидають їх, виклик не змінюється. */
  countsOf?: (value: unknown) => Counts | undefined
  /**
   * Про що виклик, коли він удався: об'єкт і стала причина виклику. Відмова
   * називає свої `object` і `reason`, вони головніші.
   */
  subjectOf?: () => { object?: MetadataRef; reason?: string } | undefined
  /** Id об'єкта каталогу за посиланням помилки: подія несе id, не ім'я. */
  objectIdOf?: (ref: MetadataRef) => string | undefined
}

/**
 * Вид області (Р-Ж4-9): область виклику (`inCall`) чи пакет дії (`packet()`
 * для `afterCommit` і `defer`). Задає його той, хто створює журнал, — зі стану
 * не виводиться: від виду залежить, куди вкладений виклик доставляє пакет.
 */
export type ScopeKind = "call" | "packet"

/**
 * Пакет записів виклику: буфер до {@link CALL_DETAILS_MAX} подробиць і одна
 * доставка — приймачу чи, для виклику, вкладеного в область виклику, у буфер
 * зовнішньої області. Запис після доставки — нікуди.
 */
export class CallJournal {
  readonly #records: DiagnosticRecord[] = []
  #dropped = 0
  #delivered = false
  #appEvents = 0
  #appDropped = 0
  #transaction: TransactionState = "none"
  #attempt = 0
  #writes = false
  #writeCommitted = false
  #completion: DiagnosticEvent | undefined
  #claims: SessionClaims | undefined

  /**
   * `outer` — область виклику, у буфер якої йде пакет цього журналу замість
   * приймача (вкладений виклик, Р-Ж4-9); без неї — приймач.
   */
  constructor(
    readonly callId: string,
    private readonly sink: DiagnosticSink,
    readonly request: CallRequest = { requestId: randomUUID() },
    readonly kind: ScopeKind = "call",
    private readonly outer?: CallJournal
  ) {}

  /** Подробиця в буфер; понад межу — лише лік відкинутих. */
  write(detail: Detail): void {
    if (this.#delivered) return
    if (detail.name === "app.event") {
      this.#writeApp(detail)
      return
    }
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

  /** Скільки подій `app.*` відкинуто: недійсне ім'я чи рівень, понад {@link APP_EVENTS_MAX}. */
  get appDropped(): number {
    return this.#appDropped
  }

  /**
   * Подія застосунку в буфер. Ім'я лише з `app.`, рівень з переліку, не більше
   * {@link APP_EVENTS_MAX} на виклик — інакше подію не додано, лише лік.
   * Недійсні `attributes` відкидаються, подія лишається. Не кидає: хук може
   * передати що завгодно, у тому числі геттер, що кидає.
   */
  #writeApp(detail: AppDetail): void {
    try {
      const { input } = detail
      const field = (key: string): unknown =>
        typeof input === "object" && input !== null
          ? (input as Record<string, unknown>)[key]
          : undefined
      const name = field("name")
      const severity = field("severity")
      if (
        this.#appEvents >= APP_EVENTS_MAX ||
        typeof name !== "string" ||
        !name.startsWith("app.") ||
        !APP_SEVERITIES.includes(severity)
      ) {
        this.#appDropped++
        return
      }
      const base = {
        severity,
        ...(detail.attempt === undefined ? {} : { attempt: detail.attempt }),
        object: detail.object,
        phase: detail.phase,
      } as Partial<DiagnosticEvent>
      const attributes = field("attributes")
      const candidates = [
        ...(attributes === undefined
          ? []
          : [{ ...base, attributes } as Partial<DiagnosticEvent>]),
        base,
      ]
      for (const fields of candidates) {
        const event = this.#event(name, fields)
        // Схема подає копію атрибутів: геттер хука прочитано один раз.
        const parsed = diagnosticEventSchema.safeParse(event)
        if (!parsed.success) continue
        this.#appEvents++
        if (this.#records.length >= CALL_DETAILS_MAX) this.#dropped++
        else this.#records.push({ event: parsed.data })
        return
      }
      this.#appDropped++
    } catch {
      this.#appDropped++
    }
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

  /**
   * Claims, розібрані з тексту, який серіалізатор T3 віддає базі (Р-Ж2-10):
   * єдине джерело атрибуції. Лише ті, що проходять `sessionClaimsSchema`;
   * не кидає.
   */
  noteClaims(sent: unknown): void {
    try {
      const checked = sessionClaimsSchema.safeParse(sent)
      if (checked.success) this.#claims = checked.data
    } catch {
      // атрибуція не вдалася — виклик іде без `actor`
    }
  }

  /** Claims, які прийняв серіалізатор у цьому виклику; без них `actor` немає. */
  get claims(): SessionClaims | undefined {
    return this.#claims
  }

  /** Новий стан останньої транзакції; пише лише кінець оболонки. */
  markTransaction(state: TransactionState): void {
    this.#transaction = state
    // Стала ознака (§5.3): пізніша транзакція виклику, зокрема з відкатом, не
    // скасовує вже зафіксованого запису.
    if (state === "committed" && this.#writes) this.#writeCommitted = true
  }

  /**
   * Стан останньої транзакції для події: `in-doubt` без кінця — `unknown`,
   * `begun` без `COMMIT` — `rolled_back`. `attempt` — номер спроби, `writes` —
   * ознака «транзакція запису» (від кінця оболонки, не від імені методу).
   * `raw` і `writeCommitted` — факти для модуля долі ({@link CallFacts}).
   */
  get transaction(): CallFacts & {
    state: EventTransactionState
    attempt: number
    writes: boolean
    sent: boolean
  } {
    const raw = this.#transaction
    return {
      state:
        raw === "in-doubt" ? "unknown" : raw === "begun" ? "rolled_back" : raw,
      raw,
      writeCommitted: this.#writeCommitted,
      attempt: this.#attempt,
      writes: this.#writes,
      // `COMMIT` запису надіслано, а кінець не завершився: оголошеної відмови
      // тут немає, будь-яке значення — `command.internal`.
      sent: raw === "in-doubt",
    }
  }

  /**
   * Окремий пакет того самого виклику: `afterCommit` і `defer` завершуються
   * після основного пакета (спека §5.2), тож мають власну доставку.
   */
  packet(): CallJournal {
    return new CallJournal(this.callId, this.sink, this.request, "packet")
  }

  /**
   * Подія завершення в зарезервованому місці: остання в пакеті, після
   * `runtime.buffer-overflow`. Одна на виклик.
   */
  complete(event: DiagnosticEvent): void {
    this.#completion ??= event
  }

  /** Заготовка події цього виклику: спільні поля й контекст запиту. */
  eventOf(name: EventName, fields: Partial<DiagnosticEvent>): DiagnosticEvent {
    return this.#event(name, fields)
  }

  /**
   * Єдина доставка: приймач — синхронно, поза кадром команди й поза
   * областю виклику, тож виклик рантайму з нього — нова команда. Виняток і
   * відмову приймача поглинаємо без очікування: приймач сам обробляє свої
   * збої, а результату виклику вони не змінюють. Вкладений виклик віддає
   * пакет у буфер зовнішньої області: приймач посеред її транзакції не
   * кличеться (#896).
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
    if (this.#completion !== undefined) {
      this.#records.push({ event: this.#completion })
    }
    this.#send([...this.#records])
  }

  /**
   * Запис, що виник усередині цієї області, але не є подробицею рантайму
   * (подія обробника даних, якого покликав хук): іде в буфер, а не в приймач.
   * Місць немає — лише лік відкинутих; після доставки — прямо приймачу,
   * бо пакет уже пішов.
   */
  append(record: DiagnosticRecord): void {
    this.#take([record])
  }

  /**
   * Записи ззовні буфера — запис виробника чи пакет вкладеного виклику: до
   * доставки — у буфер під його межу, після — далі одним пакетом.
   */
  #take(records: readonly DiagnosticRecord[]): void {
    if (this.#delivered) {
      this.#send(records)
      return
    }
    for (const record of records) {
      if (this.#records.length >= CALL_DETAILS_MAX) this.#dropped++
      else this.#records.push(record)
    }
  }

  /** Вихід пакета: буфер зовнішньої області виклику, інакше приймач. */
  #send(records: readonly DiagnosticRecord[]): void {
    if (records.length === 0) return
    if (this.outer !== undefined) this.outer.#take(records)
    else deliverOutside(this.sink, records)
  }

  #event(name: string, fields: Partial<DiagnosticEvent>): DiagnosticEvent {
    return {
      ...diagnosticEventBase(this.request),
      name,
      severity: SEVERITY[name as EventName],
      callId: this.callId,
      ...fields,
    }
  }
}

/**
 * The one base of a diagnostic event: schema, `eventId`, time, source and the
 * request fields. The producer adds `name`, `severity` and the fields of its
 * row; a producer outside T3 calls this too and builds no base of its own
 * (Р-Ж4-17). Without a request (a host event outside a request) the request
 * fields are absent.
 */
// Р-Ж3-4: `callId` додає виробник; обробник даних його не має.
export function diagnosticEventBase(
  request: Partial<CallRequest> = {}
): Pick<
  DiagnosticEvent,
  "schema" | "eventId" | "time" | "source" | "requestId" | "traceId" | "spanId"
> {
  return {
    schema: 1,
    eventId: randomUUID(),
    time: new Date().toISOString(),
    source: "server",
    ...(request.requestId === undefined
      ? {}
      : { requestId: request.requestId }),
    ...(request.traceId === undefined ? {} : { traceId: request.traceId }),
    ...(request.spanId === undefined ? {} : { spanId: request.spanId }),
  }
}

/**
 * Необов'язкові поля події (Р-Ж3-4): кожне — лише коли проходить схему поля,
 * недійсне відкидається поодинці. Не кидає: поле, що не прочиталося, лишає
 * подію без нього.
 */
export function addOptional(
  event: DiagnosticEvent,
  fields: () => Partial<DiagnosticEvent>
): void {
  try {
    for (const [key, value] of Object.entries(fields())) {
      const field = (diagnosticEventSchema.shape as Record<string, z.ZodType>)[
        key
      ]
      if (value !== undefined && field?.safeParse(value).success === true) {
        Object.assign(event, { [key]: value })
      }
    }
  } catch {
    // поле не прочитано — подія без нього
  }
}

/**
 * Тіло доставки (Р-Ж3-4): приймач — синхронно, поза кадром команди й поза
 * областю виклику; виняток і відмову приймача поглинаємо без очікування.
 */
function deliverOutside(
  sink: DiagnosticSink,
  records: readonly DiagnosticRecord[]
): void {
  if (records.length === 0) return
  outsideCommand(() =>
    calls.exit(() => {
      try {
        Promise.resolve(sink(records)).catch(() => undefined)
      } catch {
        // приймач недоступний — виклик іде своїм шляхом
      }
    })
  )
}

/**
 * The one way to deliver a diagnostic record from outside the runtime (the
 * data handler, the MCP entry, host events). Inside a runtime call scope the
 * record goes into that call's buffer and leaves with its packet; outside a
 * scope the sink is called outside the command frame, and its exception or
 * rejection is swallowed. Never call a `DiagnosticSink` directly.
 */
// Р-Ж4-15: єдиний вихід доставки для виробників поза T3 — інакше кожен
// будує власне поглинання збою приймача.
export function emitDiagnostic(
  sink: DiagnosticSink,
  record: DiagnosticRecord
): void {
  const scope = calls.getStore()
  if (scope !== undefined) scope.append(record)
  else deliverOutside(sink, [record])
}

/**
 * Runs `work` as one runtime call: a fresh `callId` and buffer; the batch
 * goes to `sink` once, after `work` settled and before its result returns.
 * A call nested in another call scope hands its batch to the buffer of that
 * scope instead, under its limit (Р-Ж4-9); a call from an action packet
 * delivers its own. With a `spec` the call is a method of the runtime: it
 * ends with one `runtime.call` event and crosses the call boundary (Р-Ж2-5,
 * Р-Ж2-6).
 */
export async function inCall<T>(
  sink: DiagnosticSink,
  work: () => Promise<T>,
  spec?: CallSpec
): Promise<T> {
  const active = calls.getStore()
  const journal = new CallJournal(
    randomUUID(),
    sink,
    spec?.request,
    "call",
    active?.kind === "call" ? active : undefined
  )
  const started = performance.now()
  try {
    const value = await calls.run(journal, work)
    if (spec !== undefined) {
      journal.complete(
        completionOf(journal, spec, started, { ok: true, value })
      )
    }
    return value
  } catch (error) {
    if (spec === undefined) throw error
    const thrown = boundary(journal, error, spec.fate)
    journal.complete(
      completionOf(journal, spec, started, { ok: false, thrown })
    )
    throw thrown
  } finally {
    journal.deliver()
  }
}

/**
 * Claims, що серіалізатор T3 віддав базі, — в область поточного виклику.
 * Поза викликом і за будь-якого збою — нічого: атрибуція не змінює виклику.
 */
export function noteSentClaims(sent: unknown): void {
  try {
    calls.getStore()?.noteClaims(sent)
  } catch {
    // атрибуція не вдалася
  }
}

/**
 * The `actor` of a diagnostic event from session claims — the one builder,
 * also for producers outside the runtime. `system` → `system`,
 * `principal_key` → `machine`, `act` → `agent`, the provider's anonymity
 * claim → `anonymous`, otherwise `human`. Each field is set only when it
 * passes its own schema: a `sub` that is not a UUID (an email) is valid for a
 * provider but never goes into an event.
 */
// Р-Ж4-17: єдиний будівник `actor` — MCP-вхід і шаблон не тримають копій.
export function diagnosticActorOf(
  claims: SessionClaims,
  anonymousClaim?: string
): DiagnosticEvent["actor"] {
  const raw = claims as Record<string, unknown>
  const has = (key: string) => Object.hasOwn(raw, key) && raw[key] !== undefined
  const kind = has("system")
    ? "system"
    : has("principal_key")
      ? "machine"
      : has("act")
        ? "agent"
        : anonymousClaim !== undefined &&
            has(anonymousClaim) &&
            isAnonymousClaimValue(raw[anonymousClaim])
          ? "anonymous"
          : "human"
  const fields: Record<string, unknown> = { kind }
  const accept = (key: keyof typeof actorSchema.shape, value: unknown) => {
    if (value !== undefined && actorSchema.shape[key].safeParse(value).success)
      fields[key] = value
  }
  accept("userId", claims.sub)
  if (kind === "agent") accept("agentClient", claims.act?.sub)
  accept("pin", claims.pin)
  if (has("initiator")) {
    const initiator = initiatorSchema.safeParse(raw.initiator)
    if (initiator.success) fields.initiator = initiator.data
  }
  return fields as DiagnosticEvent["actor"]
}

/** Класифікація безпечна для відкликаного `Proxy`: її виняток — «не клас». */
function safely<T>(test: () => T | undefined): T | undefined {
  try {
    return test()
  } catch {
    return undefined
  }
}

const failureOf = (value: unknown) =>
  safely(() => (value instanceof CommandFailure ? value : undefined))
const storeErrorOf = (value: unknown) =>
  safely(() => (value instanceof FileStoreError ? value : undefined))

/**
 * Межа виклику (Р-Ж2-6): оголошена відмова виходить як є; стан транзакції
 * старший за клас винятку — після надісланого `COMMIT` будь-яке значення дає
 * `command.internal`. `FileStoreError` — помилка звірки й прив'язки сховища
 * поза моделлю долі: метод поза моделлю пропускає її як є, а метод запису
 * судить як неоголошений виняток за станом виклику. Долю помилки методу
 * запису ставить модуль долі ({@link fated}). Не кидає.
 */
function boundary(
  journal: CallJournal,
  error: unknown,
  method: MethodFate
): unknown {
  const transaction = journal.transaction
  const failure = failureOf(error)
  const store =
    failure === undefined && method === "outside"
      ? storeErrorOf(error)
      : undefined
  if (!transaction.sent) {
    if (failure !== undefined) return fated(failure, method, transaction, true)
    if (store !== undefined) return error
  }
  journal.write({
    name: "runtime.internal-error",
    ...(transaction.state === "none" ? {} : { attempt: transaction.attempt }),
    error,
  })
  return fated(
    new CommandFailure({ code: "command.internal" }),
    method,
    transaction,
    false
  )
}

/**
 * Помилка з долею (спека журналу «Сервер» §5.3): метод запису — з полем
 * `fate` модуля долі, поза моделлю — без поля. Новий екземпляр, а не запис у
 * помилку: оголошені відмови T3 — спільні константи, і доля одного виклику
 * інакше перейшла б на наступні.
 */
function fated(
  failure: CommandFailure,
  method: MethodFate,
  facts: CallFacts,
  declared: boolean
): CommandFailure {
  try {
    const { error } = failure
    if (method === "outside") {
      return error.fate === undefined
        ? failure
        : new CommandFailure(withoutFate(error))
    }
    const fate = keptFate(error.fate, callFate(method, facts, declared))
    return fate === error.fate
      ? failure
      : new CommandFailure({ ...error, fate })
  } catch {
    // Помилка, що не читається (`Proxy` у полі): відмова без її полів, доля —
    // як у неоголошеного винятку.
    return new CommandFailure({
      code: "command.internal",
      ...(method === "outside" ? {} : { fate: callFate(method, facts, false) }),
    })
  }
}

type CallEnd = { ok: true; value: unknown } | { ok: false; thrown: unknown }

/**
 * Подія завершення. Не кидає: обов'язкові поля — з власних значень, кожне
 * необов'язкове читається окремо й відкидається поодинці.
 */
function completionOf(
  journal: CallJournal,
  spec: CallSpec,
  started: number,
  end: CallEnd
): DiagnosticEvent {
  const { state, attempt } = journal.transaction
  const failure = end.ok ? undefined : failureOf(end.thrown)
  const store =
    end.ok || failure !== undefined ? undefined : storeErrorOf(end.thrown)
  const code = safely(() => failure?.error.code)
  const outcome: "ok" | "refused" | "failed" = end.ok
    ? "ok"
    : (safely(() =>
        failure !== undefined && code !== undefined
          ? COMMAND_ERROR_OUTCOME[code]
          : store !== undefined
            ? FILE_STORE_REASON_OUTCOME[store.reason]
            : undefined
      ) ?? "failed")
  const event = journal.eventOf("runtime.call", {
    severity: outcome === "failed" ? "error" : "info",
    method: spec.method,
    outcome,
    transaction: state,
    durationMs: Math.max(0, Math.floor(performance.now() - started)),
  })
  const optional = (fields: () => Partial<DiagnosticEvent>): void =>
    addOptional(event, fields)
  if (state !== "none") optional(() => ({ attempt }))
  optional(() => {
    const ref = spec.subjectOf?.()?.object
    return ref === undefined ? {} : { object: spec.objectIdOf?.(ref) }
  })
  if (end.ok) optional(() => ({ reason: spec.subjectOf?.()?.reason }))
  if (failure !== undefined) {
    optional(() => ({ code: failure.error.code }))
    optional(() => ({ reason: failure.error.reason }))
    optional(() => ({ operation: failure.error.operation }))
    optional(() => {
      const ref = failure.error.object
      return ref === undefined ? {} : { object: spec.objectIdOf?.(ref) }
    })
  }
  if (store !== undefined) optional(() => ({ reason: store.reason }))
  optional(() => {
    const claims = journal.claims
    return claims === undefined
      ? {}
      : { actor: diagnosticActorOf(claims, spec.anonymousClaim) }
  })
  // Лічильники результату й `dropped` судяться окремо: недійсний лічильник
  // результату не забирає в оператора лік відкинутих подій застосунку.
  const valid = (counts: object | undefined) =>
    counts !== undefined &&
    Object.keys(counts).length > 0 &&
    countsSchema.safeParse(counts).success
      ? counts
      : undefined
  const resultCounts = valid(
    end.ok && spec.countsOf !== undefined
      ? safely(() => spec.countsOf!(end.value))
      : undefined
  )
  const droppedCounts = valid(
    journal.appDropped > 0 ? { dropped: journal.appDropped } : undefined
  )
  // Скільки причин мала відмова: самих кодів, місць і текстів подія не несе.
  const problemCounts = valid(
    safely(() => {
      const count = failure?.error.problems?.length
      return count === undefined ? undefined : { count }
    })
  )
  const counts = { ...resultCounts, ...problemCounts, ...droppedCounts }
  if (Object.keys(counts).length > 0) {
    event.counts = counts
  }
  return event
}

/**
 * Runs `work` as the scope of `journal`: the packet of `afterCommit` while
 * its actions run, so a misused `ctx` in an action lands in that packet.
 */
export function inPacket<T>(journal: CallJournal, work: () => T): T {
  return calls.run(journal, work)
}

/** The journal of the current scope, if any (never throws). */
export function activeCall(): CallJournal | undefined {
  return calls.getStore()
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
