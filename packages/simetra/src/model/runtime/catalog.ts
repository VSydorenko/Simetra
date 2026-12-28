import { z } from "zod"
import { catalogRoleNameSchema } from "../schemas/catalog"
import { elementIdSchema } from "../schemas/element-id"
import { enumToneSchema } from "../schemas/enumeration"
import { localizedStringSchema } from "../schemas/localized-string"
import { metadataKindSchema } from "../schemas/metadata-kind"
import { registerPeriodicitySchema } from "../schemas/information-register"
import { metadataRefSchema } from "../schemas/metadata-ref"
import { saveModeSchema } from "../schemas/save-mode"
import { SEARCH_MODES } from "../schemas/search"
import { storageSchema } from "../schemas/storage"
import { EMPTY_VALUES, LOGICAL_TYPES } from "../schemas/value-type"
import { STANDARD_ACTIONS } from "../kinds/actions"
import { columnsOf } from "./columns"
import {
  OBJECT_OPERATIONS,
  isStandardCommandOperation,
  type StandardCommandOperation,
} from "./operation"
import { reportIssues, runtimeReportSchema } from "./catalog-report"
import { VIRTUAL_TABLE_KINDS, type RegisterReadQuery } from "./read"
import { sameValue } from "./same-value"

/**
 * Base types a bound parameter is cast to. Без `character`: `$n::character`
 * — це `char(1)`, який мовчки обрізав би значення.
 */
export const CAST_TYPES = [
  "text",
  "uuid",
  "boolean",
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "real",
  "double precision",
  "date",
  "timestamp with time zone",
  "timestamp without time zone",
  "time without time zone",
  "interval",
  "character varying",
  "bytea",
  "json",
  "jsonb",
] as const

// Тип приведення потрапляє в SQL без лапок, тож форма закрита: базовий тип
// з переліку, можливо масив.
const CAST_TYPE = new RegExp(`^(?:${CAST_TYPES.join("|")})(?:\\[\\])?$`)

export const castTypeSchema = z.string().regex(CAST_TYPE)

export const qualifiedNameSchema = z.strictObject({
  schema: z.string(),
  name: z.string(),
})

/**
 * An attribute of the shared catalog part: what both the runtime catalog and
 * the client catalog know about it (`docs/architecture/client-data.md` «Клієнтський каталог»).
 */
export const catalogEntryAttributeSchema = z.strictObject({
  /**
   * The id of the model element behind the attribute: the UUID of a declared
   * attribute, or `standardElementId` of the object for a standard one.
   * Absent on a service attribute (`service`) and on a column of a standard
   * tabular section: the interface does not address them. A register measure
   * carries the id of its resource.
   */
  id: elementIdSchema.optional(),
  name: z.string(),
  /** Заголовок з метаданих, усі мови як є; без нього споживач показує `name`. */
  title: localizedStringSchema.optional(),
  column: z.string(),
  type: z.enum([...LOGICAL_TYPES, "Raw"]),
  array: z.literal(true).optional(),
  required: z.boolean(),
  /**
   * Колонка NOT NULL (факт фізики, не «обов'язкова при вставці»): `required`
   * цього не каже, бо колонка з DEFAULT не обов'язкова, але NULL не вміщає.
   * Є лише коли істина — тим самим ключем рядка, що й `generated`.
   */
  notNull: z.literal(true).optional(),
  /**
   * An attribute of a document that posting requires, in the header or in a
   * line: a draft may lack it, so `required` does not say it.
   */
  requiredOnPost: z.literal(true).optional(),
  /**
   * An attribute of a catalog with folders that an item requires and a folder
   * never has: a command that creates an item must give it, yet the column is
   * nullable, so `required` does not say it.
   */
  requiredForItem: z.literal(true).optional(),
  /**
   * An attribute of a catalog with folders that an item cannot keep empty, also
   * when it has a default: what `notNull` says of a column, which here is
   * nullable because a folder has no value.
   */
  notNullForItem: z.literal(true).optional(),
  /**
   * The bounds of a number, as the metadata declares them: an input tells the
   * person before the save. The barrier is the CHECK of the column. Only on
   * attributes of objects: a measure of a register has none.
   */
  positive: z.literal(true).optional(),
  nonNegative: z.literal(true).optional(),
  minValue: z.union([z.number(), z.string()]).optional(),
  maxValue: z.union([z.number(), z.string()]).optional(),
  /**
   * A numeric attribute of a tabular section whose sum the screen shows under
   * the lines. Only a mark for the screen: the server neither reads the mark
   * nor counts the sum.
   */
  total: z.literal(true).optional(),
  /** The system gives the value when the field is left empty: a number of a record. */
  autonumber: z.literal(true).optional(),
  /**
   * The date of a document: a command may omit it on create (now), or give a
   * calendar day `YYYY-MM-DD` instead of a moment, and the system chooses the
   * time within that day.
   */
  autotime: z.literal(true).optional(),
  maxLength: z.int().min(1).optional(),
  precision: z.int().min(1).optional(),
  scale: z.int().min(0).optional(),
  insert: z.boolean(),
  update: z.boolean(),
  generated: z.literal(true).optional(),
  /**
   * Значення змінюється без підвищення версії рядка: копія носія прав чи
   * генерована з неї колонка. Частковий маркер `known` несе його поточним.
   */
  copy: z.literal(true).optional(),
  /**
   * A service attribute, not one for a person: the scope carrier or a rights
   * copy (`copy`). The compiler decides; the interface only reads the mark.
   */
  service: z.literal(true).optional(),
  /**
   * A numeric code or number of a record: a person reads its digits as a name,
   * so they are shown without digit groups.
   */
  identifier: z.literal(true).optional(),
  /**
   * Значення `Ref` на перерахування: логічне ім'я, мітка бази й назва для
   * людини. Мітку бази інтерфейс не показує. `tone` — тон крапки біля назви.
   */
  enumValues: z
    .array(
      z.strictObject({
        name: z.string(),
        label: z.string(),
        title: localizedStringSchema.optional(),
        tone: enumToneSchema.optional(),
      })
    )
    .optional(),
  pair: z
    .strictObject({
      typeColumn: z.string(),
      targets: z.array(
        z.strictObject({ object: metadataRefSchema, label: z.string() })
      ),
    })
    .optional(),
  /**
   * Ціль одноцільового `Ref` на об'єкт: id об'єкта моделі й ім'я FK, за яким
   * читання приєднує ціль (`include`). Стандартне посилання шапки (власник,
   * батько, автор, учасник) — теж `Ref` із `ref`; без FK воно лишається `UUID`.
   * Перерахування, масив і пара FK не мають, тож і `ref` теж. `crossScope` — свідомо міжскоупове посилання:
   * вибір цілі не звужує її скоупом рядка; ключ є лише коли істина.
   */
  ref: z
    .strictObject({
      object: z.string(),
      constraint: z.string(),
      crossScope: z.literal(true).optional(),
    })
    .optional(),
  /**
   * The conditions of `choice` of a single Ref: a target is offered when its
   * `attribute` equals the own `from`; an empty own value sets no condition.
   * `header` — `from` of a tabular section attribute is in the header, not in
   * the row. Present only when there is a condition.
   */
  choice: z
    .array(
      z.strictObject({
        attribute: z.string(),
        from: z.string(),
        header: z.literal(true).optional(),
      })
    )
    .min(1)
    .optional(),
  /** Лише ефективно лінивий реквізит шапки: списочне читання його не віддає. */
  load: z.literal("lazy").optional(),
  /**
   * The effective byte limit of a command input value (`docs/architecture/server-command.md` «Межі входу»):
   * UTF-8 bytes of its JSON wire form; Text, Json, Bytes and arrays only.
   */
  maxBytes: z.int().positive().optional(),
  /**
   * Початкове значення з метаданих для форми створення: скаляр чи `empty`.
   * Заповнення `fill` (`now`, `today`, `newUuid`) тут немає: його рахує база
   * на вставці, клієнт не підміняє її годинник.
   */
  defaultValue: z
    .union([
      z.string(),
      z.number(),
      z.boolean(),
      z.strictObject({
        empty: z.literal(EMPTY_VALUES),
      }),
    ])
    .optional(),
})

