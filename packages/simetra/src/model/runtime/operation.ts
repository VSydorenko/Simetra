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

/**
 * The object-module event an operation raises; `undefined` — none. Подію
 * визначає операція, а не дія контексту: на довідниках прав дія —
 * `administerRights` і для запису, і для видалення.
 */
export const OPERATION_EVENTS: Readonly<
  Record<ObjectOperation, "write" | "posting" | "undoPosting" | undefined>
> = {
  create: "write",
  update: "write",
  markDeletion: "write",
  delete: undefined,
  publish: "write",
  unpublish: "write",
  // Хуки довідника членства видача не виконує (спека запрошень §4).
  issueInvitation: undefined,
  post: "posting",
  unpost: "undoPosting",
  // Хуків об'єкта провізія не виконує: вона не пише значень клієнта.
  provisionPrincipal: undefined,
  // Ключі живуть у `simetra.principal_keys`, а не в рядку об'єкта: хуків
  // «Користувачів» операції ключів не виконують.
  issuePrincipalKey: undefined,
  revokePrincipalKey: undefined,
}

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
])

export type Operation = z.infer<typeof operationSchema>

/**
 * The most phases `ctx.run` may start in one command transaction (`docs/architecture/server-command.md`
 * «Фази `ctx.run`»); past it a command fails with `command.depth` `reason: "phases"`.
 */
export const BATCH_MAX = 500

// До #1249. Команда тримає advisory-замки ієрархій замикання до `COMMIT`, а
// замок один на таблицю для всіх тенантів: доки йдуть фази цілей (близько 45 мс
// кожна), чужі створення з батьком і зміни батька чекають не довше за
// `lockTimeoutMs`. Тому межа — на транзакцію, а не на корінь; часу під замком
// від явних операцій пакета й фаз `ctx.run` вона не обмежує.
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
 * tabular section over `TABULAR_LINES_MAX` lines with
 * `reason: "tabular-too-large"`.
 */
export const batchSchema = lengthLimited(
  z.array(operationSchema).min(1),
  BATCH_MAX,
  LIMIT_REASONS.batchTooLarge
)

export type Batch = z.infer<typeof batchSchema>
