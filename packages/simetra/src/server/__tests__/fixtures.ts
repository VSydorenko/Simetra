import { createHash } from "node:crypto"
import {
  LOCK_ACTIONS,
  BATCH_MAX,
  TABULAR_LINES_MAX,
  operationFactsOf,
  runtimeCatalogSchema,
  runtimeObjectSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeOperations,
  type StandardAction,
} from "simetra/model"
import { kernelHashOf } from "simetra/compiler"

/**
 * Стабільний UUID об'єкта за іменем: суддя сумісності каталогу
 * (`docs/architecture/server-command.md` «Старт рантайму») зіставляє об'єкти за
 * `id`, тож об'єкти одного каталогу фікстури мусять мати різні id, як у
 * каталозі компілятора.
 */
const idOfName = (name: string): string => {
  const hex = createHash("sha256").update(name).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Значення всіх логічних типів: у довідниках фікстури A2 немає `Json`,
 * `Bytes`, `Numeric`, дат і перерахувань, тож об'єкт каталогу будується тут
 * (він — вхід T3, а не метадані). Форма звіряється схемою T0.
 */
const attr = (
  name: string,
  type: RuntimeAttribute["type"],
  extra: Partial<RuntimeAttribute> = {}
): RuntimeAttribute => ({
  name,
  column: `${name}_col`,
  pgType: "text",
  castType: "text",
  type,
  required: false,
  insert: true,
  update: true,
  ...extra,
})

export const ID = "11111111-1111-4111-8111-111111111111"
export const OTHER = "22222222-2222-4222-8222-222222222222"
const STATUS = attr("status", "Ref", {
  enumValues: [
    { name: "Open", label: "open" },
    { name: "Closed", label: "closed" },
  ],
})
export const SUBJECT = attr("subject", "Ref", {
  pgType: "uuid",
  castType: "uuid",
  pair: {
    typeColumn: "subject_type",
    targets: [
      { object: { kind: "Catalog", name: "Project" }, label: "project" },
      { object: { kind: "Catalog", name: "Region" }, label: "region" },
    ],
  },
})

// Хеш і факти виводяться з тих самих `operations`, що несе запис: зміна однієї без
// іншої не розводить їх мовчки.
const sampleOperations: RuntimeObject["operations"] = {}

export const sample: RuntimeObject = runtimeObjectSchema.parse({
  id: "00000000-0000-4000-8000-000000000001",
  name: "Sample",
  kind: "Catalog",
  kindLabel: "sample",
  table: { schema: "public", name: "sample" },
  key: "id",
  keyName: "ref",
  versionColumn: "version",
  versionName: "version",
  kernelHash: kernelHashOf(sampleOperations),
  signal: true,
  saveMode: "autosave",
  attributes: [
    attr("code", "String", { maxLength: 3 }),
    attr("note", "Text"),
    attr("owner", "UUID"),
    attr("count", "Integer"),
    attr("small", "SmallInt"),
    attr("big", "BigInt", { pgType: "bigint" }),
    attr("amount", "Numeric", {
      pgType: "numeric(30,10)",
      precision: 30,
      scale: 10,
    }),
    attr("flag", "Boolean"),
    attr("day", "Date"),
    attr("at", "DateTime"),
    attr("blob", "Bytes"),
    attr("payload", "Json"),
    attr("tags", "Integer", { array: true }),
    attr("bigs", "BigInt", { array: true, pgType: "bigint[]" }),
    STATUS,
    attr("statuses", "Ref", { array: true, enumValues: STATUS.enumValues }),
    SUBJECT,
    attr("link", "Ref"),
    attr("frozen", "String", { insert: true, update: false }),
    attr("computed", "Integer", { insert: false, update: false }),
    attr("copy_id", "Raw", { insert: false, update: false }),
  ],
  tabularSections: [
    {
      id: "00000000-0000-4000-8000-000000000051",
      name: "lines",
      table: { schema: "public", name: "sample_lines" },
      key: "id",
      keyName: "ref",
      parent: "parent_id",
      parentName: "parent",
      lineNumber: "line_number",
      lineNumberName: "lineNumber",
      parentConstraint: "sample_lines_parent_id_fkey",
      attributes: [
        attr("qty", "Integer"),
        attr("firstOnly", "Text", { insert: true, update: false }),
        attr("extra", "Json"),
        attr("copy_id", "Raw", { insert: false, update: false }),
      ],
      constraints: [
        {
          name: "sample_lines_parent_id_fkey",
          kind: "foreignKey",
          columns: ["parent_id"],
          references: ["id"],
        },
      ],
    },
  ],
  operationFacts: operationFactsOf(sampleOperations),
  operations: sampleOperations,
  constraints: [],
})

export const attributeOf = (name: string): RuntimeAttribute =>
  sample.attributes.find((a) => a.name === name)!

const target = (table: string, fn: string, context: StandardAction) => ({
  function: { schema: "public", name: `${table}_${fn}` },
  context,
})

/** Ядро замка — рівно поряд з операцією, що змінює наявний рядок. */
export const lockOf = (
  table: string,
  operations: RuntimeOperations
): Pick<RuntimeObject, "lock" | "lockActions"> => {
  const lockActions = LOCK_ACTIONS.filter((o) => operations[o] !== undefined)
  return lockActions.some((o) => o !== "post")
    ? { lock: { schema: "public", name: `${table}_lock` }, lockActions }
    : { lock: undefined, lockActions: undefined }
}

/**
 * Об'єкт каталогу з командами: скоуплений довідник із ключем `ref` і
 * реквізитами `code`, `company` (колонка скоупу). Перевизначення — лише те,
 * про що кейс.
 */
export function commandObject(
  overrides: Omit<Partial<RuntimeObject>, "table"> & {
    name: string
    table: string
  }
): RuntimeObject {
  const { table, ...rest } = overrides
  const operations = rest.operations ?? {
    create: target(table, "save", "create"),
    update: target(table, "save", "update"),
    markDeletion: target(table, "mark_deletion", "markDeletion"),
    delete: target(table, "delete", "delete"),
  }
  return runtimeObjectSchema.parse({
    id: idOfName(overrides.name),
    kind: "Catalog",
    kindLabel: table,
    key: "id",
    keyName: "ref",
    versionColumn: "version",
    versionName: "version",
    signal: true,
    saveMode: "autosave",
    scopeKindId: "00000000-0000-4000-8000-0000000000aa",
    scopeColumn: "company_id",
    attributes: [
      attr("code", "String", { column: "code", maxLength: 10 }),
      attr("company", "Ref", {
        column: "company_id",
        pgType: "uuid",
        castType: "uuid",
        update: false,
      }),
      attr("extra", "Json", { column: "extra" }),
    ],
    tabularSections: [],
    operations,
    constraints: [],
    ...rest,
    table: { schema: "public", name: table },
    // Після `rest`: розгорнутий запис несе факти своїх старих операцій.
    ...lockOf(table, operations),
    admit: rest.admit ?? { schema: "public", name: `${table}_admit` },
    operationFacts: operationFactsOf(operations),
    kernelHash: kernelHashOf(operations),
  })
}

export const COMPANY = "33333333-3333-4333-8333-333333333333"
export const client = commandObject({ name: "Client", table: "client" })

/** Системний довідник прав: дія контексту — `administerRights` на кожній операції. */
export const rightsRole = commandObject({
  name: "RightsRole",
  table: "rights_role",
  scopeKindId: undefined,
  scopeColumn: undefined,
  attributes: [attr("code", "String", { column: "code" })],
  operations: {
    create: target("rights_role", "save", "administerRights"),
    update: target("rights_role", "save", "administerRights"),
    markDeletion: target("rights_role", "mark_deletion", "administerRights"),
  },
})

/** Об'єкт застосунку поряд із довідниками прав — вкладена фаза хуків. */
export const ticket = commandObject({ name: "Ticket", table: "ticket" })

/** Довідник призначень: `administerRights` на кожній операції, з `delete`. */
export const roleAssignment = commandObject({
  name: "RoleAssignment",
  table: "role_assignment",
  operations: {
    create: target("role_assignment", "save", "administerRights"),
    update: target("role_assignment", "save", "administerRights"),
    markDeletion: target(
      "role_assignment",
      "mark_deletion",
      "administerRights"
    ),
    delete: target("role_assignment", "delete", "administerRights"),
  },
})

export const catalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "hash-1",
  objects: [client, rightsRole, ticket, roleAssignment],
})