/** A runtime attribute: the shared part plus the database types of T3. */
export const runtimeAttributeSchema = catalogEntryAttributeSchema.extend({
  /**
   * Опис з метаданих, усі мови як є. Лише в рантаймі — для каталогу
   * інструментів агента (`docs/architecture/metadata-pipeline.md` «Каталог
   * рантайму»); `title` — у спільній частині.
   */
  description: localizedStringSchema.optional(),
  /** Лише для `type` і декодування; у SQL не йде. */
  pgType: z.string(),
  castType: castTypeSchema,
  /**
   * Нормалізована колонка поля пошуку (спека П2 §5, «Поля пошуку»):
   * `startsWith` читає за нею індекс. До клієнта не переходить.
   */
  search: z.string().optional(),
  /**
   * A SQL handler assigns a column of the attribute before the row is stored, so
   * the server does not refuse an empty value of it on `create` and `update`:
   * the value the handler gives is known only to the database. Only for an
   * attribute whose empty value the database refuses (NOT NULL, a CHECK, the
   * kernel of posting): with no such guard (`blankIsEmpty`) the server judges
   * the input, or an empty value the handler leaves would be stored. Only in
   * the runtime catalog.
   */
  filledByHandler: z.literal(true).optional(),
  /**
   * The column has a default of the database that `defaultValue` does not carry
   * (`fill`: `now`, `today`, `newUuid`), so an attribute the input of `create`
   * does not name is not empty in the stored row. Only in the runtime catalog.
   */
  filledByDefault: z.literal(true).optional(),
  /**
   * A text of whitespace only is empty in this standard attribute: a setting of
   * the object asks for a value a person can read. No constraint of the
   * database holds it. Only in the runtime catalog: the form leaves the verdict
   * to the server.
   */
  blankIsEmpty: z.literal(true).optional(),
})

export const runtimeConstraintSchema = z
  .strictObject({
    name: z.string(),
    kind: z.enum(["primaryKey", "unique", "check", "foreignKey"]),
    columns: z.array(z.string()),
    /** Колонки цілі FK у порядку `columns`; лише в `foreignKey`. */
    references: z.array(z.string()).optional(),
  })
  .refine(
    (c) =>
      c.references === undefined ||
      (c.kind === "foreignKey" && c.references.length === c.columns.length),
    {
      path: ["references"],
      message: "references belong to a foreign key, one per column",
    }
  )

/** A tabular section of the shared catalog part. */
export const catalogEntrySectionSchema = z.strictObject({
  /**
   * The section id as a model element: the UUID of a declared section or
   * the synthetic id of a standard one. The wire form names the section by it.
   */
  // Id, а не ім'я: ім'я змінюється перейменуванням, форма передачі — ні.
  id: elementIdSchema,
  name: z.string(),
  /** Заголовок ТЧ з метаданих; опису в ТЧ немає. */
  title: localizedStringSchema.optional(),
  table: qualifiedNameSchema,
  key: z.string(),
  keyName: z.string(),
  parent: z.string(),
  parentName: z.string(),
  lineNumber: z.string(),
  lineNumberName: z.string(),
  /** FK рядка ТЧ на власника: за всіма його колонками ТЧ корелює з рядком власника. */
  parentConstraint: z.string(),
  attributes: z.array(catalogEntryAttributeSchema),
})

/** A runtime tabular section: the shared part plus its constraints. */
export const runtimeSectionSchema = catalogEntrySectionSchema
  .extend({
    attributes: z.array(runtimeAttributeSchema),
    constraints: z.array(runtimeConstraintSchema),
  })
  .refine(
    (section) =>
      section.constraints.some(
        (c) =>
          c.name === section.parentConstraint &&
          c.kind === "foreignKey" &&
          c.references !== undefined
      ),
    {
      path: ["parentConstraint"],
      message: "parentConstraint names no foreign key with references",
    }
  )

export const runtimeOperationTargetSchema = z.strictObject({
  function: qualifiedNameSchema,
  context: z.string(),
})

/**
 * The target of a standard command: its context is a standard action, which
 * the shared part shows as the right of the command (`operationFacts`).
 */
// Платформні операції — ні: контекст ключів принципала — не дія прав.
export const runtimeCommandTargetSchema = runtimeOperationTargetSchema.extend({
  context: z.enum(STANDARD_ACTIONS),
})

/**
 * `post` документа (`docs/architecture/posting.md` «Ядра проведення», «Події й
 * читання для контролю»): імена відкладених FK реєстратора (T3 мапить `23503` з
 * таким іменем у `reopen-without-post`) і регістри з читанням для контролю.
 * Обидва переліки йдуть у `kernelHash` разом з рештою `operations`:
 * перейменування чи нова функція — інший контракт ядра.
 */
export const runtimePostTargetSchema = runtimeCommandTargetSchema.extend({
  recorderForeignKeys: z.array(
    z.strictObject({
      registerId: z.guid(),
      table: qualifiedNameSchema,
      name: z.string(),
    })
  ),
  /** Регістри рухів документа із записом у `registers`: `<doc>_<reg>_balance_check`. */
  registers: z.array(
    z.strictObject({
      register: z.guid(),
      balanceCheck: qualifiedNameSchema,
    })
  ),
})

