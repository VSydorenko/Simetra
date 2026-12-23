import { z } from "zod"
import type { CommandErrorCode } from "./errors"
import { OBJECT_OPERATIONS } from "./operation"
import { PLATFORM_SQLSTATE_CLASS } from "./storage"

// Подія діагностики (спека журналу «Сервер» §5.1). T0: лише `zod`, без API
// Node, тож схема працює й у браузері, який надсилає події `client.error`.

/**
 * Grammar of an agent tool name: 1 to 128 characters of A-Z a-z 0-9 _ . -.
 * The T0 event schema and the MCP entry share it.
 */
export const AGENT_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

/**
 * Fixed placeholder for a tool name outside the grammar or the catalog: the
 * caller's text never reaches the journal.
 */
export const AGENT_TOOL_INVALID = "<invalid>"

/**
 * Pattern of a name in a space owned by the application or the host
 * (`app.<name>`, `host.<name>`). The length bound is mandatory: the name goes
 * to the journal as is.
 */
export const DIAGNOSTIC_OPEN_NAME_PATTERN = /^(app|host)\.[a-z][a-z0-9-]{0,62}$/

/**
 * Maximum length of a `requestId`: the one source of the bound for the
 * journal pattern, the response budget reserve and their tests.
 */
export const REQUEST_ID_MAX = 64

