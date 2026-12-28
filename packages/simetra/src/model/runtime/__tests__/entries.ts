import { z } from "zod"
import { standardElementId } from "../../schemas"
import {
  LOCK_ACTIONS,
  catalogEntryAttributeSchema,
  operationFactsOf,
  type CatalogEntry,
  type CatalogEntryRegister,
  type CatalogRights,
  type CatalogEntryAttribute,
  type CatalogEntrySection,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeSection,
} from "../catalog"

/**
 * Будівник записів каталогу для тестів T0: T0 не імпортує компілятор, тож
 * записи збираються тут, а не інлайн-JSON у кожному файлі. Типові значення
 * стабільні — тест перевизначає лише те, про що він: довідник зі скоупом,
 * пара, перерахування, лінивий `Text`, ТЧ з двома реквізитами.
 */

export const OBJECT_ID = "00000000-0000-4000-8000-000000000101"
export const SECTION_ID = "00000000-0000-4000-8000-000000000102"
export const SCOPE_KIND_ID = "00000000-0000-4000-8000-000000000103"
export const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000104"
export const MEMBERSHIP_ID = "00000000-0000-4000-8000-000000000105"
/**
 * `kernelHash` за формою: T0 не імпортує `kernelHashOf` T1, а схема перевіряє
 * лише форму хешу, не його відповідність `operations`.
 */
export const KERNEL_HASH = "0".repeat(64)

const PARENT_KEY = "task_lines_org_id_parent_id_fkey"

// Реквізити рантайму — первинні: спільна частина виводиться з них без
// `pgType`/`castType`, тож два каталоги не розходяться в типових значеннях.
const runtimeAttributes = (): RuntimeAttribute[] => [
  {
    name: "org",
    column: "org_id",
    pgType: "uuid",
    castType: "uuid",
    type: "Ref",
    required: true,
    insert: true,
    update: false,
    // Колонка скоупу: компілятор позначає її службовою.
    service: true,
    ref: { object: ORGANIZATION_ID, constraint: "task_org_id_fkey" },
  },
  {
    id: "00000000-0000-4000-8000-000000000111",
    name: "title",
    column: "title",
    pgType: "character varying(100)",
    castType: "character varying",
    type: "String",
    required: true,
    maxLength: 100,
    insert: true,
    update: true,
  },
  {
    id: "00000000-0000-4000-8000-000000000112",
    name: "status",
    column: "status",
    pgType: "text",
    castType: "text",
    type: "Ref",
    required: false,
    insert: true,
    update: true,
    enumValues: [
      { name: "Open", label: "open" },
      { name: "Closed", label: "closed" },
    ],
  },
  {
    id: "00000000-0000-4000-8000-000000000113",
    name: "subject",
    column: "subject_id",
    pgType: "uuid",
    castType: "uuid",
    type: "Ref",
    required: false,
    insert: true,
    update: true,
    pair: {
      typeColumn: "subject_type",
      targets: [
        { object: { kind: "Catalog", name: "Project" }, label: "project" },
        { object: { kind: "Catalog", name: "Region" }, label: "region" },
      ],
    },
  },
  {
    id: "00000000-0000-4000-8000-000000000114",
    name: "notes",
    column: "notes",
    pgType: "text",
    castType: "text",
    type: "Text",
    required: false,
    insert: true,
    update: true,
    load: "lazy",
  },
]

const runtimeSectionAttributes = (): RuntimeAttribute[] => [
  {
    id: "00000000-0000-4000-8000-000000000115",
    name: "qty",
    column: "qty",
    pgType: "integer",
    castType: "integer",
    type: "Integer",
    required: true,
    insert: true,
    update: true,
  },
  {
    id: "00000000-0000-4000-8000-000000000116",
    name: "comment",
    column: "comment",
    pgType: "text",
    castType: "text",
    type: "String",
    required: false,
    insert: true,
    update: true,
  },
]

// Не строга копія схеми спільної частини: розбір відкидає `pgType` і
// `castType`, а не відмовляє на них.
const sharedAttribute = z.object(catalogEntryAttributeSchema.shape)
const shared = (attribute: RuntimeAttribute): CatalogEntryAttribute =>
  sharedAttribute.parse(attribute)

const sectionBase = () => ({
  id: SECTION_ID,
  name: "lines",
  table: { schema: "public", name: "task_lines" },
  key: "id",
  keyName: "ref",
  parent: "parent_id",
  parentName: "parent",
  lineNumber: "line_number",
  lineNumberName: "lineNumber",
  parentConstraint: PARENT_KEY,
})

const objectBase = () => ({
  id: OBJECT_ID,
  name: "Task",
  kind: "Catalog" as const,
  kindLabel: "task",
  table: { schema: "public", name: "task" },
  key: "id",
  keyName: "ref",
  versionColumn: "version",
  versionName: "version",
  scopeKindId: SCOPE_KIND_ID,
  scopeKindName: "org",
  scopeColumn: "org_id",
  kernelHash: KERNEL_HASH,
  signal: true,
  saveMode: "autosave" as const,
})

