import { z } from "zod"
import type { CommandErrorCode } from "./errors"
import { OBJECT_OPERATIONS } from "./operation"

// Подія діагностики (спека журналу «Сервер» §5.1). T0: лише `zod`, без API
// Node, тож схема працює й у браузері, який надсилає події `client.error`.

/**
 * Граматика імені інструмента агента (вхід MCP): одне місце для T0-схеми події
 * й MCP-входу.
 */
export const AGENT_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

/**
 * Сталий замінник імені інструмента поза граматикою чи поза каталогом: текст
 * абонента в журнал не йде.
 */
export const AGENT_TOOL_INVALID = "<invalid>"

/**
 * Шаблон імені простору, яким володіють застосунок і хост (`app.`, `host.`).
 * Межа довжини обов'язкова: ім'я йде в журнал як є.
 */
export const DIAGNOSTIC_OPEN_NAME_PATTERN = /^(app|host)\.[a-z][a-z0-9-]{0,62}$/

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const CODE_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/
const REASON_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
const ATTRIBUTE_KEY_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/
const ATTRIBUTES_MAX = 16
const FRAMES_MAX = 5
// Кадр `<файл>:<рядок>:<колонка>`; `?` і `#` — місце, де в адресі живе секрет.
const FRAME_PATTERN = /^[^?#\s]+:\d+:\d+$/
// Шаблон маршруту хоста: сирий шлях із секретом (`@`, `?`, `#`, пробіл) не
// проходить.
const ROUTE_PATTERN = /^[^\s@?#]{1,128}$/

/**
 * Правило кожного поля й групи схеми події: одна таблиця, з якої будується
 * повідомлення відмови поля («що не так, правило, виправлення, код»). Ключ —
 * шлях поля, як у `DIAGNOSTIC_FIELD_CLASSES`, плюс самі групи.
 */
export const DIAGNOSTIC_FIELD_RULES: Readonly<Record<string, string>> = {
  event: "an object with only the fields of the event schema",
  schema: "the number 1",
  eventId: "a UUID",
  time: "an ISO 8601 UTC time with milliseconds, like 2026-12-18T10:00:00.123Z",
  name: "a lowercase event name of up to 80 characters from the name table",
  severity: "one of debug, info, warn, error",
  source: "server or browser",
  requestId: "1 to 64 characters of A-Z a-z 0-9 . _ -",
  traceId: "32 lowercase hex characters, not all zeros",
  spanId: "16 lowercase hex characters, not all zeros",
  callId: "a UUID",
  attempt: "an integer of at least 1",
  method:
    "an identifier of 1 to 64 letters or digits starting with a lowercase letter",
  outcome: "one of ok, refused, failed",
  transaction: "one of committed, rolled_back, unknown, none",
  durationMs: "an integer of at least 0",
  code: "a stable code like command.internal, up to 64 characters",
  reason: "1 to 64 characters of A-Z a-z 0-9 . _ : -",
  object: "a UUID",
  operation: "an object operation action from OBJECT_OPERATIONS",
  phase: "an integer of at least 0",
  actor: "an object with kind and optional userId, agentClient, pin, initiator",
  "actor.kind": "one of human, agent, machine, system, anonymous",
  "actor.userId": "a UUID",
  "actor.agentClient": "1 to 512 characters",
  "actor.pin": "a UUID",
  "actor.initiator": "an object with userId or job",
  "actor.initiator.userId": "a UUID",
  "actor.initiator.job": "a lowercase identifier of up to 64 characters",
  counts: "an object of the known counters",
  database: "an object of sqlstate, schema, table, column, constraint",
  "database.sqlstate": "5 characters of 0-9 A-Z",
  "database.schema": "a string of up to 63 characters",
  "database.table": "a string of up to 63 characters",
  "database.column": "a string of up to 63 characters",
  "database.constraint": "a string of up to 63 characters",
  agent: "an object of tool and inputHash",
  "agent.tool":
    "a tool name of 1 to 128 characters of A-Z a-z 0-9 _ . - or <invalid>",
  "agent.inputHash": "64 lowercase hex characters",
  http: "an object of route and status",
  "http.route":
    "a route template of up to 128 characters without spaces, @, ? or #",
  "http.status": "an integer",
  client: "an object of kind and the optional client fields",
  "client.kind": "one of error, unhandled-rejection, render, router, snapshot",
  "client.errorName": "a string of up to 64 characters",
  "client.fingerprint": "64 lowercase hex characters",
  "client.frames": "at most 5 frames",
  "client.frames[]":
    "<file>:<line>:<column> of up to 256 characters without ? or #",
  "client.build": "a string of up to 64 characters",
  "client.clientTime": "an ISO 8601 UTC time",
  "client.lastResponseId": "1 to 64 characters of A-Z a-z 0-9 . _ -",
  attributes: "an object of up to 16 keys",
  "attributes.*":
    "a string of up to 256 characters, a finite number or a boolean",
}

/** Повідомлення відмови поля: що не так, правило, виправлення, код. */
const refusal = (path: string) => ({
  error: () =>
    `Field ${path} is invalid: it must be ${DIAGNOSTIC_FIELD_RULES[path]}. Set ${path} to ${DIAGNOSTIC_FIELD_RULES[path]}, or omit it. (diagnostic.value-invalid)`,
})
const COUNT_RULE = "an integer of at least 0"
const countRefusal = (key: string) => ({
  error: () =>
    `Field counts.${key} is invalid: it must be ${COUNT_RULE}. Set counts.${key} to ${COUNT_RULE}, or omit it. (diagnostic.value-invalid)`,
})
const e = refusal

const guid = (path: string) => z.guid(e(path))
const nonNegativeInt = (path: string) => z.int(e(path)).min(0, e(path))
const countField = (key: string) =>
  z.int(countRefusal(key)).min(0, countRefusal(key)).optional()
const sha256Hex = (path: string) =>
  z.string(e(path)).regex(/^[0-9a-f]{64}$/, e(path))

/** Ініціатор службового виклику: `{ userId?, job? }`, хоча б одне поле. */
export const initiatorSchema = z
  .strictObject(
    {
      userId: guid("actor.initiator.userId").optional(),
      job: z
        .string(e("actor.initiator.job"))
        .regex(/^[a-z][a-z0-9.-]{0,63}$/, e("actor.initiator.job"))
        .optional(),
    },
    e("actor.initiator")
  )
  .refine((value) => value.userId !== undefined || value.job !== undefined, {
    message:
      "Initiator has neither userId nor job: it must name at least one. Set userId (a UUID) or job (lowercase identifier). (diagnostic.initiator-empty)",
  })

/** Атрибуція події: хто діяв. Людина — лише UUID, ніколи ім'я чи email. */
export const actorSchema = z.strictObject(
  {
    kind: z.enum(
      ["human", "agent", "machine", "system", "anonymous"],
      e("actor.kind")
    ),
    userId: guid("actor.userId").optional(),
    agentClient: z
      .string(e("actor.agentClient"))
      .min(1, e("actor.agentClient"))
      .max(512, e("actor.agentClient"))
      .optional(),
    pin: guid("actor.pin").optional(),
    initiator: initiatorSchema.optional(),
  },
  e("actor")
)

/** Лічильники події: назви полів закриті. */
export const countsSchema = z.strictObject(
  {
    operations: countField("operations"),
    phases: countField("phases"),
    rows: countField("rows"),
    parts: countField("parts"),
    partsFailed: countField("partsFailed"),
    dropped: countField("dropped"),
    limit: countField("limit"),
    count: countField("count"),
    objects: countField("objects"),
    views: countField("views"),
    ageMs: countField("ageMs"),
  },
  e("counts")
)

const dbName = (path: string) => z.string(e(path)).max(63, e(path)).optional()

/** Ідентифікатори помилки бази; значення помилки сюди не потрапляє. */
export const databaseSchema = z.strictObject(
  {
    sqlstate: z
      .string(e("database.sqlstate"))
      .regex(/^[0-9A-Z]{5}$/, e("database.sqlstate"))
      .optional(),
    schema: dbName("database.schema"),
    table: dbName("database.table"),
    column: dbName("database.column"),
    constraint: dbName("database.constraint"),
  },
  e("database")
)

/** Виклик інструмента агента. Ім'я поза граматикою — `<invalid>`. */
export const agentSchema = z.strictObject(
  {
    tool: z
      .union(
        [
          z.literal(AGENT_TOOL_INVALID),
          z
            .string(e("agent.tool"))
            .regex(AGENT_TOOL_NAME_PATTERN, e("agent.tool")),
        ],
        e("agent.tool")
      )
      .optional(),
    inputHash: sha256Hex("agent.inputHash").optional(),
  },
  e("agent")
)

/** Межа хоста: шаблон маршруту (не сирий шлях) і статус. */
export const httpSchema = z.strictObject(
  {
    route: z
      .string(e("http.route"))
      .regex(ROUTE_PATTERN, e("http.route"))
      .optional(),
    status: z.int(e("http.status")).optional(),
  },
  e("http")
)

/** Помилка браузера (недовірене джерело): без тексту повідомлення. */
export const clientSchema = z.strictObject(
  {
    kind: z.enum(
      ["error", "unhandled-rejection", "render", "router", "snapshot"],
      e("client.kind")
    ),
    errorName: z
      .string(e("client.errorName"))
      .max(64, e("client.errorName"))
      .optional(),
    fingerprint: sha256Hex("client.fingerprint").optional(),
    frames: z
      .array(
        z
          .string(e("client.frames[]"))
          .max(256, e("client.frames[]"))
          .regex(FRAME_PATTERN, e("client.frames[]")),
        e("client.frames")
      )
      .max(FRAMES_MAX, e("client.frames"))
      .optional(),
    build: z.string(e("client.build")).max(64, e("client.build")).optional(),
    clientTime: z.iso.datetime(e("client.clientTime")).optional(),
    lastResponseId: z
      .string(e("client.lastResponseId"))
      .regex(REQUEST_ID_PATTERN, e("client.lastResponseId"))
      .optional(),
  },
  e("client")
)

/**
 * Поле виробника: до 16 ключів. Значення подій `app.*` і `host.*` платформа не
 * фільтрує, граматики значень немає — застосунок чи хост гарантує, що там лише
 * ідентифікатори (клас `producer` у `DIAGNOSTIC_FIELD_CLASSES`). Платформні
 * події `journal.*` пишуть сюди лише власні значення (ім'я помилки,
 * перелічення).
 */
export const attributesSchema = z
  .record(
    z.string(e("attributes")).regex(ATTRIBUTE_KEY_PATTERN, e("attributes")),
    z.union(
      [z.string().max(256), z.number().finite(), z.boolean()],
      e("attributes.*")
    ),
    e("attributes")
  )
  .refine((value) => Object.keys(value).length <= ATTRIBUTES_MAX, {
    message: `Attributes has more than ${ATTRIBUTES_MAX} keys: an event carries at most ${ATTRIBUTES_MAX}. Drop the extra keys. (diagnostic.attributes-too-many)`,
  })

/** Ім'я з переліку нижче; рядок таблиці шукається лише за власним ключем. */
type NameRule = {
  /** Обов'язкові шляхи: поле верхнього рівня чи `група.підполе`. */
  readonly required: readonly string[]
  /** Дозволені також: поле, група цілком (`client`) чи `група.підполе`. */
  readonly allowed: readonly string[]
}

const TRACE = ["requestId", "traceId", "spanId"] as const

/**
 * Таблиця імен подій: ім'я → обов'язкові й дозволені поля та підполя груп.
 * Рядки `data.<вид>` — таблиця частини «Хост» §5.6; ключі `app.*` і `host.*` —
 * рядки відкритих просторів за `DIAGNOSTIC_OPEN_NAME_PATTERN`.
 */
export const DIAGNOSTIC_EVENT_NAMES = {
  "runtime.call": {
    required: ["callId", "method", "outcome", "transaction", "durationMs"],
    allowed: [
      ...TRACE,
      "attempt",
      "actor",
      "code",
      "reason",
      "object",
      "operation",
      "counts",
    ],
  },
  "runtime.database-error": {
    required: ["callId", "database"],
    allowed: [...TRACE, "code", "attempt", "object", "operation", "phase"],
  },
  "runtime.hook-error": {
    required: ["callId", "attempt", "object", "phase"],
    allowed: [...TRACE, "operation"],
  },
  "runtime.late-action": {
    required: ["callId"],
    allowed: [...TRACE, "attempt"],
  },
  "runtime.release-error": {
    required: ["callId"],
    allowed: [...TRACE, "attempt"],
  },
  "runtime.after-commit-error": {
    required: ["callId"],
    allowed: [...TRACE],
  },
  "runtime.buffer-overflow": {
    required: ["callId", "counts.dropped"],
    allowed: [...TRACE],
  },
  "app.*": {
    required: ["callId"],
    allowed: [
      ...TRACE,
      "attempt",
      "object",
      "operation",
      "phase",
      "attributes",
    ],
  },
  "data.request": {
    required: ["requestId", "outcome", "durationMs"],
    allowed: ["traceId", "spanId", "code", "reason", "actor"],
  },
  "data.transport-failed": {
    required: [],
    allowed: ["requestId", "actor"],
  },
  "data.full-truncated": {
    required: ["object", "counts.limit"],
    allowed: ["requestId", "actor"],
  },
  "data.late-response": {
    required: [],
    allowed: ["reason", "object", "requestId", "actor"],
  },
  "data.listener-failed": {
    required: [],
    allowed: ["requestId", "actor"],
  },
  "data.removed-restored": {
    required: ["object", "counts.count"],
    allowed: ["requestId", "actor"],
  },
  "data.horizon-hidden": {
    required: ["object", "counts.count"],
    allowed: ["requestId", "actor"],
  },
  "data.rights-failed": {
    required: [],
    allowed: ["requestId", "actor"],
  },
  "data.stale-age": {
    required: ["counts.ageMs", "object"],
    allowed: ["requestId", "actor"],
  },
  "data.revalidate-burst": {
    required: ["counts.objects", "counts.views"],
    allowed: ["requestId", "actor"],
  },
  "agent.call": {
    required: ["requestId", "agent", "outcome", "durationMs", "actor"],
    allowed: ["code", "counts.rows"],
  },
  "client.error": {
    required: ["client.kind", "client.fingerprint"],
    allowed: ["client", "counts.count", "http.route", "requestId", "actor"],
  },
  "host.*": {
    required: [],
    allowed: [...TRACE, "http", "code", "attributes"],
  },
  "journal.dropped": {
    required: ["counts.dropped", "attributes.source", "attributes.kind"],
    allowed: [],
  },
  "journal.export-failed": {
    required: [],
    allowed: ["http.status", "attributes.error"],
  },
  "journal.full-mode": {
    required: [],
    allowed: [],
  },
} as const satisfies Record<string, NameRule>

const NAME_TABLE: Readonly<Record<string, NameRule>> = DIAGNOSTIC_EVENT_NAMES

/** Рядок таблиці імен для імені події; `undefined` — ім'я поза переліком. */
export const diagnosticNameRule = (name: unknown): NameRule | undefined => {
  if (typeof name !== "string") return undefined
  // Лише власний ключ: `constructor`, `__proto__` не мають бути рядком.
  if (Object.hasOwn(NAME_TABLE, name) && !name.includes("*")) {
    return NAME_TABLE[name]
  }
  const match = DIAGNOSTIC_OPEN_NAME_PATTERN.exec(name)
  return match === null ? undefined : NAME_TABLE[`${match[1]}.*`]
}

const GROUPS = [
  "counts",
  "attributes",
  "client",
  "http",
  "database",
  "agent",
] as const
const BASE_FIELDS = new Set([
  "schema",
  "eventId",
  "time",
  "name",
  "severity",
  "source",
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Відмова за таблицею імен; `undefined` — подія відповідає рядку імені. */
const nameTableRefusal = (
  event: Record<string, unknown>
): { path: string[]; message: string }[] => {
  const rule = diagnosticNameRule(event["name"])
  if (rule === undefined) {
    return [
      {
        path: ["name"],
        message: `Event name is not in the table: only platform names and app.<name> or host.<name> are allowed. Use a name from DIAGNOSTIC_EVENT_NAMES, or app./host. with a lowercase name of up to 63 characters. (diagnostic.name-unknown)`,
      },
    ]
  }
  const name = String(event["name"])
  const allowed = new Set([...rule.required, ...rule.allowed])
  const list = [...allowed].join(", ") || "none"
  const issues: { path: string[]; message: string }[] = []
  const forbid = (path: string[]) =>
    issues.push({
      path,
      message: `Field ${path.join(".")} is not allowed for event ${name}: a name allows only its own fields. Allowed: ${list}; remove ${path.join(".")}. (diagnostic.field-forbidden)`,
    })
  for (const key of Object.keys(event)) {
    if (BASE_FIELDS.has(key) || event[key] === undefined) continue
    if (!(GROUPS as readonly string[]).includes(key)) {
      if (!allowed.has(key)) forbid([key])
      continue
    }
    if (allowed.has(key)) continue
    const group = event[key]
    const subs = isRecord(group) ? Object.keys(group) : []
    const anyAllowed = [...allowed].some((p) => p.startsWith(`${key}.`))
    if (!anyAllowed) {
      forbid([key])
      continue
    }
    for (const sub of subs) {
      if (!allowed.has(`${key}.${sub}`)) forbid([key, sub])
    }
  }
  for (const path of rule.required) {
    const [head, sub] = path.split(".") as [string, string | undefined]
    const value = event[head]
    const present =
      sub === undefined
        ? value !== undefined
        : isRecord(value) && value[sub] !== undefined
    if (!present) {
      issues.push({
        path: sub === undefined ? [head] : [head, sub],
        message: `Field ${path} is missing for event ${name}: the name requires it. Required: ${rule.required.join(", ") || "none"}; add ${path}. (diagnostic.field-missing)`,
      })
    }
  }
  if (name === "journal.dropped") {
    const attributes = event["attributes"]
    const kind = isRecord(attributes) ? attributes["kind"] : undefined
    if (kind !== undefined && kind !== "queue" && kind !== "intake") {
      issues.push({
        path: ["attributes", "kind"],
        message: `attributes.kind of journal.dropped is not queue or intake: the kind names where events were dropped. Use "queue" or "intake". (diagnostic.value-invalid)`,
      })
    }
  }
  return issues
}

/**
 * Подія діагностики. Один `strictObject` загальних полів і всіх груп; що саме
 * ім'я вимагає й дозволяє, судить таблиця `DIAGNOSTIC_EVENT_NAMES`. Рівень за
 * іменем і перехресні правила `runtime.call` судить виробник, не схема.
 * Виробник перевіряє поле з зовнішнього джерела схемою цього поля й не
 * включає значення, що не пройшло.
 */
export const diagnosticEventSchema = z
  .strictObject(
    {
      schema: z.literal(1, e("schema")),
      eventId: guid("eventId"),
      time: z.iso.datetime({ precision: 3, ...e("time") }),
      name: z.string(e("name")).regex(/^[a-z][a-z0-9.-]{0,79}$/, e("name")),
      severity: z.enum(["debug", "info", "warn", "error"], e("severity")),
      source: z.enum(["server", "browser"], e("source")),
      requestId: z
        .string(e("requestId"))
        .regex(REQUEST_ID_PATTERN, e("requestId"))
        .optional(),
      traceId: z
        .string(e("traceId"))
        .regex(/^(?!0{32}$)[0-9a-f]{32}$/, e("traceId"))
        .optional(),
      spanId: z
        .string(e("spanId"))
        .regex(/^(?!0{16}$)[0-9a-f]{16}$/, e("spanId"))
        .optional(),
      callId: guid("callId").optional(),
      attempt: z.int(e("attempt")).min(1, e("attempt")).optional(),
      actor: actorSchema.optional(),
      // Граматика, не перелік: T0 не бачить `CommandRuntime`.
      method: z
        .string(e("method"))
        .regex(/^[a-z][A-Za-z0-9]{0,63}$/, e("method"))
        .optional(),
      outcome: z.enum(["ok", "refused", "failed"], e("outcome")).optional(),
      transaction: z
        .enum(["committed", "rolled_back", "unknown", "none"], e("transaction"))
        .optional(),
      durationMs: nonNegativeInt("durationMs").optional(),
      code: z
        .string(e("code"))
        .max(64, e("code"))
        .regex(CODE_PATTERN, e("code"))
        .optional(),
      reason: z
        .string(e("reason"))
        .regex(REASON_PATTERN, e("reason"))
        .optional(),
      object: guid("object").optional(),
      operation: z.enum(OBJECT_OPERATIONS, e("operation")).optional(),
      phase: nonNegativeInt("phase").optional(),
      counts: countsSchema.optional(),
      database: databaseSchema.optional(),
      agent: agentSchema.optional(),
      http: httpSchema.optional(),
      client: clientSchema.optional(),
      attributes: attributesSchema.optional(),
    },
    e("event")
  )
  .superRefine((event, ctx) => {
    // У zod 4 перевірка біжить і після провалу окремого поля: значення можуть
    // бути не того типу.
    if (!isRecord(event)) return
    for (const issue of nameTableRefusal(event)) {
      ctx.addIssue({ code: "custom", ...issue })
    }
  })

export type DiagnosticEvent = z.infer<typeof diagnosticEventSchema>

/**
 * Клас поля (ADR-0173): `identifier` — будь-де; `producer` — поле виробника,
 * застосунок чи хост гарантує, що там лише ідентифікатори, платформа не
 * фільтрує. Класи `value` і `secret` у схемі події заборонені. Ключ — шлях
 * поля; `[]` — елемент масиву, `*` — довільний ключ запису.
 */
export const DIAGNOSTIC_FIELD_CLASSES = {
  schema: "identifier",
  eventId: "identifier",
  time: "identifier",
  name: "identifier",
  severity: "identifier",
  source: "identifier",
  requestId: "identifier",
  traceId: "identifier",
  spanId: "identifier",
  callId: "identifier",
  attempt: "identifier",
  method: "identifier",
  outcome: "identifier",
  transaction: "identifier",
  durationMs: "identifier",
  code: "identifier",
  reason: "identifier",
  object: "identifier",
  operation: "identifier",
  phase: "identifier",
  "actor.kind": "identifier",
  "actor.userId": "identifier",
  "actor.agentClient": "identifier",
  "actor.pin": "identifier",
  "actor.initiator.userId": "identifier",
  "actor.initiator.job": "identifier",
  "counts.operations": "identifier",
  "counts.phases": "identifier",
  "counts.rows": "identifier",
  "counts.parts": "identifier",
  "counts.partsFailed": "identifier",
  "counts.dropped": "identifier",
  "counts.limit": "identifier",
  "counts.count": "identifier",
  "counts.objects": "identifier",
  "counts.views": "identifier",
  "counts.ageMs": "identifier",
  "database.sqlstate": "identifier",
  "database.schema": "identifier",
  "database.table": "identifier",
  "database.column": "identifier",
  "database.constraint": "identifier",
  "agent.tool": "identifier",
  "agent.inputHash": "identifier",
  "http.route": "identifier",
  "http.status": "identifier",
  "client.kind": "identifier",
  "client.errorName": "identifier",
  "client.fingerprint": "identifier",
  "client.frames[]": "identifier",
  "client.build": "identifier",
  "client.clientTime": "identifier",
  "client.lastResponseId": "identifier",
  "attributes.*": "producer",
} as const satisfies Record<string, "identifier" | "producer">

/** Причина для оператора: тип у процесі, платформа її не серіалізує. */
export type OperatorCause =
  | {
      kind: "database"
      sqlstate?: string
      message: string
      detail?: string
      hint?: string
      where?: string
      schema?: string
      table?: string
      column?: string
      constraint?: string
      routine?: string
    }
  | { kind: "exception"; name: string; message: string; stack?: string }

/** Запис порту: подія й, поруч із нею, необов'язкова причина. */
export type DiagnosticRecord = {
  event: DiagnosticEvent
  cause?: OperatorCause
}

/**
 * Приймач пакета записів одного виклику. Виробник кличе його синхронно й не
 * чекає обіцянки; виняток і відмову виробник поглинає.
 */
export type DiagnosticSink = (
  records: readonly DiagnosticRecord[]
) => void | Promise<void>

/** Контекст виклику рантайму: ідентифікатор запиту й прийнятий `traceparent`. */
export type CallContext = { requestId: string; traceparent?: string }

/**
 * Результат коду помилки для `outcome` події: `failed` — збій платформи чи
 * середовища, `refused` — відмова за правилом. Код без рядка не компілюється.
 */
export const COMMAND_ERROR_OUTCOME = {
  "command.forbidden": "refused",
  "command.conflict": "refused",
  "command.invalid": "refused",
  "command.constraint": "refused",
  "command.context": "failed",
  "command.unauthenticated": "refused",
  "command.rejected": "refused",
  "command.nested": "refused",
  "command.depth": "refused",
  "command.retry-exhausted": "failed",
  "command.model-mismatch": "failed",
  "command.read-role-missing": "failed",
  "command.privileged-login": "failed",
  "command.unavailable": "failed",
  "command.timeout": "failed",
  "command.busy": "failed",
  "command.stale-client": "refused",
  "command.internal": "failed",
  "invitation.invalid": "refused",
  "invitation.already-member": "refused",
  "invitation.rate-limited": "refused",
  "invitation.not-pending": "refused",
  "principal.not-pending": "refused",
  "principal.not-machine": "refused",
  "principal.key-limit": "refused",
  "principal.own-session-key": "refused",
  "principal.invalid-key": "refused",
} as const satisfies Record<CommandErrorCode, "refused" | "failed">
