import { z } from "zod"
import { elementIdSchema } from "../schemas/element-id"
import { kernelHashSchema } from "./catalog"
import { diagnosticEventSchema } from "./diagnostics"
import {
  COMMAND_ERROR_CODES,
  ERROR_PATH_KINDS,
  LIMIT_REASONS,
  WRITE_FATES,
} from "./errors"
import {
  BATCH_MAX,
  expectedRefusalOf,
  lengthLimited,
  OBJECT_OPERATIONS,
  operationSchema,
  refuseExpected,
  updateOperationObjectSchema,
  writeOperationObjectSchema,
  type ObjectOperation,
} from "./operation"
import {
  knownFormAllowed,
  knownSchema,
  queryFormSchema,
  READ_BATCH_MAX,
  readQuerySchema,
  registerSourceSchema,
  TABULAR_LINES_MAX,
  versionEpochSchema,
} from "./read"
import {
  isIssueRow,
  issueRowSchemaOf,
  runOperationResultSchema,
} from "./result"
import { problemSchema, PROBLEMS_MAX } from "./problem"
import { rightsValueSchema, rightsVersionSchema } from "./rights-snapshot"
import { reportRequestSettingsSchema } from "./report"
import { INTEGER_TEXT, isPlainObject } from "./values"

/**
 * Схеми форми передачі (`docs/architecture/data-read.md` «Дві форми»): та сама
 * операція, помилка й зміна, що й у логічній формі, але об'єкт — UUID, ТЧ — id
 * елемента, а імена — фізичні колонки. Імена в даних перевіряє мапінг за
 * каталогом, а не схема: схема знає лише форму. Конверт — читання даних
 * «Конверт і обробник».
 */

const wireObjectSchema = z.guid()

// Рядок ТЧ — фізичні колонки; ключ запису ТЧ — її id, бо
// ім'я ТЧ змінює перейменування.
// Межу рядків ставить `lengthLimited`, як і в логічній формі: шлях відмови —
// `<id ТЧ>` (обробник прибирає префікс), причина — `tabular-too-large`.
const wireTabularSectionsSchema = z.record(
  elementIdSchema,
  lengthLimited(
    z.array(z.record(z.string(), z.unknown())),
    TABULAR_LINES_MAX,
    LIMIT_REASONS.tabularTooLarge
  )
)

// Варіанти беруться з логічної схеми, щоб дві форми не розійшлися полями:
// змінюються лише `object` і ключі ТЧ. `update` — без уточнення й без
// `deleteIds`: форма передачі шле повні масиви ТЧ (фасад, `fullTabularArrays`),
// а схему з уточненням Zod 4 розширити не дає.
const [
  createSchema,
  ,
  markDeletionSchema,
  deleteSchema,
  publishSchema,
  unpublishSchema,
  issueInvitationSchema,
  postSchema,
  unpostSchema,
  provisionPrincipalSchema,
  issuePrincipalKeySchema,
  revokePrincipalKeySchema,
] = operationSchema.options

/**
 * One operation of a command in wire form: object by UUID, physical columns.
 * `write` names a register, every other action an object; `merge` and
 * `replace` require `expected` here ({@link expectedRefusalOf}).
 */
export const wireOperationSchema = z.discriminatedUnion("action", [
  createSchema.extend({
    object: wireObjectSchema,
    tabularSections: wireTabularSectionsSchema.optional(),
  }),
  updateOperationObjectSchema.omit({ deleteIds: true }).extend({
    object: wireObjectSchema,
    tabularSections: wireTabularSectionsSchema.optional(),
  }),
  markDeletionSchema.extend({ object: wireObjectSchema }),
  deleteSchema.extend({ object: wireObjectSchema }),
  publishSchema.extend({ object: wireObjectSchema }),
  unpublishSchema.extend({ object: wireObjectSchema }),
  issueInvitationSchema.extend({ object: wireObjectSchema }),
  postSchema.extend({ object: wireObjectSchema }),
  unpostSchema.extend({ object: wireObjectSchema }),
  provisionPrincipalSchema.extend({ object: wireObjectSchema }),
  issuePrincipalKeySchema.extend({ object: wireObjectSchema }),
  revokePrincipalKeySchema.extend({ object: wireObjectSchema }),
  // Через дріт пише екран чи чужий клієнт: `merge` і `replace` без `expected`
  // мовчки стерли б чужу правку.
  writeOperationObjectSchema
    .extend({ object: wireObjectSchema })
    .superRefine((op, ctx) => {
      const refusal = expectedRefusalOf(op)
      if (refusal !== undefined) refuseExpected(refusal, ctx)
    }),
])