/** SHA-256 hex of the canonical form of a canonical form (an entry's operations, a register read form). */
export const kernelHashSchema = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * A rights carrier of a catalog entry (`docs/architecture/client-data.md` «Кеш прав клієнта»): a header attribute by
 * its logical name or the key itself.
 */
export const catalogRightsCarrierSchema = z.union([
  z.strictObject({ attribute: z.string() }),
  z.strictObject({ key: z.literal(true) }),
])

/**
 * Whose id a carrier holds: the user's, or my member's of a scope kind.
 */
// Не `membership`: це ім'я в каталозі — серверний факт довідника членства.
export const catalogRightsSubjectSchema = z.union([
  z.strictObject({ users: z.literal(true) }),
  z.strictObject({ scopeKind: z.string() }),
])

/**
 * An extent a grant may limit an action to (`docs/architecture/rights.md`
 * «Обсяг: власність, контейнер, вимір»).
 */
export const catalogRightsExtentSchema = z.discriminatedUnion("form", [
  z.strictObject({ form: z.literal("any") }),
  z.strictObject({ form: z.literal("own") }),
  z.strictObject({ form: z.literal("dimension"), dimensionId: z.guid() }),
])

/**
 * The rights contract of a catalog object or register (`docs/architecture/client-data.md` «Кеш прав клієнта»): what the client
 * rights evaluator needs to judge an action without the database.
 */
export const catalogRightsSchema = z.strictObject({
  /** A vocabulary word or the UUID of a custom action, with its extents. */
  actions: z.array(
    z.strictObject({
      action: z.string(),
      extents: z.array(catalogRightsExtentSchema),
    })
  ),
  ownership: z.array(
    z.strictObject({
      carrier: catalogRightsCarrierSchema,
      owner: catalogRightsSubjectSchema,
    })
  ),
  access: z.array(
    z.strictObject({
      dimensionId: z.guid(),
      carrier: catalogRightsCarrierSchema,
      /**
       * A rights signal follows every change of the dimension values: a
       * relation of a registry kind. A dimension function or an adopted
       * `CustomTable` relation freshens only by interval.
       */
      fresh: z.boolean(),
      /** The relation subject; a dimension function has none. */
      subject: catalogRightsSubjectSchema.optional(),
    })
  ),
  binding: z
    .strictObject({
      containerId: z.guid(),
      carrier: catalogRightsCarrierSchema,
    })
    .optional(),
  /**
   * The read boundaries of the main table: `tenant` and `users` are its
   * `RESTRICTIVE` policies, `own` says that every extent of the object is `own`.
   */
  readBoundary: z.array(z.enum(["tenant", "users", "own"])),
  /** A scope kind root; `author` — the carrier `create@own` judges. */
  root: z
    .strictObject({ author: catalogRightsCarrierSchema.optional() })
    .optional(),
  /**
   * The set function of the object's scope kind: generated from membership
   * or verbatim SQL. Only on a scoped object.
   */
  scopeSet: z.enum(["membership", "verbatim"]).optional(),
})

/** Роль поля регістра: вимір, ресурс чи реквізит (`docs/architecture/registers.md` «Каталог рантайму»). */
export const registerFieldRoleSchema = z.enum([
  "dimension",
  "resource",
  "attribute",
])

/** Параметр віртуальної таблиці в логічній формі запиту читання. */
export const registerParameterSchema = z.enum([
  "at",
  "recorder",
  "inclusive",
  "from",
  "to",
  "periodicity",
])

const registerVirtualTableKindSchema = z.enum(VIRTUAL_TABLE_KINDS)

/** Основна таблиця регістра — записи чи рухи: колонки й ключ рядка. */
const registerTableSchema = z.strictObject({
  columns: z.array(catalogEntryAttributeSchema),
  key: z.array(z.string()),
})

/**
 * Запис регістра спільної частини каталогу (регістри «Каталог рантайму»): усе, що
 * треба мапінгу запиту й рядка, будівнику й декодеру, крім імен функцій SQL.
 * `fields` — реквізити регістра за роллю. Основну таблицю несе рівно одне з
 * полів: `records` — записи незалежного регістра відомостей з ключем запису
 * (носій скоупу, виміри, період; в одинака без скоупу порожній), `movements` —
 * рухи регістра накопичення чи підлеглого регістра відомостей з ключем рядка
 * (реєстратор, номер рядка).
 * Віртуальна таблиця несе власні колонки результату й ключ групування.
 * `readHash` — хеш форми читання, за яким клієнт звіряє сумісність
 * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»);
 * `signal` — регістр має канал змін.
 */
export const catalogEntryRegisterSchema = z.strictObject({
  id: z.guid(),
  kind: metadataKindSchema,
  name: z.string(),
  kindLabel: z.string(),
  /** Заголовок з метаданих, усі мови як є: ним відмова називає регістр людині. */
  title: localizedStringSchema.optional(),
  /** Лише в виду, що його має (регістр накопичення: залишки чи оберти). */
  registerType: z.enum(["Balance", "Turnover"]).optional(),
  /**
   * Лише в регістра відомостей: з чим записано `period` — день чи секунду.
   * Функції запису обрізають його самі, тож це факт для форми.
   */
  periodicity: registerPeriodicitySchema.optional(),
  scopeKind: z.guid().optional(),
  fields: z.array(
    catalogEntryAttributeSchema.extend({ role: registerFieldRoleSchema })
  ),
  records: registerTableSchema.optional(),
  movements: registerTableSchema.optional(),
  virtualTables: z.array(
    z.strictObject({
      kind: registerVirtualTableKindSchema,
      parameters: z.array(registerParameterSchema),
      columns: z.array(catalogEntryAttributeSchema),
      key: z.array(z.string()),
    })
  ),
  readHash: kernelHashSchema,
  signal: z.boolean(),
  /**
   * The role every row is open to for reading, as `publicRead` of an object;
   * absent when the register does not declare it.
   */
  publicRead: z.enum(["anon", "authenticated"]).optional(),
  /**
   * Контракт прав, як в об'єкта, — лише в незалежного регістра відомостей:
   * решту регістрів пише проведення.
   */
  rights: catalogRightsSchema.optional(),
  /**
   * The kernel contract hash, as an object has: SHA-256 of the canonical form
   * of the register's operations. Present exactly when the register has the
   * operation `write`: the client catalog does not carry `operations`, so a
   * client tells by it whether a register can be written. The columns of the
   * record key are a part of it: a tab that does not know a new dimension must
   * not write, its `replace` would cover every value of it. A new field does not
   * change it. A read is judged by `readHash` alone.
   */
  kernelHash: kernelHashSchema.optional(),
})

/**
 * The operations of a runtime register: the kernel function of `write` and the
 * physical columns of the record key (the scope carrier, the dimensions, the
 * period; empty for a register without any). The context action follows from
 * the mode of the operation (`REGISTER_WRITE_MODE_ACTIONS`).
 */
