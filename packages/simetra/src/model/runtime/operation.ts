import { z } from "zod"
import { SERVICE_USER_KINDS } from "../kinds/catalog"
import { metadataRefSchema } from "../schemas/metadata-ref"
import { LIMIT_REASONS } from "./errors"
import { TABULAR_LINES_MAX } from "./read"

/** Operations on an object that a command accepts (P4 spec §6.4). */
export const OBJECT_OPERATIONS = [
  "create",
  "update",
  "markDeletion",
  "delete",
  // Дописано в кінець: `envelope.ts` розбирає варіанти за позицією.
  "publish",
  "unpublish",
  // Видача запрошення (спека запрошень §4): не змінює рядка, тож у набір
  // змін не входить; лише каталог рантайму каже, на якому об'єкті вона є.
  "issueInvitation",
  // Проведення й скасування проведення (`docs/architecture/posting.md`
  // «Операції й пакет»): лише версія рядка, без значень; дописано в кінець з
  // тієї ж причини, що й вище.
  "post",
  "unpost",
  // Провізія службового користувача (спека принципалів §5.2): дописано в
  // кінець з тієї ж причини.
  "provisionPrincipal",
  // Видача й відкликання ключів принципала (спека ключів §5.3): дописано в
  // кінець з тієї ж причини.
  "issuePrincipalKey",
  "revokePrincipalKey",
  // Запис набору записів незалежного регістра (спека запису регістра §5.3):
  // рядка й версії не має, а ціль шукають лише серед регістрів каталогу.
  "write",
] as const

export type ObjectOperation = (typeof OBJECT_OPERATIONS)[number]

/**
 * Platform actions an agent never runs (invitations spec §4, principals spec
 * §5.2, principal keys spec §5.3): a session with the `act` claim is refused
 * before the database, the agent rights-write guard refuses them without
 * `rightsWrite`, and the designer's `data-command` refuses them always.
 */
// Секрет, ключ чи службовий користувач лягли б у контекст агента, а ключами
// й провізією керує застосунок. Один набір для T3 і designer: нова така дія —
// рядок тут, і designer без тексту відмови для неї не збирається.
export const ACT_REFUSED_ACTIONS = [
  "issueInvitation",
  "provisionPrincipal",
  "issuePrincipalKey",
  "revokePrincipalKey",
] as const satisfies readonly ObjectOperation[]

export type ActRefusedAction = (typeof ACT_REFUSED_ACTIONS)[number]

/** Whether an agent never runs the action (`ACT_REFUSED_ACTIONS`). */
export const isActRefused = (
  action: ObjectOperation
): action is ActRefusedAction =>
  (ACT_REFUSED_ACTIONS as readonly ObjectOperation[]).includes(action)

/** The steps an operation turns on in the write phase of an object. */
export interface PhaseSteps {
  /**
   * For a posted document, under the lock of its row: `reopen` — clear the
   * posted mark without an event, `unpost` — a full `unpost` phase with its
   * event. Only an object with `post` runs it, and a `markDeletion` only with
   * `mark: true`.
   */
  readonly whenPosted?: "reopen" | "unpost"
  /** Refuse a tabular section array that leaves out an existing row. */
  readonly checkTabularRows?: true
  /**
   * The module's `beforeWrite`, before the kernel. With such a hook the phase
   * starts with the lock of the row, or with the admission of a new one: the
   * right is judged before application code.
   */
  readonly beforeWrite?: true
  /**
   * The check before the kernel: the required attributes and the module's
   * `fillCheck`, whose problems refuse the operation all at once.
   */
  readonly fillCheck?: true
  /** The event of the object module after the kernel. */
  readonly event?: "write" | "posting" | "undoPosting"
  /** Spread the deletion mark to the subordinate rows. */
  readonly spreadMark?: true
  /** Post the document again when `whenPosted` reopened it. */
  readonly postReopened?: true
}

/**
 * The steps of the write phase each operation turns on; their order is fixed in
 * the phase itself. `undefined` — the operation does not go through this phase:
 * it has a small phase of its own.
 */