export type WireOperation = z.infer<typeof wireOperationSchema>

const wireErrorShape = {
  code: z.enum(COMMAND_ERROR_CODES),
  reason: z.string().optional(),
  object: wireObjectSchema.optional(),
  operation: z.enum(OBJECT_OPERATIONS).optional(),
  path: z.string().optional(),
  pathKind: z.enum(ERROR_PATH_KINDS).optional(),
  detail: z.string().optional(),
  currentVersion: z.int().optional(),
  kind: z.enum(["notNull", "unique", "check"]).optional(),
  attributes: z.array(z.string()).optional(),
  hashes: z
    .strictObject({ catalog: z.string(), applied: z.string().nullable() })
    .optional(),
  role: z.string().optional(),
  // Місце нестачі `ctx.reject` (`docs/architecture/posting.md` «Події й
  // читання для контролю»): регістр — UUID, ресурс і ключі — фізичні колонки,
  // значення — у формі передачі.
  shortage: z
    .strictObject({
      register: wireObjectSchema,
      resource: z.string(),
      key: z.record(z.string(), z.unknown()),
    })
    .optional(),
}

// Шлях без виду мапер вгадував би за рядком — саме це вид і забороняє.
const pathComesWithKind = (e: { path?: unknown; pathKind?: unknown }) =>
  (e.path === undefined) === (e.pathKind === undefined)
const PATH_KIND_ISSUE = {
  message: "path and pathKind come together",
  path: ["pathKind"],
}

/**
 * A command error of a read in wire form: `object` by UUID; `path` (of
 * `pathKind`) and `attributes` physical (`<column>` of the header,
 * `<section id>.<column>` of a section, a pair by its id column). A read has
 * no write fate, so the field is refused here.
 */
export const wireCommandErrorSchema = z
  .strictObject(wireErrorShape)
  .refine(pathComesWithKind, PATH_KIND_ISSUE)

export type WireCommandError = z.infer<typeof wireCommandErrorSchema>

/**
 * An error of a write in wire form: the read error plus `fate`, required. An
 * error of a write without it does not pass: the client would have to guess
 * whether the effect stands (the diagnostic journal spec §5.3).
 */
export const wireWriteErrorSchema = z
  .strictObject({
    ...wireErrorShape,
    fate: z.enum(WRITE_FATES),
    // Лише запис: перевірок перед записом читання не має. Шляхи — фізичні.
    problems: z.array(problemSchema).max(PROBLEMS_MAX).optional(),
    problemsTruncated: z.literal(true).optional(),
    // Лише запис: операцій читання не має.
    operationIndex: z.int().min(0).optional(),
  })
  .refine(pathComesWithKind, PATH_KIND_ISSUE)

export type WireWriteError = z.infer<typeof wireWriteErrorSchema>

/** One changed row in wire form: object by UUID. */
export const wireChangeSchema = z.strictObject({
  object: wireObjectSchema,
  scopeKind: z.string().optional(),
  scope: z.string().optional(),
  id: z.string(),
  version: z.int(),
  operation: z.enum(OBJECT_OPERATIONS),
})

export type WireChange = z.infer<typeof wireChangeSchema>

// Форми беруться з логічної схеми, як і варіанти операції: змінюються лише
// `object` і поля ТЧ, а імена у фільтрі, сортуванні й `include` — ті самі
// рядки, тепер фізичні колонки.
const [
  card,
  list,
  count,
  ownerLines,
  sectionList,
  sectionCount,
  registerPage,
  registerCount,
  groups,
  registerGroups,
  values,
] = readQuerySchema.out.options

// Повтор id тут не перевіряється: після мапінгу його відхиляє логічна схема
// зі шляхом на дублі.
const wireSectionIdsSchema = z.array(elementIdSchema).min(1)

