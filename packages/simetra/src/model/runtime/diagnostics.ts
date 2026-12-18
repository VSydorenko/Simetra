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

const guid = z.guid()
const nonNegativeInt = z.int().min(0)

/** Ініціатор службового виклику: `{ userId?, job? }`, хоча б одне поле. */
export const initiatorSchema = z
  .strictObject({
    userId: guid.optional(),
    job: z
      .string()
      .regex(/^[a-z][a-z0-9.-]{0,63}$/)
      .optional(),
  })
  .refine((value) => value.userId !== undefined || value.job !== undefined, {
    message:
      "Initiator has neither userId nor job: it must name at least one. Set userId (a UUID) or job (lowercase identifier). (diagnostic.initiator-empty)",
  })

/** Атрибуція події: хто діяв. Людина — лише UUID, ніколи ім'я чи email. */
export const actorSchema = z.strictObject({
  kind: z.enum(["human", "agent", "machine", "system", "anonymous"]),
  userId: guid.optional(),
  agentClient: z.string().min(1).max(512).optional(),
  pin: guid.optional(),
  initiator: initiatorSchema.optional(),
})

/** Лічильники події: назви полів закриті. */
export const countsSchema = z.strictObject({
  operations: nonNegativeInt.optional(),
  phases: nonNegativeInt.optional(),
  rows: nonNegativeInt.optional(),
  parts: nonNegativeInt.optional(),
  partsFailed: nonNegativeInt.optional(),
  dropped: nonNegativeInt.optional(),
  limit: nonNegativeInt.optional(),
  count: nonNegativeInt.optional(),
  objects: nonNegativeInt.optional(),
  views: nonNegativeInt.optional(),
  ageMs: nonNegativeInt.optional(),
})

/** Ідентифікатори помилки бази; значення помилки сюди не потрапляє. */
export const databaseSchema = z.strictObject({
  sqlstate: z
    .string()
    .regex(/^[0-9A-Z]{5}$/)
    .optional(),
  schema: z.string().max(63).optional(),
  table: z.string().max(63).optional(),
  column: z.string().max(63).optional(),
  constraint: z.string().max(63).optional(),
})

/** Виклик інструмента агента. Ім'я поза граматикою — `<invalid>`. */
export const agentSchema = z.strictObject({
  tool: z
    .union([
      z.literal(AGENT_TOOL_INVALID),
      z.string().regex(AGENT_TOOL_NAME_PATTERN),
    ])
    .optional(),
  inputHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
})

/** Межа хоста: шаблон маршруту (не сирий шлях) і статус. */
export const httpSchema = z.strictObject({
  route: z.string().regex(ROUTE_PATTERN).optional(),
  status: z.int().optional(),
})

/** Помилка браузера (недовірене джерело): без тексту повідомлення. */
export const clientSchema = z.strictObject({
  kind: z.enum([
    "error",
    "unhandled-rejection",
    "render",
    "router",
    "snapshot",
  ]),
  errorName: z.string().max(64).optional(),
  fingerprint: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  frames: z
    .array(z.string().max(256).regex(FRAME_PATTERN))
    .max(FRAMES_MAX)
    .optional(),
  build: z.string().max(64).optional(),
  clientTime: z.iso.datetime().optional(),
  lastResponseId: z.string().regex(REQUEST_ID_PATTERN).optional(),
})

/**
 * Поле виробника: до 16 ключів. Значення подій `app.*` і `host.*` платформа не
 * фільтрує, граматики значень немає — застосунок чи хост гарантує, що там лише
 * ідентифікатори (клас `producer` у `DIAGNOSTIC_FIELD_CLASSES`). Платформні
 * події `journal.*` пишуть сюди лише власні значення (ім'я помилки,
 * перелічення).
 */
export const attributesSchema = z
  .record(
    z.string().regex(ATTRIBUTE_KEY_PATTERN),
    z.union([z.string().max(256), z.number().finite(), z.boolean()])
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
  .strictObject({
    schema: z.literal(1),
    eventId: guid,
    time: z.iso.datetime({ precision: 3 }),
    name: z.string().regex(/^[a-z][a-z0-9.-]{0,79}$/),
    severity: z.enum(["debug", "info", "warn", "error"]),
    source: z.enum(["server", "browser"]),
    requestId: z.string().regex(REQUEST_ID_PATTERN).optional(),
    traceId: z
      .string()
      .regex(/^(?!0{32}$)[0-9a-f]{32}$/)
      .optional(),
    spanId: z
      .string()
      .regex(/^(?!0{16}$)[0-9a-f]{16}$/)
      .optional(),
    callId: guid.optional(),
    attempt: z.int().min(1).optional(),
    actor: actorSchema.optional(),
    // Граматика, не перелік: T0 не бачить `CommandRuntime`.
    method: z
      .string()
      .regex(/^[a-z][A-Za-z0-9]{0,63}$/)
      .optional(),
    outcome: z.enum(["ok", "refused", "failed"]).optional(),
    transaction: z
      .enum(["committed", "rolled_back", "unknown", "none"])
      .optional(),
    durationMs: nonNegativeInt.optional(),
    code: z.string().max(64).regex(CODE_PATTERN).optional(),
    reason: z.string().regex(REASON_PATTERN).optional(),
    object: guid.optional(),
    operation: z.enum(OBJECT_OPERATIONS).optional(),
    phase: nonNegativeInt.optional(),
    counts: countsSchema.optional(),
    database: databaseSchema.optional(),
    agent: agentSchema.optional(),
    http: httpSchema.optional(),
    client: clientSchema.optional(),
    attributes: attributesSchema.optional(),
  })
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