export const runtimeRegisterOperationsSchema = z.strictObject({
  write: z.strictObject({
    function: qualifiedNameSchema,
    key: z.array(z.string()),
  }),
})

const runtimeRegisterTableSchema = registerTableSchema.extend({
  // Таблиця — лише серверу, як `function` віртуальної таблиці: T3 будує `FROM`
  // неї; у `readHash` не входить.
  table: qualifiedNameSchema,
  columns: z.array(runtimeAttributeSchema),
})

/**
 * Запис регістра серверного каталогу: спільна частина плюс те, що потрібно
 * лише T3, — основна таблиця, функція віртуальної таблиці й описи колонок з
 * типами бази.
 * Читання залишку для контролю: `balance`
 * з колонками результату тими самими описами, що й реквізити об'єктів
 * (логічне ім'я, колонка, тип моделі, перерахування, ціль посилання), тож
 * рядок декодує той самий декодер, що й рядок читання.
 */
export const runtimeRegisterSchema = catalogEntryRegisterSchema.extend({
  fields: z.array(
    runtimeAttributeSchema.extend({ role: registerFieldRoleSchema })
  ),
  records: runtimeRegisterTableSchema.optional(),
  movements: runtimeRegisterTableSchema.optional(),
  virtualTables: z.array(
    z.strictObject({
      kind: registerVirtualTableKindSchema,
      function: qualifiedNameSchema,
      /**
       * Двійник без згортання, де він є: ті самі параметри й колонки, рядок на
       * доданок. Читає його лише звіт, який згортає сам; у `readHash` не входить.
       */
      rows: qualifiedNameSchema.optional(),
      parameters: z.array(registerParameterSchema),
      columns: z.array(runtimeAttributeSchema),
      key: z.array(z.string()),
    })
  ),
  /** Лише в регістра з ядром запису: разом із `kernelHash`. */
  operations: runtimeRegisterOperationsSchema.optional(),
  /**
   * Обмеження таблиці регістра відомостей: за ними T3 називає реквізит відмови
   * бази, а в підлеглого — зайнятий ключ запису.
   */
  constraints: z.array(runtimeConstraintSchema).optional(),
})

/** The `source` of a register read that names its main table, not a virtual one. */
export type RegisterTableSource = Extract<RegisterReadQuery["source"], string>

/**
 * The table record a register read `source` names: its records, its movements
 * or the virtual table of that kind; `undefined` when the register has none.
 */
export function registerSource<M, V extends { readonly kind: string }>(
  register: {
    readonly records?: M | undefined
    readonly movements?: M | undefined
    readonly virtualTables: readonly V[]
  },
  source: RegisterTableSource | { readonly virtualTable: string }
): M | V | undefined {
  if (source === "records") return register.records
  if (source === "movements") return register.movements
  return register.virtualTables.find((t) => t.kind === source.virtualTable)
}

/**
 * The attribute a key column of a register table belongs to: the column
 * itself, or the pair whose type column it is (a pair is addressed by its
 * `column`). `undefined` when no attribute carries the column.
 */
export function keyColumnAttribute<
  A extends { readonly column: string; readonly pair?: { typeColumn: string } },
>(columns: readonly A[], column: string): A | undefined {
  return columns.find(
    (c) => c.column === column || c.pair?.typeColumn === column
  )
}

/** The attributes a record key is made of, in the order of the table. */
export const recordKeyColumns = <A extends CatalogEntryAttribute>({
  columns,
  key,
}: {
  readonly columns: readonly A[]
  readonly key: readonly string[]
}): A[] =>
  columns.filter((attribute) =>
    columnsOf(attribute).some((column) => key.includes(column))
  )

/** A register that has the operation `write`. */
export type WritableRegister = RuntimeRegister &
  Required<Pick<RuntimeRegister, "operations" | "records">>

/** Whether the operation `write` runs over the register. */
export const isWritableRegister = (r: RuntimeRegister): r is WritableRegister =>
  r.operations !== undefined && r.records !== undefined

/** The attributes of a record key: what names one record of a register. */
export interface RecordKey {
  /** The whole key, in the order of the record. */
  attributes: readonly RuntimeAttribute[]
  /** The scope attribute; none in a register without a scope. */
  carrier: RuntimeAttribute | undefined
  /** None in a register that is not periodic. */
  period: RuntimeAttribute | undefined
  /** The attributes of the key whose empty value a `write` refuses. */
  required: readonly RuntimeAttribute[]
}

/**
 * The record key of a writable register. The input check of `write` and the
 * description for an agent both take it from here.
 */
// У T0, а не поруч із перевіркою входу: тека агента з T3 вище себе не
// імпортує, а друге правило в описі розійшлося б з відмовою.
export function recordKeyOf(register: WritableRegister): RecordKey {
  const attributes = recordKeyColumns({
    columns: register.records.columns,
    key: register.operations.write.key,
  })
  const dimensions = new Set(
    register.fields.flatMap((f) => (f.role === "dimension" ? [f.name] : []))
  )
  // Поза вимірами ключ має лише стандартні реквізити: носія скоупу (UUID) і
  // період (момент).
  const standard = attributes.filter((a) => !dimensions.has(a.name))
  const carrier = standard.find((a) => a.type !== "DateTime")
  const period = standard.find((a) => a.type === "DateTime")
  return {
    attributes,
    carrier,
    period,
    // Порожнє значення такої колонки ядро або не знайшло б мовчки, або база
    // відмовила б без номера запису.
    required: attributes.filter(
      (a) => a === carrier || a === period || a.notNull === true
    ),
  }
}

/**
 * Самоузгодженість записів регістрів каталогу: основна таблиця одна — записи чи
 * рухи; ключі називають колонки своєї таблиці, а віртуальна таблиця з параметром `recorder` має в рухах поле
 * реєстратора (пару), чиї цілі — об'єкти цього ж каталогу: інакше клієнт
 * не мав би, чим мапити `recorder.object` у мітку виду (`p_recorder_type`).
 */