// Подію визначає операція, а не дія контексту: на довідниках прав дія —
// `administerRights` і для запису, і для видалення. Нова операція без рядка не
// компілюється, а не мовчки лишається без кроку.
export const PHASE_STEPS = {
  create: { beforeWrite: true, fillCheck: true, event: "write" },
  update: {
    whenPosted: "reopen",
    checkTabularRows: true,
    beforeWrite: true,
    fillCheck: true,
    event: "write",
    postReopened: true,
  },
  markDeletion: {
    whenPosted: "unpost",
    beforeWrite: true,
    event: "write",
    spreadMark: true,
  },
  delete: {},
  publish: { beforeWrite: true, event: "write" },
  unpublish: { beforeWrite: true, event: "write" },
  // Хуки довідника членства видача не виконує (спека запрошень §4).
  issueInvitation: undefined,
  post: { fillCheck: true, event: "posting" },
  unpost: { event: "undoPosting" },
  // Хуків об'єкта провізія не виконує: вона не пише значень клієнта.
  provisionPrincipal: undefined,
  // Ключі живуть у `simetra.principal_keys`, а не в рядку об'єкта: хуків
  // «Користувачів» операції ключів не виконують.
  issuePrincipalKey: undefined,
  revokePrincipalKey: undefined,
  // Регістр модуля об'єкта не має.
  write: undefined,
} as const satisfies Readonly<Record<ObjectOperation, PhaseSteps | undefined>>

/** An operation that writes a row of an object (`PHASE_STEPS`). */
export type PhaseOperation = {
  [O in ObjectOperation]: (typeof PHASE_STEPS)[O] extends PhaseSteps ? O : never
}[ObjectOperation]

/**
 * Whether an operation is a standard command of the object: the shared catalog
 * part carries its facts (`operationFacts`), and the interface derives a
 * command from them. The platform operations are not commands.
 */
// Єдиний перелік: нова операція без рядка не компілюється, а не мовчки
// потрапляє до клієнта чи зникає з нього.
export const STANDARD_COMMAND_OPERATIONS = {
  create: true,
  update: true,
  markDeletion: true,
  delete: true,
  publish: true,
  unpublish: true,
  issueInvitation: false,
  post: true,
  unpost: true,
  provisionPrincipal: false,
  issuePrincipalKey: false,
  revokePrincipalKey: false,
  // Кнопки регістр не має: клієнт читає `rights` його запису каталогу.
  write: false,
} as const satisfies Record<ObjectOperation, boolean>

/** An operation that is a standard command (`STANDARD_COMMAND_OPERATIONS`). */
export type StandardCommandOperation = {
  [O in ObjectOperation]: (typeof STANDARD_COMMAND_OPERATIONS)[O] extends true
    ? O
    : never
}[ObjectOperation]

/** Whether the operation is a standard command of the object. */
export const isStandardCommandOperation = (
  operation: ObjectOperation
): operation is StandardCommandOperation =>
  STANDARD_COMMAND_OPERATIONS[operation]

// `z.guid()`, а не `z.uuid()`: Postgres приймає UUID без RFC-варіанта.
const rowIdSchema = z.guid()
// `id` на внутрішній схемі: обов'язкова й необов'язкова версія посилаються на
// одне визначення, тож схема входу інструмента несе правило раз, у `$defs`.
// Правило — згортка `chainStep` (`docs/architecture/posting.md` «Операції й
// пакет»); чи версія обов'язкова сама по собі, каже форма операції.
const expectedVersionSchema = z.int().min(1).meta({
  id: "ExpectedVersion",
  description:
    "The row version you read. `delete`, `publish` and `unpublish` always need their own. `update`, `markDeletion`, `post` and `unpost` may omit it only after a `create`, `update`, `markDeletion`, `post` or `unpost` of the same row in the same batch, when the chain of versions starts with a `create` or a named version; `delete`, `publish` and `unpublish` pass no version on. An `update` with `expectedValues` needs its own too, checks those fields instead of it, and no later operation on the row may omit it.",
})
// Версія необов'язкова там, де операція може йти без CAS за версією
// (проведення «Операції й пакет»): `update`, `markDeletion`, `post`, `unpost`.
const optionalVersionSchema = expectedVersionSchema.optional()
const valuesSchema = z.record(z.string(), z.unknown())
/**
 * Довжина масиву — до розбору елементів: Zod 4 не виконує `.max` масиву, коли
 * елемент уже дав issue, тож хибні елементи сховали б причину, а розбір ріс би
 * з входом. `preprocess`, а не `pipe` від `unknown[]`: JSON Schema входу (MCP
 * `data-command`) бере вихідну схему препроцесора й не губить форми елемента.
 */