/** Об'єкт з умовним `publicRead`: операції публікації (Р-D1-11). */
export const PAGE = { kind: "Catalog" as const, name: "Page" }
export const page = commandObject({
  name: "Page",
  table: "page",
  operations: {
    create: target("page", "save", "create"),
    update: target("page", "save", "update"),
    markDeletion: target("page", "mark_deletion", "markDeletion"),
    publish: target("page", "publish", "publish"),
    unpublish: target("page", "unpublish", "unpublish"),
  },
})
export const pageCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, page],
})

/** Довідник із поліморфною парою `subject`: читання за парою в `where`. */
export const TASK = { kind: "Catalog" as const, name: "Task" }
export const task = commandObject({
  name: "Task",
  table: "task",
  scopeKindId: undefined,
  scopeColumn: undefined,
  attributes: [SUBJECT],
})
export const taskCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, task],
})

/**
 * Створення тенанта (`docs/architecture/rights-administration.md` «Творець
 * кореня»): корінь виду з творцем, його довідник членства й корінь виду без
 * творця (модель оператора). Корінь — сам собі скоуп, тож колонка скоупу —
 * ключ.
 */
export const orgMember = commandObject({
  id: "00000000-0000-4000-8000-000000000010",
  name: "OrgMember",
  table: "org_member",
  scopeColumn: "org_id",
  membership: { userColumn: "user_id" },
  attributes: [
    attr("org", "UUID", {
      column: "org_id",
      pgType: "uuid",
      castType: "uuid",
      update: false,
    }),
    attr("user", "Ref", {
      column: "user_id",
      pgType: "uuid",
      castType: "uuid",
    }),
    attr("title", "String", { column: "title", required: true }),
  ],
})
const rootObject = (name: string, table: string, membership?: string) =>
  commandObject({
    id: `00000000-0000-4000-8000-0000000000${name === "Branch" ? "12" : "11"}`,
    name,
    table,
    scopeColumn: "id",
    attributes: [attr("code", "String", { column: "code", maxLength: 10 })],
    tabularSections: sample.tabularSections,
    ...(membership === undefined ? {} : { creatorMembership: membership }),
    rootCreate: true,
    operations: {
      create: {
        ...target(table, "create_root", "create"),
        root: membership === undefined ? {} : { membership },
      },
      update: target(table, "save", "update"),
    },
  })