export function registerIssues(
  registers: readonly CatalogEntryRegister[],
  objects: readonly { kind: string; name: string }[],
  ctx: z.RefinementCtx,
  path: readonly (string | number)[]
): void {
  const known = new Set(objects.map((o) => `${o.kind}.${o.name}`))
  registers.forEach((register, index) => {
    const at = (...rest: (string | number)[]) => [...path, index, ...rest]
    const keyIssue = (
      key: readonly string[],
      columns: readonly { column: string; pair?: { typeColumn: string } }[],
      where: (string | number)[]
    ) => {
      if (key.every((k) => keyColumnAttribute(columns, k) !== undefined)) return
      ctx.addIssue({
        code: "custom",
        path: where,
        message: "key names a column the table does not have",
      })
    }
    // Фізична колонка (сама чи колонка мітки пари) належить одному реквізиту:
    // `keyColumnAttribute` бере перший збіг, тож повтор дав би ключ нестачі з
    // двома реквізитами на одну колонку, а мапінг — неоднозначний рядок.
    const columnIssue = (
      columns: readonly CatalogEntryAttribute[],
      where: (string | number)[]
    ) => {
      const physical = columns.flatMap(columnsOf)
      if (new Set(physical).size === physical.length) return
      ctx.addIssue({
        code: "custom",
        path: where,
        message: "a column belongs to more than one attribute",
      })
    }
    if ((register.records === undefined) === (register.movements === undefined))
      ctx.addIssue({
        code: "custom",
        path: at(),
        message:
          "catalog.register-source: the register has both records and movements, or neither. An entry carries exactly one of them: records for an independent information register, movements for a register that documents write. Rebuild both catalogs with `simetra compile --out <dir>`.",
      })
    for (const source of ["records", "movements"] as const) {
      const table = register[source]
      if (table === undefined) continue
      columnIssue(table.columns, at(source, "columns"))
      keyIssue(table.key, table.columns, at(source, "key"))
    }
    register.virtualTables.forEach((table, t) => {
      columnIssue(table.columns, at("virtualTables", t, "columns"))
      keyIssue(table.key, table.columns, at("virtualTables", t, "key"))
      if (!table.parameters.includes("recorder")) return
      // Реєстратор мають лише рухи: записи його колонки не несуть.
      const targets = (register.movements?.columns ?? []).flatMap(
        (c) => c.pair?.targets ?? []
      )
      if (
        targets.length === 0 ||
        !targets.every((x) => known.has(`${x.object.kind}.${x.object.name}`))
      ) {
        ctx.addIssue({
          code: "custom",
          path: at("virtualTables", t, "parameters"),
          message:
            "recorder parameter needs a recorder field whose targets are objects of the catalog",
        })
      }
    })
  })
}

/**
 * `create` кореня виду скоупу (`docs/architecture/rights-administration.md` «Id
 * кореня й `creatorMember`»): T3 генерує id і відхиляє `id` і
 * `tabularSections`; `membership` — id довідника членства каталогу, коли вид
 * має роль з `rootCreator`: тоді `creatorMember` дозволений.
 */
export const runtimeRootCreateSchema = z.strictObject({
  membership: z.string().optional(),
})

/**
 * The operations of a runtime catalog object: the kernel function of each and
 * the action of its rights context.
 */
export const runtimeOperationsSchema = z.strictObject({
  create: runtimeCommandTargetSchema
    .extend({ root: runtimeRootCreateSchema.optional() })
    .optional(),
  update: runtimeCommandTargetSchema.optional(),
  // Лише в документа з рухами (`post`/`unpost` разом).
  post: runtimePostTargetSchema.optional(),
  // `reopen` — ядро повторного відкриття проведеного документа.
  unpost: runtimeCommandTargetSchema
    .extend({ reopen: runtimeCommandTargetSchema.optional() })
    .optional(),
  // `targets` — функція переліку підлеглих рядків, чию позначку ще треба
  // змінити; лише в довідника, що має підлеглі. Без поля позначка не поширюється.
  markDeletion: runtimeCommandTargetSchema
    .extend({ targets: qualifiedNameSchema.optional() })
    .optional(),
  delete: runtimeCommandTargetSchema.optional(),
  // Лише в об'єкта з умовним `publicRead` (Р-D1-11).
  publish: runtimeCommandTargetSchema.optional(),
  unpublish: runtimeCommandTargetSchema.optional(),
  // Лише на довіднику членства виду із запрошеннями (спека запрошень §8).
  issueInvitation: runtimeOperationTargetSchema.optional(),
  // На довіднику членства виду без прийнятих джерел і на «Користувачах»
  // за глобального рівня призначень, лише з `principals` (спека
  // принципалів §5.2).
  provisionPrincipal: runtimeOperationTargetSchema.optional(),
  // Лише на «Користувачах» і лише з `principals`, незалежно від рівнів
  // призначень (спека ключів §5.3); обидві разом: за видачею T3 судить
  // доступність усіх операцій і методів ключів.
  issuePrincipalKey: runtimeOperationTargetSchema.optional(),
  revokePrincipalKey: runtimeOperationTargetSchema.optional(),
})

/** The operations that change an existing row through a lock kernel. */
const LOCKED_OPERATIONS = [
  "update",
  "markDeletion",
  "publish",
  "unpublish",
] as const satisfies readonly (keyof z.infer<typeof runtimeOperationsSchema>)[]

/**
 * The operations the lock kernel may accept: those that change a row, and
 * `post`, whose check before the kernel needs the locked row.
 */
export const LOCK_ACTIONS = [...LOCKED_OPERATIONS, "post"] as const

export type LockAction = (typeof LOCK_ACTIONS)[number]

const operationFactSchema = z.strictObject({
  /** The action the rights context of the operation names. */
  right: z.enum(STANDARD_ACTIONS),
})

/**
 * The operation facts of a catalog entry: which standard commands
 * (`STANDARD_COMMAND_OPERATIONS`) the object executes and the right of each. A
 * hint for the interface; the server judges.
 */
// Ключі названо явно, а не виведено: `satisfies` звіряє їх з таблицею.
export const catalogOperationFactsSchema = z.strictObject({
  create: operationFactSchema.optional(),
  update: operationFactSchema.optional(),
  markDeletion: operationFactSchema
    .extend({
      /**
       * The mark also goes to the subordinate records in both directions. A
       * fact of the object: a single record may have none.
       */
      subordinates: z.literal(true).optional(),
    })
    .optional(),
  delete: operationFactSchema.optional(),
  publish: operationFactSchema.optional(),
  unpublish: operationFactSchema.optional(),
  post: operationFactSchema.optional(),
  unpost: operationFactSchema.optional(),
} satisfies Record<StandardCommandOperation, z.ZodType>)

/**
 * The operation facts of `operations`: the one derivation, for the compiler
 * and for the check of the runtime catalog. Without `operations` there are no
 * facts.
 */
export function operationFactsOf(
  operations: RuntimeOperations | undefined
): CatalogOperationFacts | undefined {
  if (operations === undefined) return undefined
  const facts: CatalogOperationFacts = {}
  for (const operation of OBJECT_OPERATIONS) {
    if (!isStandardCommandOperation(operation)) continue
    const target = operations[operation]
    if (target !== undefined) facts[operation] = { right: target.context }
  }
  // Ім'я функції переліку — справа T3; клієнту досить знати, що вона є.
  if (facts.markDeletion && operations.markDeletion?.targets !== undefined)
    facts.markDeletion.subordinates = true
  return facts
}