/**
 * A read query in wire form: the logical forms with the object by UUID,
 * physical columns in `where`, `orderBy`, `include`, `groupBy` and `sum`, paths
 * of ids joined by `/` in `values`, and section ids in `tabularSection` and
 * `tabularSections`. A list and a card without
 * `tabularSections` may carry `known` (a conditional read);
 * any other form with `known` is refused with `reason: "known-form"`.
 */
// Форму з `known` перевіряє препроцесор до розбору форми: суворий об'єкт
// інших форм відхилив би `known` як зайвий ключ без причини, а
// `queryFormSchema` переносить лише шлях і текст відмови форми.
export const wireReadQuerySchema = z.preprocess(
  (value, ctx) => {
    if (
      isPlainObject(value) &&
      Object.hasOwn(value, "known") &&
      !knownFormAllowed(value)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["known"],
        message:
          "known is allowed only on a list or a card without tabularSections",
        params: { reason: "known-form" },
      })
    }
    return value
  },
  queryFormSchema([
    card.extend({
      object: wireObjectSchema,
      tabularSections: z
        .union([z.literal(true), wireSectionIdsSchema])
        .optional(),
      known: knownSchema.optional(),
    }),
    list.extend({ object: wireObjectSchema, known: knownSchema.optional() }),
    count.extend({ object: wireObjectSchema }),
    ownerLines.extend({
      object: wireObjectSchema,
      tabularSection: elementIdSchema,
    }),
    sectionList.extend({
      object: wireObjectSchema,
      tabularSection: elementIdSchema,
    }),
    sectionCount.extend({
      object: wireObjectSchema,
      tabularSection: elementIdSchema,
    }),
    // Регістр і `recorder.object` — UUID; імена колонок — фізичні, як в
    // об'єкта.
    registerPage.extend({
      register: wireObjectSchema,
      source: registerSourceSchema(wireObjectSchema),
    }),
    registerCount.extend({
      register: wireObjectSchema,
      source: registerSourceSchema(wireObjectSchema),
    }),
    groups.extend({ object: wireObjectSchema }),
    registerGroups.extend({
      register: wireObjectSchema,
      source: registerSourceSchema(wireObjectSchema),
    }),
    values.extend({ object: wireObjectSchema }),
  ])
)

/** Every wire read form: object forms and register forms. */
export type WireServerReadQuery = z.infer<typeof wireReadQuerySchema>

/** Wire register read forms (told apart by the `register` key). */
export type WireRegisterReadQuery = Extract<
  WireServerReadQuery,
  { register: unknown }
>

/** Wire object read forms only; register forms are `WireServerReadQuery`. */
export type WireReadQuery = Exclude<WireServerReadQuery, { register: unknown }>

const wireRowSchema = z.record(z.string(), z.unknown())

// Клітинки одного рядка списку: ключі `values` і `hidden` — id шляху через
// «/». Які поля бувають, знає лише запит, тож судить декодер.
const wireCellsSchema = z.strictObject({
  values: wireRowSchema,
  hidden: z.array(z.string()).optional(),
})

/** The values of the fields through references beside one wire row. */
export type WireReadCells = z.infer<typeof wireCellsSchema>

/**
 * A read result in wire form: rows keyed by physical columns (or markers
 * of rows the client holds, see `readResultFromWire`), `included` keyed by
 * the target object's UUID, `ownerVersion` as integer text (a version, like
 * the version column), `cells` of a list beside its rows; or a count; or groups (key and sums by physical
 * columns, sums as text).
 */
export const wireReadResultSchema = z.union([
  z.strictObject({
    // Рядок, маркер незмінного рядка (позиція в `known`) чи частковий
    // маркер `{ $known, <колонки copy> }`. Частковий маркер від рядка
    // відрізняє відсутність колонки ключа, а її знає лише каталог, тож
    // об'єкт тут — будь-який; індекс `$known` перевіряє декодер.
    rows: z.array(z.union([z.int().min(0), wireRowSchema])),
    // Місце в місце з `rows`, зокрема з маркерами: клітинки маркер не несе.
    cells: z.array(wireCellsSchema).optional(),
    included: z.record(wireObjectSchema, z.array(wireRowSchema)).optional(),
    ownerVersion: z.string().regex(INTEGER_TEXT).optional(),
    // Сторінку обрізано за бюджетом відповіді: є ще рядки. Що `more` буває
    // лише на сторінці, тримає обробник, а не схема.
    more: z.literal(true).optional(),
  }),
  z.strictObject({
    count: z.int().min(0),
    capped: z.literal(true).optional(),
  }),
  z.strictObject({
    // Колонки ключа й сум судить декодер: їх знає лише каталог і запит.
    groups: z.array(
      z.strictObject({
        key: wireRowSchema,
        count: z.int().min(0),
        sum: z.record(z.string(), z.string().nullable()).optional(),
      })
    ),
  }),
])