/** An attribute of the shared catalog part; the default is a `String`. */
export const catalogEntryAttribute = (
  overrides: Partial<CatalogEntryAttribute> = {}
): CatalogEntryAttribute => {
  const attribute = shared(runtimeAttributes()[1]!)
  // Інший реквізит — не той самий елемент: id дає лише тест, якому він треба.
  delete attribute.id
  return { ...attribute, ...overrides }
}

/** A tabular section of the shared catalog part. */
export const catalogEntrySection = (
  overrides: Partial<CatalogEntrySection> = {}
): CatalogEntrySection => ({
  ...sectionBase(),
  attributes: runtimeSectionAttributes().map(shared),
  ...overrides,
})

/** A catalog object of the shared catalog part. */
export const catalogEntry = (
  overrides: Partial<CatalogEntry> = {}
): CatalogEntry => ({
  ...objectBase(),
  attributes: runtimeAttributes().map(shared),
  tabularSections: [catalogEntrySection()],
  ...overrides,
})

/**
 * Контракт прав запису: скоуплений об'єкт з `read@any`, межею тенанта й
 * множиною з членства.
 */
export const catalogRights = (
  overrides: Partial<CatalogRights> = {}
): CatalogRights => ({
  actions: [{ action: "read", extents: [{ form: "any" }] }],
  ownership: [],
  access: [],
  readBoundary: ["tenant"],
  scopeSet: "membership",
  ...overrides,
})

const runtimeSection = (): RuntimeSection => ({
  ...sectionBase(),
  attributes: runtimeSectionAttributes(),
  constraints: [
    {
      name: PARENT_KEY,
      kind: "foreignKey",
      columns: ["org_id", "parent_id"],
      references: ["org_id", "id"],
    },
  ],
})

/**
 * Ядро замка є рівно поряд з операцією, що змінює наявний рядок: схема
 * відхиляє обидві розбіжності.
 */
export const lockEntry = (
  operations: RuntimeObject["operations"] = {}
): Pick<RuntimeObject, "lock" | "lockActions"> => {
  const lockActions = LOCK_ACTIONS.filter((o) => operations[o] !== undefined)
  return lockActions.some((o) => o !== "post")
    ? { lock: { schema: "public", name: "task_lock" }, lockActions }
    : {}
}

/** A runtime catalog object: the shared part plus its runtime extensions. */
export const runtimeObject = (
  overrides: Partial<RuntimeObject> = {}
): RuntimeObject => {
  const object: RuntimeObject = {
    ...objectBase(),
    attributes: runtimeAttributes(),
    tabularSections: [runtimeSection()],
    operations: {
      create: {
        function: { schema: "public", name: "task_save" },
        context: "write",
      },
      update: {
        function: { schema: "public", name: "task_save" },
        context: "write",
      },
    },
    constraints: [{ name: "task_pkey", kind: "primaryKey", columns: ["id"] }],
    ...overrides,
  }
  // Факти — з підсумкових `operations`, а не типових: схема звіряє їх.
  return {
    operationFacts: operationFactsOf(object.operations),
    ...lockEntry(object.operations),
    ...object,
  }
}

export const REGISTER_ID = "00000000-0000-4000-8000-000000000108"
export const RECORDS_ID = "00000000-0000-4000-8000-000000000109"
export const RECORDER_ID = "00000000-0000-4000-8000-000000000202"

export const registerColumn = (
  name: string,
  column: string,
  overrides: Partial<CatalogEntryAttribute> = {}
): CatalogEntryAttribute =>
  catalogEntryAttribute({ name, column, type: "UUID", ...overrides })

/**
 * Записи регістра за прикладом `docs/architecture/registers.md` «Каталог
 * рантайму»: залишковий регістр з рухами, `balance` (з реєстратором) і
 * `turnovers`. Реєстратор — пара, ціль — документ `Doc`: його запис додає тест
 * у `objects` (`recorderDocument`).
 */
const registerParts = () => {
  const movements = [
    registerColumn("org", "org_id"),
    registerColumn("recorder", "recorder_id", {
      pair: {
        typeColumn: "recorder_type",
        targets: [{ object: { kind: "Document", name: "Doc" }, label: "doc" }],
      },
    }),
    registerColumn("lineNumber", "line_number", { type: "Integer" }),
    registerColumn("hours", "hours", { type: "Numeric" }),
  ]
  const result = [movements[0]!, movements[3]!]
  return { movements, result }
}

/** A register entry of the shared catalog part. */
export const catalogEntryRegister = (
  overrides: Partial<CatalogEntryRegister> = {}
): CatalogEntryRegister => ({ ...movementsEntry(), ...overrides })