export const lengthLimited = <T extends z.ZodArray>(
  schema: T,
  max: number,
  reason: string
) =>
  z.preprocess((value, ctx) => {
    if (Array.isArray(value) && value.length > max) {
      ctx.addIssue({
        code: "custom",
        message: `at most ${max} items`,
        params: { reason },
      })
    }
    return value
  }, schema)

// Рядок ТЧ — логічні реквізити й ключ рядка; їх перевіряє T3 за каталогом.
const tabularSectionsSchema = z.record(
  z.string(),
  lengthLimited(
    z.array(z.record(z.string(), z.unknown())),
    TABULAR_LINES_MAX,
    LIMIT_REASONS.tabularTooLarge
  )
)

// Рядки ТЧ, які `update` видаляє явно: масив ТЧ — повна заміна, і без
// переліку викликач, що не назвав наявного рядка, видалив би його мовчки.
// Межа — та сама, що в ТЧ: без неї розбір і оператор перевірки (параметр на
// id) росли б із входом. Дублікати — через `Set`, лінійно; регістр не
// розрізняє, бо Postgres рівняє UUID без нього.
const deleteIdsSchema = z.record(
  z.string(),
  z
    .array(rowIdSchema)
    .max(TABULAR_LINES_MAX)
    .superRefine((ids, ctx) => {
      const seen = new Set<string>()
      ids.forEach((id, i) => {
        const key = id.toLowerCase()
        if (seen.has(key)) {
          ctx.addIssue({ code: "custom", path: [i], message: "duplicate id" })
        }
        seen.add(key)
      })
    })
)

/**
 * The `update` operation without its cross-field refinement: the wire form
 * derives its own `update` from it (a schema with refinements cannot be
 * extended in Zod 4).
 */
export const updateOperationObjectSchema = z.strictObject({
  action: z.literal("update"),
  object: metadataRefSchema,
  id: rowIdSchema,
  expectedVersion: optionalVersionSchema,
  values: valuesSchema.optional(),
  /**
   * Base values of the fields `values` changes (CAS by fields, spec P4
   * §6.4): the same logical attributes, so the key set equals that of
   * `values`. Given, the kernel checks these fields instead of the version;
   * the server still requires the operation's own `expectedVersion`. Not
   * combined with `tabularSections` or `deleteIds`: a section array replaces
   * the section whole, so a header-only check would silently erase a parallel
   * edit of other rows.
   */
  expectedValues: valuesSchema.optional(),
  tabularSections: tabularSectionsSchema.optional(),
  /**
   * Rows of a tabular section the update deletes, by row id. A section
   * array replaces the section as a whole, so every existing row must be
   * either in the array or here; the key is a section of `tabularSections`.
   * At most `TABULAR_LINES_MAX` ids per section.
   */
  deleteIds: deleteIdsSchema.optional(),
})

/** The modes of the `write` operation. */
export const REGISTER_WRITE_MODES = [
  "replace",
  "merge",
  "keepExisting",
] as const

export type RegisterWriteMode = (typeof REGISTER_WRITE_MODES)[number]

/**
 * The context action the kernel of a register judges for each mode of `write`:
 * `keepExisting` never reads or changes a record, so the right `append` is
 * enough for it.
 */
export const REGISTER_WRITE_MODE_ACTIONS = {
  replace: "write",
  merge: "write",
  keepExisting: "append",
} as const satisfies Record<RegisterWriteMode, "write" | "append">

/**
 * The `reason` of `command.invalid` when `expected` of a `write` does not fit
 * its mode ({@link expectedRefusalOf}); `path` is `expected`.
 */
export const EXPECTED_REASONS = {
  /** `merge` or `replace` from outside the process without `expected`. */
  required: "expected-required",
  /** `keepExisting` with `expected`. */
  notAllowed: "expected-not-allowed",
} as const

/**
 * Whether `expected` fits the mode of a `write` that comes from outside the
 * process (the wire, the agent tools): `merge` and `replace` require it,
 * `keepExisting` takes none. The code of the application (`runtime.run`,
 * `ctx.run`) may omit it, then the last writer wins: `operationSchema` applies
 * only the `notAllowed` half. An empty array is a statement, not an omission.
 */