export type WireReadResult = z.infer<typeof wireReadResultSchema>

// Хеші ядер за UUID об'єкта: клієнт каже, з якими контрактами він збирав
// команду, і сервер відмовляє `stale-client`, якщо вони застаріли.
const kernelsSchema = z.record(wireObjectSchema, kernelHashSchema).optional()

// Епоха, у якій клієнт дістав `expectedVersion` операцій: номер без неї
// порівнянний лише випадково (`client-write.md` «Конфлікт»). Одна на запит —
// сервер судить пакет цілком.
const runEpochSchema = versionEpochSchema.optional()

// Рівно один з `operation`/`batch`: дві суворі гілки, тож обидва разом чи жодне
// відхиляє кожна гілка, а `z.infer` дає тип, де TypeScript вимагає рівно одне.
// Причину межі з вкладених помилок гілок бере `decidingIssue`.
const runRequestSchema = z.union([
  z.strictObject({
    type: z.literal("run"),
    operation: wireOperationSchema,
    // `never` лише для типу: без нього TypeScript пропустить обидва поля разом.
    batch: z.never().optional(),
    kernels: kernelsSchema,
    versionEpoch: runEpochSchema,
  }),
  z.strictObject({
    type: z.literal("run"),
    operation: z.never().optional(),
    batch: lengthLimited(
      z.array(wireOperationSchema).min(1),
      BATCH_MAX,
      LIMIT_REASONS.batchTooLarge
    ),
    kernels: kernelsSchema,
    versionEpoch: runEpochSchema,
  }),
])

const wireRunOperationSchema = runOperationResultSchema(wireRowSchema)

// Спільне обох форм результату: бюджет відповіді цих полів не урізає.
// Епоха обов'язкова й не `null`: версії результату порівнянні з версіями
// сховища лише в одній епосі, а шляху write-back без епохи немає
// (`client-write.md` «Спроба й write-back»).
// `null` від сервера — база без епохи, дефект для клієнта.
const wireRunRestShape = {
  changes: z.array(wireChangeSchema),
  epoch: versionEpochSchema,
}

/**
 * The value of a `run` response as the client accepts it (`docs/architecture/data-read.md`
 * «Конверт і обробник», `docs/architecture/client-write.md` «Спроба й write-back»): an element per operation with its row in
 * wire form, the change set and the row version epoch of the command
 * transaction. Over the response budget it carries `rowsOmitted: true`, and
 * then no element has `row`.
 */
// Дві суворі гілки: часткове урізання (рядок поруч з ознакою чи елемент без
// рядка без неї) відхиляє кожна. Рядок видачі форма сама не відрізняє: record
// приймає будь-який об'єкт. Його, як і місце `null` у рядку й версіях, судить
// `wireRunResultFor` за позицією операції.
export const wireRunResultSchema = z.union([
  z.strictObject({
    operations: z.array(wireRunOperationSchema),
    // `never` лише для типу: ознаку можна читати до звуження гілки.
    rowsOmitted: z.never().optional(),
    ...wireRunRestShape,
  }),
  z.strictObject({
    operations: z.array(wireRunOperationSchema.omit({ row: true })),
    rowsOmitted: z.literal(true),
    ...wireRunRestShape,
  }),
])

/**
 * When the result row of an action is `null` — the operation has no row
 * visible to the client: the closed table action → condition (principals
 * spec §5.2, principal keys spec §5.3). `provisionPrincipal` on the global
 * level inserts a Users row its actor may not read; `revokePrincipalKey`
 * changes no row of the catalog; the records of a `write` have no id.
 */
// Умова — за дією, а не спільна `user === undefined`: відкликання ключа
// `user` не має, а рядка не має завжди. Одне джерело для T0, T3 і T4.
export const ROWLESS_OPERATIONS: Readonly<
  Partial<Record<ObjectOperation, (op: { user?: unknown }) => boolean>>