/** A catalog object of the shared catalog part. */
export const catalogEntrySchema = z.strictObject({
  id: z.guid(),
  name: z.string(),
  /** Заголовок об'єкта з метаданих, усі мови як є. */
  title: localizedStringSchema.optional(),
  kind: metadataKindSchema,
  /**
   * The system role of the object. The interface finds an object by it, and
   * the facts of the role come from the kind registry: identity is never the
   * object name.
   */
  role: catalogRoleNameSchema.optional(),
  kindLabel: z.string(),
  table: qualifiedNameSchema,
  key: z.string(),
  keyName: z.string(),
  versionColumn: z.string(),
  versionName: z.string(),
  scopeKindId: z.string().optional(),
  /**
   * The logical name of the scope kind, present with `scopeKindId`. Only the
   * key an application names the kind by; identity stays `scopeKindId`.
   */
  scopeKindName: z.string().optional(),
  scopeColumn: z.string().optional(),
  /**
   * The membership catalog of a scope root with a creator: `creatorMember`
   * maps through it (`docs/architecture/client-write.md`, intro). Equals `operations.create.root.membership`.
   */
  creatorMembership: z.guid().optional(),
  /**
   * The object is a scope kind root created by its own create core
   * (`docs/architecture/rights-administration.md` «Id кореня й
   * `creatorMember`»): its `create` takes no client id — T3 generates it.
   * Equals the presence of `operations.create.root`; a root the platform
   * provisions (Users) has none.
   */
  rootCreate: z.literal(true).optional(),
  /**
   * The facts of the standard commands the object executes. Derived from
   * `operations` (`operationFactsOf`); absent when the object has none.
   * The runtime catalog schema refuses facts that differ from it.
   */
  operationFacts: catalogOperationFactsSchema.optional(),
  /**
   * The kernel contract hash (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»): SHA-256 of the canonical form
   * of the entry's operations.
   */
  kernelHash: kernelHashSchema,
  /**
   * Whether the object takes a change signal (`docs/architecture/realtime.md`
   * «Сигнальний об'єкт»): a single `uuid` key and no read boundary but the
   * tenant one.
   */
  signal: z.boolean(),
  /**
   * Роль, якій відкрито всі рядки на читання (`access.publicRead`, те саме
   * джерело, що й факти сигналу): `anon` — гостю й користувачу,
   * `authenticated` — лише користувачу (`docs/architecture/client-data.md` «Втрата доступу», `readAllowed`).
   */
  publicRead: z.enum(["anon", "authenticated"]).optional(),
  /**
   * Сховище файлів довідника (`Catalog.storage`): клієнт і маршрут бачать
   * межу розміру й дозволені типи без звернення до метаданих.
   */
  storage: storageSchema.optional(),
  /**
   * Контракт прав об'єкта: є, коли читання під RLS судять рядки прав, тож
   * знімок прав описує його читання (`docs/architecture/client-data.md` «Кеш прав клієнта»).
   */
  rights: catalogRightsSchema.optional(),
  /**
   * The attribute that represents the object in a `Ref` text (its logical
   * name): the main attribute of the kind registry (catalog:
   * `mainPresentation`; document: `number`); absent when the object has none
   * (reports spec §5.5).
   */
  presentation: z.strictObject({ attribute: z.string() }).optional(),
  /**
   * What a person searches the object by: names of header attributes a read
   * accepts in a condition, and the mode. A text field takes the operator of the
   * mode, a number only `eq`. Absent — the object has no search.
   */
  search: z
    .strictObject({
      fields: z.array(z.string()).min(1),
      mode: z.enum(SEARCH_MODES),
    })
    .optional(),
  /**
   * Ефективний режим збереження картки (`effectiveSaveMode`, спека П2 §5):
   * значення є в кожного об'єкта, тож хост не тримає типового — другого
   * місця правила.
   */
  saveMode: saveModeSchema,
  /**
   * The object declares the `filling` event. `whenChanged` — the attributes
   * whose change asks for filling, `section` for one of a tabular section;
   * absent — filling is asked only for a new object.
   */
  filling: z
    .strictObject({
      whenChanged: z
        .array(
          z.strictObject({
            section: z.string().optional(),
            attribute: z.string(),
          })
        )
        .min(1)
        .optional(),
    })
    .optional(),
  /**
   * The ids of the objects a new row of which may be created from a row of this
   * one (`basedOn` of those objects), in the order of the catalog. Only in the
   * client catalog: the server judges by `basedOn` of the target.
   */
  basisOf: z.array(z.guid()).min(1).optional(),
  attributes: z.array(catalogEntryAttributeSchema),
  tabularSections: z.array(catalogEntrySectionSchema),
})

/**
 * A runtime catalog object: the shared part plus what only T3 needs —
 * constraints, command functions and membership facts.
 */