export const organization = rootObject(
  "Organization",
  "organization",
  orgMember.id
)
export const branch = rootObject("Branch", "branch")
export const rootCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, organization, orgMember, branch],
})

/**
 * Запрошення (спека запрошень §4, §8): довідник членства з ядром видачі під
 * контекстом `update` і прапорець каталогу.
 */
export const invitedMember = commandObject({
  ...orgMember,
  table: "org_member",
  operations: {
    ...orgMember.operations,
    issueInvitation: target("org_member", "invitation_issue", "update"),
  },
})
export const invitationCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...rootCatalog,
  invitations: true,
  objects: rootCatalog.objects.map((o) =>
    o.id === invitedMember.id ? invitedMember : o
  ),
})

/** Ціль посилань `link`: власний id, бо об'єкти `commandObject` ділять типовий. */
export const REGION = { kind: "Catalog" as const, name: "Region" }
export const region = commandObject({
  id: "00000000-0000-4000-8000-000000000031",
  name: "Region",
  table: "region",
  scopeKindId: undefined,
  scopeColumn: undefined,
  attributes: [attr("code", "String", { column: "code" })],
})
const refTo = (name: string, object: string) =>
  attr(name, "Ref", {
    column: `${name}_id`,
    pgType: "uuid",
    castType: "uuid",
    ref: { object, constraint: `link_${name}_id_fkey` },
  })

/**
 * Довідник з посиланнями для `include`: дві на ту саму ціль, лінива, ціль
 * поза каталогом і реквізит без `ref`.
 */
export const LINK = { kind: "Catalog" as const, name: "Link" }
export const link = commandObject({
  id: "00000000-0000-4000-8000-000000000032",
  name: "Link",
  table: "link",
  scopeKindId: undefined,
  scopeColumn: undefined,
  attributes: [
    attr("code", "String", { column: "code" }),
    refTo("region", region.id),
    refTo("backup", region.id),
    refTo("ghost", "00000000-0000-4000-8000-0000000000ff"),
    { ...refTo("archive", region.id), load: "lazy" },
  ],
})
export const linkCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [...catalog.objects, region, link],
})

/** Третій аргумент `prepareInput`: сталі межі. */
export const PREPARE = {
  maxBatch: BATCH_MAX,
  maxTabularLines: TABULAR_LINES_MAX,
}