> = {
  // Рівень провізії T3 бере з факту каталогу й вимагає `user` рівно на
  // довіднику членства, тож без `user` операція — глобальна і в запиті, і
  // на дроті.
  provisionPrincipal: (op) => op.user === undefined,
  revokePrincipalKey: () => true,
  write: () => true,
}

/**
 * Whether the result row of an operation is `null` by its position
 * ({@link ROWLESS_OPERATIONS}).
 */
// `Object.hasOwn`: дія — рядок із дроту, а `"constructor"` чи `"toString"`
// знайшлися б у прототипі запису.
export const isRowlessOperation = (op: {
  action: string
  user?: unknown
}): boolean =>
  Object.hasOwn(ROWLESS_OPERATIONS, op.action) &&
  ROWLESS_OPERATIONS[op.action as ObjectOperation]?.(op) === true

/**
 * The actions whose `previousVersion` is `null` — the operation has no version
 * of the row before it: a closed list. Every other action carries an integer.
 */
// Не `ROWLESS_OPERATIONS`: `create` і видача рядок мають, а версії «до» — ні.
// `provisionPrincipal` на рівні скоупу змінює наявний рядок, але його ядро
// версії «до» не дає, а черга T4 цієї дії не виконує — свідомий виняток.
export const ACTIONS_WITHOUT_PREVIOUS_VERSION: readonly string[] = [
  "create",
  "issueInvitation",
  "provisionPrincipal",
  "issuePrincipalKey",
  "revokePrincipalKey",
  "write",
] satisfies readonly ObjectOperation[]

/**
 * The actions whose `writtenVersion` is `null` — the operation leaves no row
 * with a version: a closed list. Every other action carries an integer.
 */
// Окремий від `ACTIONS_WITHOUT_PREVIOUS_VERSION` перелік: `create` версії «до»
// не має, а «після» має; `delete` — навпаки: версія у відповіді його ядра
// належить уже видаленому рядку. `provisionPrincipal` — той самий свідомий
// виняток, що й для «до», на обох рівнях.
export const ACTIONS_WITHOUT_WRITTEN_VERSION: readonly string[] = [
  "delete",
  "issueInvitation",
  "provisionPrincipal",
  "issuePrincipalKey",
  "revokePrincipalKey",
  "write",
] satisfies readonly ObjectOperation[]

/** The version fields of a result element: field, actions without it, its name. */
const VERSION_FIELDS = [
  ["previousVersion", ACTIONS_WITHOUT_PREVIOUS_VERSION, "previous version"],
  ["writtenVersion", ACTIONS_WITHOUT_WRITTEN_VERSION, "written version"],
] as const

/**
 * The run result checked against the operations of its request (invitations
 * spec §4, principal keys spec §5.3): one element per operation. The row of an
 * issue operation must be its issue row (`ISSUE_ROW_SCHEMAS`) and must be
 * present (the response budget never cuts it); a row of any other operation
 * must not be shaped like an issue row. The row of a rowless operation
 * ({@link isRowlessOperation}) is `null`, and `null` in any other element is a
 * server defect. `previousVersion` and `writtenVersion` are `null` only where
 * the action has none. Messages carry no value, so a refused secret or key
 * does not reach an error text.
 */