export const runtimeObjectSchema = catalogEntrySchema
  .omit({ basisOf: true })
  .extend({
    /**
     * The ids of the objects a new row may be created from, in the order of the
     * file: a `fill` with any other `source` is refused. Absent — none.
     */
    basedOn: z.array(z.guid()).min(1).optional(),
    /**
     * The object has a module file (`<Name>.module.ts`): a host that is given
     * no module for it does not start.
     */
    hasModule: z.literal(true).optional(),
    /**
     * Роль умовного `publicRead`: відкрито лише рядки з `published = true`
     * (Р-D1-12). Поле поруч із `publicRead`, а не замість: клієнт, що читає
     * `publicRead`, не бачить умовного об'єкта відкритим. Лише в рантаймі:
     * схема клієнтського каталогу його відхиляє.
     */
    publicReadPublished: z.enum(["anon", "authenticated"]).optional(),
    /**
     * Лише на довіднику членства: колонка користувача, яку разом із ключем і
     * скоупом примушує платформа (`creatorMember`,
     * `docs/architecture/rights-administration.md` «Id кореня й
     * `creatorMember`»).
     */
    membership: z.strictObject({ userColumn: z.string() }).optional(),
    /**
     * Реквізит-номер об'єкта з нумерацією. Лише рантайм-частина (T3 перевіряє
     * префікс за його типом і довжиною): виводить компілятор з реєстру видів і
     * ефективного нумератора, а клієнтського каталогу поля не має.
     */
    numbering: z.strictObject({ attribute: z.string() }).optional(),
    /**
     * The attribute that carries the body of a personal document: the server
     * judges it by the body schemas on every write. Only in the runtime
     * catalog; the compiler derives it from the body format fact of the role.
     */
    documentBody: z.strictObject({ attribute: z.string() }).optional(),
    description: localizedStringSchema.optional(),
    attributes: z.array(runtimeAttributeSchema),
    tabularSections: z.array(runtimeSectionSchema),
    operations: runtimeOperationsSchema.optional(),
    /**
     * The function that judges the right before any application code
     * (`<t>_admit(p_action, p_id, p_scope)`). Outside `operations`: it is no
     * command, and `kernelHash` of the operations must not move with it. Absent —
     * T3 refuses a call that needs it.
     */
    admit: qualifiedNameSchema.optional(),
    /**
     * The function that locks an existing row and judges the version, the right
     * and the fields before any application code (`<t>_lock(p_action, p_id,
     * p_expected_version, p_expected_values, p_keys)`). Outside `operations`, as
     * `admit`: one function serves every operation `lockActions` names, and its
     * rights context is the context of that operation. Present exactly when the
     * object has an operation of `LOCKED_OPERATIONS`.
     */
    lock: qualifiedNameSchema.optional(),
    /**
     * The operations `lock` accepts as `p_action`, in the order of
     * `LOCK_ACTIONS`. Outside `operations`, as `lock`: a new branch of the lock
     * changes no command, yet a host that asks for it needs a database that has
     * it, so both catalogs must carry equal lists. Present exactly with `lock`.
     */
    lockActions: z.array(z.enum(LOCK_ACTIONS)).optional(),
    constraints: z.array(runtimeConstraintSchema),
  })
  .superRefine((object, ctx) => {
    if (
      object.numbering !== undefined &&
      !object.attributes.some((a) => a.name === object.numbering?.attribute)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["numbering", "attribute"],
        message: "numbering.attribute is not an attribute of the object",
      })
    }
    // Атрибут, якого немає в записі, означав би тіло без суду на записі.
    if (
      object.documentBody !== undefined &&
      !object.attributes.some((a) => a.name === object.documentBody?.attribute)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["documentBody", "attribute"],
        message: "documentBody.attribute is not an attribute of the object",
      })
    }
    // Спільна частина несе довідник членства без `operations` (клієнтський
    // каталог), тож обидва факти мусять збігатися, інакше клієнт мапив би
    // `creatorMember` не тим довідником, що його перевіряє ядро.
    if (
      (object.rootCreate === true) !==
      (object.operations?.create?.root !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["rootCreate"],
        message: "rootCreate differs from operations.create.root",
      })
    }
    // Без функції T3 виконав би код застосунку до замка, а зайва без операцій
    // означала б каталог від іншої збірки компілятора.
    const { operations } = object
    const locked = LOCKED_OPERATIONS.some((o) => operations?.[o] !== undefined)
    if (locked !== (object.lock !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["lock"],
        message: locked
          ? "catalog.lock-missing: the object has an operation that changes an existing row, but no lock function. Every object with update, markDeletion, publish or unpublish carries lock. Rebuild both catalogs with `simetra compile --out <dir>`."
          : "catalog.lock-unused: the object has a lock function, but no operation that changes an existing row. lock comes only with update, markDeletion, publish or unpublish. Rebuild both catalogs with `simetra compile --out <dir>`.",
      })
    }
    if ((object.lock === undefined) !== (object.lockActions === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["lockActions"],
        message:
          object.lockActions === undefined
            ? "catalog.lock-actions-missing: the object has a lock function, but no lockActions. lockActions names the operations lock accepts and comes exactly with lock. Rebuild both catalogs with `simetra compile --out <dir>`."
            : "catalog.lock-actions-unused: the object has lockActions, but no lock function. lockActions names the operations lock accepts and comes exactly with lock. Rebuild both catalogs with `simetra compile --out <dir>`.",
      })
    }
    // Клієнт судить про команди за фактами, а ядро — за `operations`.
    if (
      !sameValue(object.operationFacts, operationFactsOf(object.operations))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["operationFacts"],
        message:
          "operationFacts differs from operations: derive it with operationFactsOf",
      })
    }
    if (
      object.creatorMembership !== object.operations?.create?.root?.membership
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["creatorMembership"],
        message:
          "creatorMembership differs from operations.create.root.membership",
      })
    }
  })

/**
 * Rights facts that come from adopted tables (реалтайм «Сигнали прав»): the
 * platform puts no trigger on an adopted table, so these facts send no rights
 * signal and refresh on the interval. `membershipKinds` — scope kinds with an
 * adopted membership source; `assignments` — an adopted assignment source of
 * any level. The coarse client rights evaluator does not read this marker yet
 * and answers `true`/`false` for what depends on them (#589).
 */
export const catalogAdoptedFactsSchema = z.strictObject({
  membershipKinds: z.array(z.guid()),
  assignments: z.literal(true).optional(),
})

/**
 * Рівень ролі в каталозі: `global`, `everyUser`, вид скоупу чи контейнер
 * (спека «Споживач поза монорепо» §5.4); вид і контейнер — за id.
 */
export const catalogRoleLevelSchema = z.union([
  z.literal("global"),
  z.literal("everyUser"),
  z.strictObject({ scopeKind: z.string() }),
  z.strictObject({ container: z.string() }),
])

/** Роль у спільній частині каталогу: клієнт показує `title` чи `name`. */
export const catalogRoleSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  title: localizedStringSchema.optional(),
  level: catalogRoleLevelSchema,
  order: z.number().int().nonnegative().optional(),
  assignable: z.boolean(),
  fullAccess: z.boolean(),
})

/** Набір прав у спільній частині каталогу. */
export const catalogRightsSetSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  title: localizedStringSchema.optional(),
})

/**
 * The runtime catalog: a projection of the compiled model
 * (`docs/architecture/metadata-pipeline.md` «Каталог рантайму»).
 */