/** The register with `turnoversByPeriod`, the table a report reads. */
export function withPeriods(
  register: CatalogEntryRegister
): CatalogEntryRegister {
  const standard = (logicalName: string) =>
    standardElementId(register.id, { logicalName })
  return {
    ...register,
    virtualTables: [
      ...register.virtualTables,
      {
        ...{ kind: "turnoversByPeriod", key: [] },
        parameters: ["from", "to", "periodicity"],
        columns: [
          ...register.movements!.columns.filter(
            ({ name }) => name !== "period" && name !== "recorder"
          ),
          catalogEntryAttribute({
            ...{ id: standard("period"), name: "period", type: "Date" },
            column: "period_start",
          }),
          catalogEntryAttribute({
            ...{ id: standard("recorder"), name: "recorder", type: "UUID" },
            column: "document_id",
            pair: {
              typeColumn: "document_type",
              targets: [
                { object: { kind: "Document", name: "Sale" }, label: "sale" },
              ],
            },
          }),
          catalogEntryAttribute({
            ...{ id: standard("recorderMoment"), name: "recorderMoment" },
            ...{ type: "DateTime", column: "document_moment" },
          }),
        ],
      },
    ],
  }
}

// Без `records` у типі: запис серверного каталогу нижче розширює лише рухи.
const movementsEntry = () => {
  const { movements, result } = registerParts()
  return {
    id: REGISTER_ID,
    kind: "AccumulationRegister",
    name: "Stock",
    kindLabel: "stock",
    registerType: "Balance",
    scopeKind: SCOPE_KIND_ID,
    fields: [{ ...movements[3]!, role: "resource" }],
    movements: {
      columns: movements,
      key: ["recorder_type", "recorder_id", "line_number"],
    },
    virtualTables: [
      {
        kind: "balance",
        parameters: ["at", "recorder", "inclusive"],
        columns: result,
        key: ["org_id"],
      },
      {
        kind: "turnovers",
        parameters: ["from", "to"],
        columns: result,
        key: ["org_id"],
      },
    ],
    readHash: KERNEL_HASH,
    signal: true,
  } satisfies CatalogEntryRegister
}

/**
 * The entry of an independent information register: `records` with the record
 * key, no movements and no virtual tables.
 */
export const catalogEntryRecords = (
  overrides: Partial<CatalogEntryRegister> = {}
): CatalogEntryRegister => {
  const columns = [
    registerColumn("org", "org_id"),
    registerColumn("region", "region_id"),
    registerColumn("rate", "rate_value", { type: "Numeric" }),
  ]
  return {
    id: RECORDS_ID,
    kind: "InformationRegister",
    name: "Rates",
    kindLabel: "rates",
    scopeKind: SCOPE_KIND_ID,
    fields: [
      { ...columns[1]!, role: "dimension" },
      { ...columns[2]!, role: "resource" },
    ],
    records: { columns, key: ["org_id", "region_id"] },
    virtualTables: [],
    readHash: KERNEL_HASH,
    signal: true,
    ...overrides,
  }
}

/** A register entry of the runtime catalog: the shared part plus functions and database types. */
export const runtimeRegister = (
  overrides: Partial<RuntimeRegister> = {}
): RuntimeRegister => {
  const runtimeColumn = (a: CatalogEntryAttribute): RuntimeAttribute => ({
    ...a,
    pgType: a.type === "Numeric" ? "numeric" : "uuid",
    castType: a.type === "Numeric" ? "numeric" : "uuid",
  })
  const shared = movementsEntry()
  return {
    ...shared,
    fields: shared.fields.map((f) => ({ ...runtimeColumn(f), role: f.role })),
    movements: {
      ...shared.movements,
      table: { schema: "public", name: "stock" },
      columns: shared.movements.columns.map(runtimeColumn),
    },
    virtualTables: shared.virtualTables.map((t) => ({
      ...t,
      function: { schema: "public", name: `stock_${t.kind}` },
      columns: t.columns.map(runtimeColumn),
    })),
    ...overrides,
  }
}
export const ROLE_ID = "00000000-0000-4000-8000-000000000106"
export const RIGHTS_SET_ID = "00000000-0000-4000-8000-000000000107"

/**
 * A runtime catalog around `runtimeObject()`: every optional top-level section
 * present, so a test can drop or change any of them.
 */
export const runtimeCatalog = (
  overrides: Partial<RuntimeCatalog> = {}
): RuntimeCatalog => ({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  snapshotHash: "hash-1",
  rightsSnapshot: true,
  scopeKinds: false,
  adoptedFacts: { membershipKinds: [] },
  roles: [
    {
      id: ROLE_ID,
      name: "Manager",
      level: "global",
      assignable: true,
      fullAccess: false,
    },
  ],
  rightsSets: [{ id: RIGHTS_SET_ID, name: "Sales" }],
  agentGuards: [
    {
      table: { schema: "public", name: "client" },
      object: { kind: "Catalog", name: "Client" },
    },
  ],
  // Документа-реєстратора каталог не має, а параметр `recorder` вимагає цілей
  // реєстратора серед об'єктів каталогу: `balance` — лише на момент.
  registers: [
    runtimeRegister({
      virtualTables: runtimeRegister().virtualTables.map((t) => ({
        ...t,
        parameters: t.parameters.filter(
          (p) => p !== "recorder" && p !== "inclusive"
        ),
      })),
    }),
  ],
  objects: [runtimeObject()],
  ...overrides,
})