// Позиція елемента — позиція операції (`operations` результату — у вхідному
// порядку), тож варіант розрізняє запит, а не вміст рядка.
export function wireRunResultFor(
  operations: readonly { action: string; user?: unknown }[]
) {
  return wireRunResultSchema.superRefine((result, ctx) => {
    if (result.operations.length !== operations.length) {
      ctx.addIssue({
        code: "custom",
        path: ["operations"],
        message:
          "operations must have one element per operation of the request",
      })
      // Позиції вже не відповідають операціям: далі судити нічого, а виняток
      // тут дав би клієнтові долю `unknown` замість `applied`.
      return
    }
    operations.forEach((op, i) => {
      const versions = result.operations[i]!
      for (const [field, without, name] of VERSION_FIELDS) {
        const versionless = without.includes(op.action)
        if (versionless !== (versions[field] === null)) {
          ctx.addIssue({
            code: "custom",
            path: ["operations", i, field],
            message: versionless
              ? `${op.action} has no ${name}, it must be null`
              : `the ${name} of ${op.action} must be an integer`,
          })
        }
      }
      // Понад бюджет рядка немає в жодному елементі: `undefined` не проходить
      // лише там, де рядок обов'язковий, — у видачі.
      const row = result.rowsOmitted ? undefined : result.operations[i]!.row
      const rowless = isRowlessOperation(op)
      if (!result.rowsOmitted && rowless !== (row === null)) {
        ctx.addIssue({
          code: "custom",
          path: ["operations", i, "row"],
          message: rowless
            ? `the row of ${op.action} must be null here`
            : "only a rowless operation returns a null row",
        })
        return
      }
      const issue = issueRowSchemaOf(op.action)
      if (issue !== undefined && !issue.safeParse(row).success) {
        ctx.addIssue({
          code: "custom",
          path: ["operations", i, "row"],
          message: `the row of ${op.action} must be its issue row`,
        })
      } else if (issue === undefined && isIssueRow(row)) {
        ctx.addIssue({
          code: "custom",
          path: ["operations", i, "row"],
          message: "only an issue operation returns an issue row",
        })
      }
    })
  })
}

/** The catalog version a `version` part returns. */
export const versionValueSchema = z.strictObject({
  snapshotHash: z.string(),
  objects: z.record(wireObjectSchema, kernelHashSchema),
  // Необов'язкове: значення без регістрів (фейк T4, проєкт без регістрів) його
  // не несе.
  /** Read-form hashes of the catalog's registers, by register UUID. */
  registers: z.record(wireObjectSchema, z.string()).optional(),
})

export type VersionValue = z.infer<typeof versionValueSchema>

/**
 * One part of a `read` request: a read query (with `known`, where its form
 * allows), the catalog version or the rights snapshot (`known` — the
 * `rightsVersion` the client holds).
 */
export const wireReadPartSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("query"), query: wireReadQuerySchema }),
  z.strictObject({ type: z.literal("version") }),
  z.strictObject({
    type: z.literal("rights"),
    known: rightsVersionSchema.optional(),
  }),
])

export type WireReadPart = z.infer<typeof wireReadPartSchema>

/**
 * The value of a `read` request: the row version epoch of its transaction
 * (`null` without a transaction or an epoch) and an outcome per part, in
 * request order.
 */
export const wireReadPartsResultSchema = z.strictObject({
  epoch: versionEpochSchema.nullable(),
  items: z
    .array(
      z.union([
        z.strictObject({
          ok: z.literal(true),
          value: z.union([
            wireReadResultSchema,
            versionValueSchema,
            rightsValueSchema,
          ]),
        }),
        z.strictObject({ ok: z.literal(false), error: wireCommandErrorSchema }),
      ])
    )
    .min(1)
    .max(READ_BATCH_MAX),
})

export type WireReadParts = z.infer<typeof wireReadPartsResultSchema>

// Одна частина `rights` на пакет: знімок один на транзакцію. Відмова — на
// шляху другої частини; решту частин, як і раніше, перевіряє обробник.
// Частина, що кидає при читанні (відкликаний проксі), — не `rights`: її
// відмову дає обробник, а не конверт.
const isRightsPart = (item: unknown): boolean => {
  try {
    return isPlainObject(item) && item.type === "rights"
  } catch {
    return false
  }
}

function onePerBatch(items: unknown[], ctx: z.RefinementCtx) {
  let seen = false
  items.forEach((item, i) => {
    if (!isRightsPart(item)) return
    if (seen) {
      ctx.addIssue({
        code: "custom",
        path: [i],
        message: "at most one rights part per read",
      })
    }
    seen = true
  })
}

/**
 * A request to form a report: `report` is its `id`, `readHash` the hash of its
 * catalog entry the settings were made with. The settings are always full, also
 * for an untouched declared variant. It is not a part of a `read`: a long
 * report must not hold back the rights and the lists. The value of the response
 * is `reportResultSchema`.
 */
export const wireReportRequestSchema = z.strictObject({
  type: z.literal("report"),
  report: wireObjectSchema,
  readHash: kernelHashSchema,
  settings: reportRequestSettingsSchema,
})

export type WireReportRequest = z.infer<typeof wireReportRequestSchema>

/**
 * How many changed places one `fill` may name: four cells of every line of the
 * longest tabular section.
 */