export function expectedRefusalOf(op: {
  mode: RegisterWriteMode
  expected?: unknown
}):
  | {
      reason: (typeof EXPECTED_REASONS)[keyof typeof EXPECTED_REASONS]
      message: string
    }
  | undefined {
  if (op.mode === "keepExisting") {
    return op.expected === undefined
      ? undefined
      : {
          reason: EXPECTED_REASONS.notAllowed,
          message:
            'expected-not-allowed: a write with mode "keepExisting" carries expected. This mode never changes an existing record, so there is nothing to compare. Remove expected, or use mode "merge" to change the records.',
        }
  }
  return op.expected === undefined
    ? {
        reason: EXPECTED_REASONS.required,
        message: `expected-required: a write with mode "${op.mode}" has no expected. A write that may change or delete records states what its author saw. Read the records first and send them in expected; send [] when there are none.`,
      }
    : undefined
}

/** Puts a refusal of {@link expectedRefusalOf} at `expected`. */
export const refuseExpected = (
  { reason, message }: NonNullable<ReturnType<typeof expectedRefusalOf>>,
  ctx: z.RefinementCtx
): void => {
  ctx.addIssue({
    code: "custom",
    path: ["expected"],
    message,
    params: { reason },
  })
}

const registerRecordsSchema = lengthLimited(
  z.array(valuesSchema),
  TABULAR_LINES_MAX,
  LIMIT_REASONS.tabularTooLarge
)

/**
 * The `write` operation without the rule of `expected`: the wire form derives
 * its own `write` from it, as it does `update`.
 */
// Описи полів — тут, а не в інструментах агента: ті беруть форму входу з цієї
// схеми, тож другого переліку режимів немає.
export const writeOperationObjectSchema = z.strictObject({
  action: z.literal("write"),
  object: metadataRefSchema,
  mode: z.enum(REGISTER_WRITE_MODES).meta({
    description:
      "For the records under `filter`: `replace` changes or inserts `records` and deletes the rest, `merge` keeps the rest, `keepExisting` only inserts missing ones.",
  }),
  filter: valuesSchema.meta({
    description:
      "A part of the record key by equality: dimensions, the period, the scope attribute (a scoped register always needs it); null is an empty dimension. `replace` names a dimension or the period.",
  }),
  records: registerRecordsSchema.meta({
    description:
      "The rest of the key and the fields. Never repeat an attribute of `filter`; an omitted field keeps its value, null clears it. Empty only in `replace`: it deletes all under `filter`.",
  }),
  expected: registerRecordsSchema.optional().meta({
    description:
      "The records as you read them, in the form of `records`; [] states that there are none. Needed by `merge` (the keys of `records`) and `replace` (all under `filter`, those it deletes with every field); `keepExisting` takes none. A difference is `command.conflict`: read again.",
  }),
})