const REQUEST_ID_PATTERN = new RegExp(`^[A-Za-z0-9._-]{1,${REQUEST_ID_MAX}}$`)
const CODE_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/
const REASON_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/
const ATTRIBUTE_KEY_PATTERN = /^[a-z][a-z0-9_.]{0,63}$/
const ATTRIBUTES_MAX = 16
const FRAMES_MAX = 5
// Кадр `<файл>:<рядок>:<колонка>`; `?` і `#` — місце, де в адресі живе секрет.
const FRAME_PATTERN = /^[^?#\s]+:\d+:\d+$/
// Виробник кладе id маршруту роутера, не шлях; закритий алфавіт відсікає
// закодовані символи (`%`) і адреси (`@`), але не впіймає сегмент у формі
// токена.
const ROUTE_PATTERN = /^[A-Za-z0-9/_.$:{}-]{1,128}$/

/**
 * SQLSTATE of a database error: 5 characters of 0-9 A-Z whose first character
 * is a digit (standard classes) or whose class is F0, HV, P0 or XX (the
 * Postgres-specific ones) or the platform's own (`PLATFORM_SQLSTATE_CLASS`,
 * the class of the storage errcode). Node codes such as `EPIPE` or `ECONNRESET` match
 * the shape but not the class, so they are not SQLSTATE.
 */
export const SQLSTATE_PATTERN = new RegExp(
  `^(?:[0-9][0-9A-Z]{4}|(?:F0|HV|P0|XX|${PLATFORM_SQLSTATE_CLASS})[0-9A-Z]{3})$`
)

/**
 * The rule of every field and group of the event schema: one table from which
 * the field refusal message is built (what is wrong, the rule, the fix, the
 * code). The key is the field path as in `DIAGNOSTIC_FIELD_CLASSES`, plus the
 * groups themselves.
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
  "database.sqlstate": `a SQLSTATE: 5 characters of 0-9 A-Z, starting with a digit or with F0, HV, P0, XX, ${PLATFORM_SQLSTATE_CLASS}`,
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
    "a route id of 1 to 128 characters of A-Z a-z 0-9 / _ . $ : { } -",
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

// Обов'язкові поля (верхнього рівня й підполя груп): їм виправлення «опусти»
// не пропонуємо. Один прапорець тут, не на кожному місці виклику.
const REQUIRED_RULE_PATHS: ReadonlySet<string> = new Set([
  "schema",
  "eventId",
  "time",
  "name",
  "severity",
  "source",
  "actor.kind",
  "client.kind",
  // Корінь: у події нічого «опустити» — вона або цілком за схемою, або ні.
  "event",
])

// Повідомлення відмови поля: що не так, правило, виправлення, код.
const refusal = (path: string) => ({
  error: () =>
    `Field ${path} is invalid: it must be ${DIAGNOSTIC_FIELD_RULES[path]}. Set ${path} to ${DIAGNOSTIC_FIELD_RULES[path]}${REQUIRED_RULE_PATHS.has(path) ? "" : ", or omit it"}. (diagnostic.value-invalid)`,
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

/** Initiator of a service call: `{ userId?, job? }`, at least one field. */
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

/** Initiator of a service call, as `initiatorSchema` parses it. */
export type Initiator = z.infer<typeof initiatorSchema>

/** Attribution of an event: who acted. A person is a UUID only, never a name or email. */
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

/** Counters of an event: the field names are closed. */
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

/** Identifiers of a database error; the error value never gets here. */
export const databaseSchema = z.strictObject(
  {
    sqlstate: z
      .string(e("database.sqlstate"))
      .regex(SQLSTATE_PATTERN, e("database.sqlstate"))
      .optional(),
    schema: dbName("database.schema"),
    table: dbName("database.table"),
    column: dbName("database.column"),
    constraint: dbName("database.constraint"),
  },
  e("database")
)

/** An agent tool call. A name outside the grammar is `<invalid>`. */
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

/** Host boundary: the route id (not a raw path) and the status. */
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

/** A browser error (untrusted source): no message text. */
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
 * Producer field: up to 16 keys. The platform does not filter the values of
 * `app.*` and `host.*` events and there is no value grammar: the application
 * or the host guarantees they are identifiers only (class `producer` in
 * `DIAGNOSTIC_FIELD_CLASSES`). Platform `journal.*` events put only their own
 * values here (an error name, an enumeration).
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
 * The event name table: name → required and allowed fields and group
 * subfields. The `data.<kind>` rows follow the host spec table (§5.6); the
 * `app.*` and `host.*` keys are the rows of the open spaces matched by
 * `DIAGNOSTIC_OPEN_NAME_PATTERN`.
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
  "runtime.target-refused": {
    required: ["callId", "attempt", "object", "phase", "code"],
    allowed: [...TRACE, "reason"],
  },
  "runtime.internal-error": {
    required: ["callId"],
    allowed: [...TRACE, "attempt"],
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
    required: ["reason"],
    allowed: ["object", "requestId", "actor"],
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

/** The name table row for an event name; `undefined` — the name is not in the table. */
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
 * The diagnostic event. One `strictObject` of the common fields and all
 * groups; what a name requires and allows is judged by the
 * `DIAGNOSTIC_EVENT_NAMES` table. The severity by name and the cross rules of
 * `runtime.call` are the producer's, not the schema's. The producer checks a
 * field from an outside source with that field's schema and leaves out a value
 * that did not pass.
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
  .check((ctx) => {
    // У zod 4 перевірка біжить і після провалу окремого поля: значення можуть
    // бути не того типу.
    const event: unknown = ctx.value
    if (!isRecord(event)) return
    // Текст поля не знає імені події, тож «або опусти» там завжди. Для поля,
    // яке рядок імені вимагає, текст задаємо тут, до того як zod підставить
    // свій (повідомлення збирається після перевірок).
    const required = new Set(diagnosticNameRule(event["name"])?.required)
    for (const issue of ctx.issues) {
      const path = issue.path?.join(".") ?? ""
      if (!required.has(path) || issue.message !== undefined) continue
      const rule = path.startsWith("counts.")
        ? COUNT_RULE
        : DIAGNOSTIC_FIELD_RULES[path]
      if (rule === undefined) continue
      Object.assign(issue, {
        message: `Field ${path} is invalid: it must be ${rule}. Set ${path} to ${rule}. (diagnostic.value-invalid)`,
      })
    }
    for (const issue of nameTableRefusal(event)) {
      ctx.issues.push({ code: "custom", input: event, ...issue })
    }
  })

/** A diagnostic event as the schema infers it. */
export type DiagnosticEvent = z.infer<typeof diagnosticEventSchema>

/**
 * Field class (ADR-0173): `identifier` — allowed anywhere; `producer` — the
 * producer's field, the application or the host guarantees identifiers only
 * and the platform does not filter. The classes `value` and `secret` are
 * forbidden in the event schema. The key is the field path; `[]` is an array
 * element, `*` any record key.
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

/** A cause for the operator: an in-process type, the platform never serializes it. */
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

/** A port record: the event and, beside it, an optional cause. */
export type DiagnosticRecord = {
  event: DiagnosticEvent
  cause?: OperatorCause
}

/**
 * Sink of the batch of records of one call. The producer calls it
 * synchronously and does not wait for the promise; it swallows an exception
 * and a rejection.
 */
export type DiagnosticSink = (
  records: readonly DiagnosticRecord[]
) => void | Promise<void>

/** Context of a runtime call: the request id and the accepted `traceparent`. */
export type CallContext = { requestId: string; traceparent?: string }

/**
 * The event `outcome` for an error code: `failed` — a platform or environment
 * failure, `refused` — a refusal by a rule. A code without a row does not
 * compile.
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