export const FILL_CHANGED_MAX = 4 * TABULAR_LINES_MAX

/**
 * A request to the `filling` hook of an object: the working values of a form
 * go, the changes come back, nothing is written. `values`, `tabularSections` and
 * the names in `changed` are in the wire form of a `run` operation: a section by
 * its id, an attribute by its physical column (a polymorphic reference by the
 * first of its two). `null` is an erased value, also where a `run` demands one.
 * There is no version: the call checks nothing against the stored row. It is not
 * a part of a `read`: a slow hook must not hold back the lists. The value of the
 * response is {@link wireFillResultSchema}.
 */
export const wireFillRequestSchema = z.strictObject({
  type: z.literal("fill"),
  object: wireObjectSchema,
  target: z.union([
    z.strictObject({
      new: z.literal(true),
      /** The scope the new row will belong to; none for an object without one. */
      scope: z.guid().optional(),
    }),
    z.strictObject({ id: z.guid() }),
  ]),
  cause: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("new") }),
    z.strictObject({
      type: z.literal("change"),
      /**
       * In the order of the last change; `rowId` comes with `section`.
       * `previous` — the columns of the attribute (two of a polymorphic
       * reference) as in `values`; a hint, see `FillChange`.
       */
      changed: lengthLimited(
        z
          .array(
            z.union([
              z.strictObject({
                attribute: z.string(),
                previous: wireRowSchema.optional(),
              }),
              z.strictObject({
                section: elementIdSchema,
                rowId: z.guid(),
                attribute: z.string(),
                previous: wireRowSchema.optional(),
              }),
            ])
          )
          .min(1),
        FILL_CHANGED_MAX,
        LIMIT_REASONS.payloadTooLarge
      ),
    }),
  ]),
  /** The row the new one is filled from. */
  source: z.strictObject({ object: wireObjectSchema, id: z.guid() }).optional(),
  values: createSchema.shape.values,
  tabularSections: wireTabularSectionsSchema.optional(),
  kernels: kernelsSchema,
})

export type WireFillRequest = z.infer<typeof wireFillRequestSchema>

/**
 * The value of a `fill` response: the changes in wire form. An absent name
 * leaves the value, `null` erases it; a section is its whole array of lines, each
 * with its key.
 */
export const wireFillResultSchema = z.strictObject({
  values: wireRowSchema.optional(),
  tabularSections: wireTabularSectionsSchema.optional(),
})

export type WireFillResult = z.infer<typeof wireFillResultSchema>

/** A request to the data transport: the session subject and one request. */
// Частини конверт бере будь-якими: кожну перевіряє `wireReadPartSchema` в
// обробнику, тож хибна чи невідома частина відмовляє лише собі, а новіший
// клієнт на старішому сервері не перезавантажується. Межа — до розбору.
export const dataRequestSchema = z.strictObject({
  subject: z.string(),
  request: z.union([
    z.strictObject({
      type: z.literal("read"),
      items: lengthLimited(
        z.array(z.unknown()).min(1),
        READ_BATCH_MAX,
        LIMIT_REASONS.batchTooLarge
      ).superRefine(onePerBatch),
    }),
    wireReportRequestSchema,
    wireFillRequestSchema,
    runRequestSchema,
  ]),
})

export type DataRequest = z.infer<typeof dataRequestSchema>

/**
 * A response of the data transport; `serverHash` is the server's catalog
 * hash, `requestId` the id of the request (the field pattern of the
 * diagnostic event). Optional: a refusal the client synthesizes has none.
 */
export const dataResponseSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    value: z.unknown(),
    serverHash: z.string(),
    requestId: diagnosticEventSchema.shape.requestId.optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: wireCommandErrorSchema,
    serverHash: z.string(),
    requestId: diagnosticEventSchema.shape.requestId.optional(),
  }),
])

export type DataResponse = z.infer<typeof dataResponseSchema>

/** The response to a `run` request: the error of a write carries `fate`. */
export const runResponseSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    value: z.unknown(),
    serverHash: z.string(),
    requestId: diagnosticEventSchema.shape.requestId.optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: wireWriteErrorSchema,
    serverHash: z.string(),
    requestId: diagnosticEventSchema.shape.requestId.optional(),
  }),
])

export type RunResponse = z.infer<typeof runResponseSchema>