/** One operation of a command, by logical names. */
export const operationSchema = z.discriminatedUnion("action", [
  // `id` обов'язковий, крім кореня скоупу: його id генерує T3; а
  // `creatorMember` — лише в кореня виду з творцем (спека П4 §6.13). Обидва
  // факти — у каталозі, тож їх перевіряє T3, а не схема.
  z.strictObject({
    action: z.literal("create"),
    object: metadataRefSchema,
    id: rowIdSchema.optional(),
    values: valuesSchema.optional(),
    tabularSections: tabularSectionsSchema.optional(),
    creatorMember: valuesSchema.optional(),
  }),
  updateOperationObjectSchema.superRefine((op, ctx) => {
    if (op.expectedValues !== undefined) {
      const expected = Object.keys(op.expectedValues)
      const changed = Object.keys(op.values ?? {})
      if (
        expected.length === 0 ||
        expected.length !== changed.length ||
        !expected.every((key) => Object.hasOwn(op.values ?? {}, key))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedValues"],
          message: "expectedValues must name exactly the fields of values",
        })
      }
      if (op.tabularSections !== undefined || op.deleteIds !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["expectedValues"],
          message: "expectedValues is not combined with tabular sections",
        })
      }
    }
    for (const name of Object.keys(op.deleteIds ?? {})) {
      if (op.tabularSections?.[name] === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["deleteIds", name],
          message: "deleteIds names a section the update does not carry",
        })
      }
    }
  }),
  z.strictObject({
    action: z.literal("markDeletion"),
    object: metadataRefSchema,
    id: rowIdSchema,
    expectedVersion: optionalVersionSchema,
    mark: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("delete"),
    object: metadataRefSchema,
    id: rowIdSchema,
    expectedVersion: expectedVersionSchema,
  }),
  // Публікація умовного об'єкта (Р-D1-11): лише версія рядка, без значень.
  z.strictObject({
    action: z.literal("publish"),
    object: metadataRefSchema,
    id: rowIdSchema,
    expectedVersion: expectedVersionSchema,
  }),
  z.strictObject({
    action: z.literal("unpublish"),
    object: metadataRefSchema,
    id: rowIdSchema,
    expectedVersion: expectedVersionSchema,
  }),
  // Видача запрошення учаснику, що очікує: лише id рядка. Версії немає — рядок
  // операція не змінює, а відмову дає стан рядка (`invitation.not-pending`).
  z.strictObject({
    action: z.literal("issueInvitation"),
    object: metadataRefSchema,
    id: rowIdSchema,
  }),
  z.strictObject({
    action: z.literal("post"),
    object: metadataRefSchema,
    id: rowIdSchema,
    expectedVersion: optionalVersionSchema,
  }),
  z.strictObject({
    action: z.literal("unpost"),
    object: metadataRefSchema,
    id: rowIdSchema,
    expectedVersion: optionalVersionSchema,
  }),
  // Провізія службового користувача (спека принципалів §5.2): `id` — учасник
  // чи id нового рядка «Користувачів»; `user` — лише на довіднику членства.
  // Чи є він, залежить від об'єкта, якого T0 не знає, тож перевіряє T3.
  z.strictObject({
    action: z.literal("provisionPrincipal"),
    object: metadataRefSchema,
    id: rowIdSchema,
    user: rowIdSchema.optional(),
    kind: z.enum(SERVICE_USER_KINDS),
    description: z.string(),
  }),
  // Ключі принципала (спека ключів §5.3): об'єкт — «Користувачі», `id` —
  // принципал. Версії немає: рядок «Користувачів» операція не змінює.
  z.strictObject({
    action: z.literal("issuePrincipalKey"),
    object: metadataRefSchema,
    id: rowIdSchema,
  }),
  // Без `key` — відкликання всіх живих ключів принципала обох видів.
  z.strictObject({
    action: z.literal("revokePrincipalKey"),
    object: metadataRefSchema,
    id: rowIdSchema,
    key: rowIdSchema.optional(),
  }),
  // Запис регістра (спека запису регістра §5.3). `expected` тут необов'язковий:
  // імпорт пише без нього; решту правила додає дріт.
  writeOperationObjectSchema
    .superRefine((op, ctx) => {
      const refusal = expectedRefusalOf(op)
      if (refusal?.reason === EXPECTED_REASONS.notAllowed)
        refuseExpected(refusal, ctx)
    })
    .meta({
      description:
        "Writes records of an independent information register as one set. To change a key, send one batch: `replace` of the old key with empty `records`, then a write of the new one.",
    }),
])

export type Operation = z.infer<typeof operationSchema>

/**
 * The most phases `ctx.run` may start in one command transaction (`docs/architecture/server-command.md`
 * «Фази `ctx.run`»); past it a command fails with `command.depth` `reason: "phases"`.
 */
export const BATCH_MAX = 500

// Команда тримає advisory-замки ієрархій замикання до `COMMIT`, а замок один на
// таблицю для всіх тенантів: доки йдуть фази цілей, чужі створення з батьком і
// зміни батька чекають не довше за `lockTimeoutMs` (типово 5 с). На моделі з 40
// довідниками й 10 ролями 50 цілей тримають замок 2,6 с, а 100 — 5,6 с
// (`packages/designer/test/bench/rights.bench.db.ts`), тобто довше за цей
// тайм-аут. Тому межа — на транзакцію, а не на корінь; часу під замком від явних
// операцій пакета й фаз `ctx.run` вона не обмежує.
/**
 * The most subordinate rows `markDeletion` may spread to in one command
 * transaction, all roots together; past it the command fails with
 * `command.invalid`, `reason: "subordinates-too-many"`. These phases also
 * count towards {@link BATCH_MAX}.
 */
export const MARK_TARGETS_MAX = 50

/**
 * A batch: a non-empty ordered list of at most `BATCH_MAX` operations run in
 * one transaction; a longer one fails with `reason: "batch-too-large"`, and a
 * tabular section, or `records` or `expected` of a `write`, over
 * `TABULAR_LINES_MAX` lines with `reason: "tabular-too-large"`.
 */
export const batchSchema = lengthLimited(
  z.array(operationSchema).min(1),
  BATCH_MAX,
  LIMIT_REASONS.batchTooLarge
)

export type Batch = z.infer<typeof batchSchema>