export const runtimeCatalogSchema = z
  .strictObject({
    format: z.literal(1),
    /** Версія платформи, що зібрала каталог: суддя сумісності бачить нею оновлення. */
    platformVersion: z.string(),
    snapshotHash: z.string(),
    /** Мова сортування проєкту: нею створено базу й порівнює рядки клієнт. */
    sortLanguage: z.string(),
    /** IANA-пояс проєкту: у ньому клієнт вводить і показує момент. */
    timezone: z.string(),
    /** Проєкт має функції прав: клієнт шле `rights` і підписується на сигнали. */
    rightsSnapshot: z.literal(true).optional(),
    /** Проєкт дозволяє самореєстрацію: host відмовляє старту `open` без нього. */
    selfSignUp: z.literal(true).optional(),
    /** Є вид скоупу із запрошеннями: T3 дозволяє `acceptInvitation` і `workspaces`. */
    invitations: z.literal(true).optional(),
    /**
     * Проєкт має види скоупу (Р-F4-4): вхід агентів вимагає закріплення. Джерело —
     * види скоупу проєкту тією самою умовою, що й читач закріплення, а не
     * об'єкти каталогу: вид без скоупленого об'єкта теж вимагає закріплення.
     */
    scopeKinds: z.boolean(),
    adoptedFacts: catalogAdoptedFactsSchema.optional(),
    /** Немає в проєкті без ролей; порядок — за `order`, далі за `name`. */
    roles: z.array(catalogRoleSchema).optional(),
    rightsSets: z.array(catalogRightsSetSchema).optional(),
    /**
     * Таблиці із запобіжником агента й об'єкт кожної
     * (`docs/architecture/server-command.md` «Помилки»): лише назва у відмові
     * `handler-reads-adopted`. Жодне рішення за переліком не йде: відмовляє
     * тригер, і без переліку відмова та сама. Немає запобіжників — немає поля.
     */
    agentGuards: z
      .array(
        z.strictObject({
          table: qualifiedNameSchema,
          object: metadataRefSchema,
        })
      )
      .optional(),
    /** Серверний розділ: регістри для читання залишку. */
    registers: z.array(runtimeRegisterSchema).optional(),
    /** Немає в проєкті без звітів. */
    reports: z.array(runtimeReportSchema).optional(),
    objects: z.array(runtimeObjectSchema),
  })
  .superRefine((catalog, ctx) => {
    registerIssues(catalog.registers ?? [], catalog.objects, ctx, ["registers"])
    reportIssues(
      catalog.reports ?? [],
      catalog.registers ?? [],
      catalog.objects,
      ctx
    )
    // Клієнт судить, чи пишуть у регістр, за `kernelHash`, а T3 — за
    // `operations`; ключ запису ядра — ключ, який клієнт читає.
    catalog.registers?.forEach((register, index) => {
      const at = (path: string, message: string) =>
        ctx.addIssue({
          code: "custom",
          path: ["registers", index, path],
          message,
        })
      const { operations } = register
      if ((register.kernelHash === undefined) !== (operations === undefined))
        at(
          "kernelHash",
          "kernelHash comes with operations.write and only with it"
        )
      if (operations !== undefined && register.constraints === undefined)
        at("constraints", "operations.write needs constraints")
      if (
        operations !== undefined &&
        !sameValue(operations.write.key, register.records?.key)
      )
        at("operations", "operations.write.key differs from records.key")
    })
    // Довідник членства кореня — об'єкт цього каталогу з фактами членства:
    // інакше T3 не мав би, за чим перевірити `creatorMember`.
    catalog.objects.forEach((object, index) => {
      // Посилання документа на регістр — лише на запис розділу `registers`.
      object.operations?.post?.registers.forEach((r, i) => {
        if (catalog.registers?.some((x) => x.id === r.register) !== true) {
          ctx.addIssue({
            code: "custom",
            path: ["objects", index, "operations", "post", "registers", i],
            message: "register is not an entry of the registers section",
          })
        }
      })
      // Видача — лише на довіднику членства й лише з прапорцем каталогу: без
      // нього T3 не дозволяв би прийняття, а видані секрети лишалися б
      // нічийними.
      if (
        object.operations?.issueInvitation !== undefined &&
        (object.membership === undefined || catalog.invitations !== true)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["objects", index, "operations", "issueInvitation"],
          message:
            "issueInvitation needs a membership catalog and the invitations flag",
        })
      }
      // Провізія — на довіднику членства чи на «Користувачах». Каталог не
      // позначає «Користувачів», тож T0 відсікає лише скоупований об'єкт без
      // членства; решту факту дає компілятор.
      if (
        object.operations?.provisionPrincipal !== undefined &&
        object.membership === undefined &&
        object.scopeColumn !== undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["objects", index, "operations", "provisionPrincipal"],
          message:
            "provisionPrincipal needs a membership catalog or the Users catalog",
        })
      }
      // Ключі — лише на «Користувачах». Каталог їх не позначає, тож T0
      // відсікає скоупований об'єкт і довідник членства (на ньому провізія
      // є, а ключів немає); решту факту дає компілятор.
      const issue = object.operations?.issuePrincipalKey !== undefined
      const revoke = object.operations?.revokePrincipalKey !== undefined
      if (
        (issue || revoke) &&
        (object.membership !== undefined || object.scopeColumn !== undefined)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["objects", index, "operations"],
          message: "principal key operations need the Users catalog",
        })
      }
      if (issue !== revoke) {
        ctx.addIssue({
          code: "custom",
          path: ["objects", index, "operations"],
          message: "issuePrincipalKey and revokePrincipalKey come together",
        })
      }
      const membership = object.operations?.create?.root?.membership
      if (membership === undefined) return
      const target = catalog.objects.find((o) => o.id === membership)
      if (
        target?.membership === undefined ||
        target.scopeColumn === undefined
      ) {
        ctx.addIssue({
          code: "custom",
          path: [
            "objects",
            index,
            "operations",
            "create",
            "root",
            "membership",
          ],
          message: "membership is not a membership catalog of this catalog",
        })
      }
    })
  })

/** A base cast type; `castTypeSchema` also accepts its array form. */
export type BaseCastType = (typeof CAST_TYPES)[number]
export type QualifiedName = z.infer<typeof qualifiedNameSchema>
export type CatalogEntryAttribute = z.infer<typeof catalogEntryAttributeSchema>
export type CatalogEntrySection = z.infer<typeof catalogEntrySectionSchema>
export type CatalogEntry = z.infer<typeof catalogEntrySchema>
export type CatalogEntryRegister = z.infer<typeof catalogEntryRegisterSchema>
export type RuntimeAttribute = z.infer<typeof runtimeAttributeSchema>
export type RuntimeConstraint = z.infer<typeof runtimeConstraintSchema>
export type RuntimeSection = z.infer<typeof runtimeSectionSchema>
export type RuntimeOperationTarget = z.infer<
  typeof runtimeOperationTargetSchema
>
export type RuntimeOperations = z.infer<typeof runtimeOperationsSchema>
export type CatalogOperationFacts = z.infer<typeof catalogOperationFactsSchema>
export type RuntimeRegister = z.infer<typeof runtimeRegisterSchema>
export type RuntimeRegisterOperations = z.infer<
  typeof runtimeRegisterOperationsSchema
>
export type RuntimeRootCreate = z.infer<typeof runtimeRootCreateSchema>
export type RuntimeObject = z.infer<typeof runtimeObjectSchema>
export type CatalogRole = z.infer<typeof catalogRoleSchema>
export type CatalogRightsSet = z.infer<typeof catalogRightsSetSchema>
export type RuntimeCatalog = z.infer<typeof runtimeCatalogSchema>
export type CatalogRightsCarrier = z.infer<typeof catalogRightsCarrierSchema>
export type CatalogRightsSubject = z.infer<typeof catalogRightsSubjectSchema>
export type CatalogRightsExtent = z.infer<typeof catalogRightsExtentSchema>
export type CatalogRights = z.infer<typeof catalogRightsSchema>
export type CatalogAdoptedFacts = z.infer<typeof catalogAdoptedFactsSchema>
