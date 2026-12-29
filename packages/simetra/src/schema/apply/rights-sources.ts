import {
  holderRows,
  qualified,
  roleTableJoin,
  rightsDomainRows,
  rightsLevelOf,
  sha256Hex,
  sourceConditions,
  standardColumn,
  type AssignmentSourceContract,
  type CompiledModel,
  type Contracts,
  type QualifiedName,
  type RightsLevelKey,
} from "simetra/compiler"
import {
  ATTRIBUTE_CASES,
  RIGHTS_COLUMNS,
  deletionMarkColumn,
  keyColumn,
  quoteIdent,
  tabularParentColumn,
  versionColumn,
  type AttributeCase,
  type MetadataRef,
  type PhysicalSnapshot,
  type StandardColumnDef,
} from "simetra/model"
import { z } from "zod"
import type { EngineDiagnostic } from "../engine"
import { applyDiagnostic } from "./diagnostic"
import type { ApplyTransaction } from "./port"
import { withLocalSettings } from "./settings"
import type { PermissionItem } from "./steps"

/**
 * Скільки таблиць називає відмова доступу, скільки невідомих ключів —
 * попередження джерела і скільки сиріт — попередження сиріт; решту дає
 * кількість. Те саме число, що відмова власників плану.
 */
export const RIGHTS_SOURCE_LIMIT = 20

/**
 * Сироти прав (`docs/architecture/rights-administration.md`
 * «Розгортання: перевірки плану») — повний перелік без ліміту: з нього клієнт
 * складає пакет очистки командами. `object` — довідник бажаної моделі;
 * `version` — очікувана версія операції (у дельти — версія її ролі); `scope` —
 * id скоупу рядка на рівні скоупу. Кожен перелік відсортовано за `id`.
 */
export interface RightsOrphans {
  /** Кастомні ролі, чий архетип зник чи змінив рівень. */
  roles: { object: MetadataRef; id: string; version: number; scope?: string }[]
  /**
   * Живі призначення ролі-сироти (`role` — її id) і прямі призначення
   * архетипу, що зник чи змінив рівень.
   */
  assignments: {
    object: MetadataRef
    id: string
    version: number
    scope?: string
    role?: string
  }[]
  /** Рядки дельти ролі поза `roles`, що вийшли з домену; `role` — id ролі. */
  deltas: {
    object: MetadataRef
    role: string
    id: string
    version: number
    scope?: string
  }[]
}

/**
 * Що план прочитав на цілі про прийняті джерела прав
 * (`docs/architecture/rights-administration.md`
 * «Розгортання: перевірки плану»).
 */
export interface RightsSourceFacts {
  /** Таблиці, які є на цілі; `owned` — роль застосування читає кожен рядок. */
  owners: { table: string; owned: boolean }[]
  /** Джерела призначень, чиї ключі прочитано: ключі поза `sourceKeys`. */
  unknownKeys: { source: string; keys: string[]; more: number }[]
  fullAccess: { scope: string; before: number; after: number }[]
  orphans: RightsOrphans
  /**
   * Id сиріт довідників, яких бажана модель не має: план знімає їхні таблиці
   * разом з рядками, тож очищати командами нічого — їх називає лише
   * попередження. `customRoles` — ролі й рядки дельти.
   */
  droppedOrphans: { customRoles: string[]; assignments: string[] }
}

/** Факти прав цілі без довідників прав: ні носіїв, ні сиріт. */
export function noRightsFacts(): Pick<
  RightsSourceFacts,
  "fullAccess" | "orphans" | "droppedOrphans"
> {
  return {
    fullAccess: [],
    orphans: { roles: [], assignments: [], deltas: [] },
    droppedOrphans: { customRoles: [], assignments: [] },
  }
}

/** Вхід читача: таблиці без повторів і джерела призначень з відомими ключами. */
export interface RightsSourceInput {
  tables: QualifiedName[]
  assignments: { source: AssignmentSourceContract; keys: string[] }[]
  catalogs: RightsCatalogInput[]
  desiredRoles: { id: string; storage: string; fullAccess: boolean }[]
  domain: {
    roleId: string
    object: string
    action: string
    extent: string
    dimensionId: string | null
  }[]
}

interface RightsCatalogInput {
  level: RightsLevelKey
  roles: QualifiedName
  delta: QualifiedName
  assignments: QualifiedName
  /**
   * Довідники ролей і призначень у бажаній моделі — за id об'єкта, а не за
   * іменем таблиці; немає — план знімає довідник разом з рядками.
   */
  objects: { roles?: MetadataRef; assignments?: MetadataRef }
  holdersSql: string
  holderTables: QualifiedName[]
  /**
   * Таблиця призначень і кожна з `holderTables` лишаються в бажаній моделі
   * тією самою таблицею (`docs/architecture/rights-administration.md`
   * «Розгортання: перевірки плану»): інакше носій, прочитаний з них, після
   * застосування зникне разом з таблицею.
   */
  holdersKept: boolean
  /** Корінь скоупу рівня зник з бажаної моделі — разом з усіма скоупами. */
  rootRemoved: boolean
  columns: {
    roles: Record<string, string>
    delta: Record<string, string>
    assignments: Record<string, string>
  }
}

const named = z.object({ schema: z.string(), name: z.string() })
const level = z.discriminatedUnion("level", [
  z.object({ level: z.literal("global") }),
  z.object({ level: z.literal("scope"), scopeKindId: z.string() }),
])
// Походження таблиці знімка: з об'єкта чи платформне без об'єкта (outbox
// сигналів) — застосований знімок несе обидві форми.
const origin = z.union([
  z.object({
    objectId: z.string(),
    tabularSectionId: z.string().optional(),
    part: z.string().optional(),
  }),
  z.object({ part: z.enum(["signalOutbox", "storage", "numbering"]) }),
])
const appliedRightsSchema = z.object({
  // Стиль застосованого знімка: його колонки несуть `origin.standard` у
  // стилі свого проєкту, а не бажаного. Немає — типовий camelCase.
  project: z
    .object({
      naming: z.object({ attributeCase: z.enum(ATTRIBUTE_CASES) }).optional(),
    })
    .optional(),
  scopeKinds: z.array(
    z.object({
      id: z.string(),
      root: z.union([
        z.object({ id: z.string() }),
        z.object({
          external: z.object({
            schema: z.string(),
            table: z.string(),
            column: z.string(),
          }),
        }),
      ]),
    })
  ),
  contracts: z.object({
    rightsCatalogs: z.array(
      z.object({
        level,
        roles: z.object({
          objectId: z.string(),
          table: named,
          delta: named,
        }),
        assignments: z.object({ objectId: z.string(), table: named }),
      })
    ),
    membership: z.array(
      z.object({
        scopeKindId: z.string(),
        table: named,
        keyColumn: z.string(),
        scopeColumn: z.string(),
        userColumn: z.string(),
      })
    ),
    membershipSources: z.array(
      z.object({
        scopeKindId: z.string(),
        table: named,
        member: z.string(),
        scope: z.string(),
        user: z.string(),
        active: z.string().optional(),
        where: z.array(
          z.union([
            z.object({ column: z.string(), isNull: z.boolean() }),
            z.object({
              column: z.string(),
              equals: z.union([z.string(), z.boolean(), z.number()]),
              type: z.enum(["text", "uuid", "boolean", "integer"]),
            }),
          ])
        ),
      })
    ),
    users: z
      .object({
        table: named,
        keyColumn: z.string(),
        invalidColumn: z.string(),
      })
      .optional(),
  }),
  physical: z.object({
    tables: z.array(
      z.object({
        schema: z.string(),
        name: z.string(),
        origin,
        columns: z.array(
          z.object({
            name: z.string(),
            origin: z.object({
              standard: z.string().optional(),
              scopeKindId: z.string().optional(),
            }),
          })
        ),
      })
    ),
  }),
})

const tableText = (t: QualifiedName) => `${t.schema}.${t.name}`

/** Посилання на об'єкт бажаної моделі за id: вхід `rightsSourceInput`. */
export function objectRefs(
  objects: readonly { id: string; kind: MetadataRef["kind"]; name: string }[]
): (objectId: string) => MetadataRef | undefined {
  const byId = new Map(
    objects.map((o) => [o.id, { kind: o.kind, name: o.name }] as const)
  )
  return (objectId) => byId.get(objectId)
}

/**
 * Вхід читача з контрактів: таблиці-джерела членства й призначень і таблиці
 * ролей (`docs/architecture/rights.md` «Джерела членства й призначень») — кожна
 * рівно раз; відомі ключі джерела — `sourceKeys` усіх ролей, що його називають.
 * `objectRef` — об'єкт бажаної моделі за id: ним сироти називають свій
 * довідник.
 */
export function rightsSourceInput(
  contracts: Pick<
    Contracts,
    | "membership"
    | "membershipSources"
    | "assignmentSources"
    | "roles"
    | "rightsCatalogs"
    | "rights"
    | "users"
  >,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase,
  objectRef: (objectId: string) => MetadataRef | undefined,
  applied?: unknown
): RightsSourceInput {
  const tables = new Map<string, QualifiedName>()
  const add = (t: QualifiedName) => {
    if (!tables.has(tableText(t))) tables.set(tableText(t), t)
  }
  for (const source of contracts.membershipSources) add(source.table)
  for (const source of contracts.assignmentSources) {
    add(source.table)
    if (source.roleTable !== undefined) add(source.roleTable.table)
  }
  const columns = (
    source: {
      tables: {
        schema: string
        name: string
        columns: {
          name: string
          origin: { standard?: string; scopeKindId?: string }
        }[]
      }[]
    },
    table: QualifiedName,
    defs: readonly StandardColumnDef[],
    style: AttributeCase
  ) => {
    const found = source.tables.find(
      (candidate) =>
        candidate.schema === table.schema && candidate.name === table.name
    )
    if (found === undefined)
      throw new Error(`missing physical table ${tableText(table)}`)
    return Object.fromEntries(
      defs
        .map((def) => [
          def.logicalName,
          // Ім'я в стилі знімка, з якого колонку читають.
          standardColumn(
            { name: tableText(table), columns: found.columns },
            def,
            style
          ).name,
        ])
        .concat(
          found.columns
            .filter((column) => column.origin.scopeKindId !== undefined)
            .slice(0, 1)
            .map((column) => ["scope", column.name])
        )
    )
  }
  const old =
    applied === undefined ? undefined : appliedRightsSchema.parse(applied)
  const catalogInput = (
    catalog: {
      level: RightsLevelKey
      roles: { objectId: string; table: QualifiedName; delta: QualifiedName }
      assignments: { objectId: string; table: QualifiedName }
    },
    source: {
      tables: {
        schema: string
        name: string
        origin: { part?: string }
        columns: {
          name: string
          origin: { standard?: string; scopeKindId?: string }
        }[]
      }[]
    },
    holders: Pick<Contracts, "membership" | "membershipSources" | "users">,
    style: AttributeCase
  ): Omit<RightsCatalogInput, "holdersKept" | "rootRemoved"> => {
    const scopeKindId =
      catalog.level.level === "scope" ? catalog.level.scopeKindId : undefined
    return {
      level: catalog.level,
      roles: catalog.roles.table,
      delta: catalog.roles.delta,
      assignments: catalog.assignments.table,
      objects: {
        roles: objectRef(catalog.roles.objectId),
        assignments: objectRef(catalog.assignments.objectId),
      },
      // Ті самі не службові носії, що `last-full-access` і `holder-exists`
      // (Р-ПМ1-3): службовий носій рівня не рятує ні на COMMIT, ні в плані
      holdersSql: holderRows(
        "nonService",
        {},
        catalog,
        holders,
        source as Pick<PhysicalSnapshot, "tables">,
        style
      ),
      holderTables: [
        ...(scopeKindId !== undefined
          ? [
              holders.membership.find(
                (entry) => entry.scopeKindId === scopeKindId
              )?.table,
              holders.membershipSources.find(
                (entry) => entry.scopeKindId === scopeKindId
              )?.table,
            ]
              .filter((table): table is QualifiedName => table !== undefined)
              .slice(0, 1)
          : []),
        ...(holders.users === undefined ? [] : [holders.users.table]),
        // Носії прийнятого джерела членства читають і факт рівня службових
        // користувачів (`holderRows`): ціль без нього (перше застосування)
        // носіїв не читає, як і без решти таблиць.
        ...(holders.users !== undefined &&
        scopeKindId !== undefined &&
        !holders.membership.some(
          (entry) => entry.scopeKindId === scopeKindId
        ) &&
        holders.membershipSources.some(
          (entry) => entry.scopeKindId === scopeKindId
        )
          ? source.tables
              .filter((table) => table.origin.part === "serviceUsers")
              .map(({ schema, name }) => ({ schema, name }))
          : []),
      ],
      columns: {
        roles: columns(
          source,
          catalog.roles.table,
          [KEY, R.archetype, DELETION, VERSION],
          style
        ),
        delta: columns(
          source,
          catalog.roles.delta,
          [KEY, PARENT, R.object, R.action, R.extent, R.dimension],
          style
        ),
        assignments: columns(
          source,
          catalog.assignments.table,
          [KEY, R.archetype, R.customRole, DELETION, VERSION],
          style
        ),
      },
    }
  }
  // Ідентичність таблиці — її походження в метаданих, як у звірці промоції
  // (`transition.ts`): фізичне ім'я промоція перепризначає, а таблиця нового
  // об'єкта з тим самим ім'ям — інша таблиця, і її рядки інші
  const identity = (o: z.infer<typeof origin>) =>
    JSON.stringify(
      "objectId" in o
        ? [o.objectId, o.tabularSectionId ?? null, o.part ?? null]
        : [null, null, o.part]
    )
  const desiredTables = new Set(physical.tables.map((t) => identity(t.origin)))
  const kept = (table: QualifiedName) => {
    const was = old!.physical.tables.find(
      (t) => t.schema === table.schema && t.name === table.name
    )
    return was !== undefined && desiredTables.has(identity(was.origin))
  }
  const oldCatalogs = (old?.contracts.rightsCatalogs ?? []).map(
    (catalog): RightsCatalogInput => {
      const input = catalogInput(
        catalog,
        old!.physical,
        old!.contracts as unknown as Pick<
          Contracts,
          "membership" | "membershipSources" | "users"
        >,
        old!.project?.naming?.attributeCase ?? "camelCase"
      )
      const root =
        catalog.level.level === "scope"
          ? old!.scopeKinds.find(
              (kind) =>
                catalog.level.level === "scope" &&
                kind.id === catalog.level.scopeKindId
            )?.root
          : undefined
      return {
        ...input,
        holdersKept: [input.assignments, ...input.holderTables].every(kept),
        // Корінь-об'єкт без основної таблиці в бажаній моделі — план знімає
        // таблицю коренів, а з нею кожен скоуп рівня: перевірки для такого
        // скоупу немає, як на COMMIT, коли корінь видалено
        // (`docs/architecture/rights-administration.md` «Носії»). Зовнішній
        // корінь план не знімає
        rootRemoved:
          root !== undefined &&
          "id" in root &&
          !desiredTables.has(identity({ objectId: root.id })),
      }
    }
  )
  const desiredCatalogs = contracts.rightsCatalogs.map(
    (catalog): RightsCatalogInput => ({
      ...catalogInput(catalog, physical, contracts, attributeCase),
      holdersKept: true,
      rootRemoved: false,
    })
  )
  const catalogs = [...oldCatalogs]
  for (const catalog of desiredCatalogs) {
    if (
      !catalogs.some(
        (existing) =>
          tableText(existing.assignments) === tableText(catalog.assignments)
      )
    )
      catalogs.push(catalog)
  }
  for (const catalog of catalogs) {
    for (const table of [
      catalog.roles,
      catalog.delta,
      catalog.assignments,
      ...catalog.holderTables,
    ])
      add(table)
  }
  return {
    tables: [...tables.values()],
    assignments: contracts.assignmentSources.map((source) => ({
      source,
      keys: contracts.roles.flatMap((role) =>
        role.sourceKeys
          .filter((k) => k.sourceId === source.sourceId)
          .map((k) => k.key)
      ),
    })),
    catalogs,
    desiredRoles: contracts.roles.map((role) => ({
      id: role.roleId,
      storage: storageKey(rightsLevelOf(role.assignedOn, contracts)),
      fullAccess: role.fullAccess,
    })),
    domain: rightsDomainRows(contracts),
  }
}

const storageKey = (level: RightsLevelKey | undefined) =>
  level === undefined
    ? "none"
    : level.level === "global"
      ? "global"
      : `scope:${level.scopeKindId}`

/**
 * Запит ключів ролей джерела, яких немає серед відомих (`$1`, масив тексту).
 * З'єднання з таблицею ролей і умови `where` — ті самі, що в гілці джерела
 * `rights_mine` (`docs/architecture/rights.md` «Джерела членства й призначень»,
 * спільний `sourceConditions`): рядок, який функції прав не читають як
 * призначення, план не називає. `columns` — колонки, які запит читає: колонку,
 * якої на цілі ще немає, додасть DDL плану, і читати тоді нічого.
 */
export function unknownKeysQuery(source: AssignmentSourceContract): {
  sql: string
  columns: { table: QualifiedName; column: string }[]
} {
  const src = (column: string) => `src.${quoteIdent(column)}`
  const { roleTable } = source
  const key =
    roleTable === undefined
      ? src(source.role)
      : `sr.${quoteIdent(roleTable.key)}`
  // З'єднання — те саме, що в гілці джерела `rights_mine`
  // (`docs/architecture/rights.md` «Джерела членства й призначень»)
  const join = roleTableJoin(source)
  const conditions = [
    `${key} IS NOT NULL`,
    ...(source.active === undefined ? [] : [`${src(source.active)} IS TRUE`]),
    ...sourceConditions("src", source.where),
    `NOT (${key}::text = ANY ($1::text[]))`,
  ]
  const sql = [
    `SELECT k.key AS unknown_key, pg_catalog.count(*) OVER () AS total`,
    `FROM (`,
    `  SELECT DISTINCT ${key}::text AS key`,
    `  FROM ${qualified(source.table)} src`,
    ...join.map((line) => `  ${line}`),
    `  WHERE ${conditions.join("\n    AND ")}`,
    `) k`,
    `ORDER BY k.key COLLATE "C"`,
    `LIMIT ${RIGHTS_SOURCE_LIMIT}`,
  ].join("\n")
  const columns = [
    ...[
      source.role,
      ...(source.active === undefined ? [] : [source.active]),
      ...source.where.map((c) => c.column),
    ].map((column) => ({ table: source.table, column })),
    ...(roleTable === undefined
      ? []
      : [
          roleTable.id,
          roleTable.key,
          ...roleTable.where.map((c) => c.column),
        ].map((column) => ({ table: roleTable.table, column }))),
  ]
  const seen = new Set<string>()
  return {
    sql,
    columns: columns.filter((c) => {
      const id = `${tableText(c.table)}.${c.column}`
      if (seen.has(id)) return false
      seen.add(id)
      return true
    }),
  }
}

/**
 * Доступ ролі застосування до таблиць
 * (`docs/architecture/rights-administration.md`
 * «Розгортання: перевірки плану»). Функції прав — `SECURITY DEFINER` і
 * виконуються від свого власника — ролі застосування (`current_user` цієї
 * транзакції). RLS таблиці Postgres пропускає лише для ролі з правами власника
 * (зокрема успадкованими через членство), з `BYPASSRLS` чи суперкористувача;
 * `BYPASSRLS` власника таблиці, коли функцією володіє інша роль, нічого не дає.
 * Без `SELECT` чи `USAGE` на схемі функції гучно падали б на кожному виклику.
 * Таблиця шукається за іменем у каталозі, а не `to_regclass`: той на схемі без
 * `USAGE` кидає `42501`, а така таблиця — відмова, не відсутність. Таблиці,
 * якої немає, рядка немає: її створить план.
 */
const OWNERS_SQL = `SELECT t.table_schema, t.table_name,
  pg_catalog.has_schema_privilege(CURRENT_USER, n.oid, 'USAGE')
  AND pg_catalog.has_table_privilege(CURRENT_USER, c.oid, 'SELECT')
  AND (NOT c.relrowsecurity
    OR pg_catalog.pg_has_role(CURRENT_USER, c.relowner, 'USAGE')
    OR r.rolbypassrls
    OR r.rolsuper) AS source_owned
FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[]))
  WITH ORDINALITY AS t(table_schema, table_name, i)
JOIN pg_catalog.pg_namespace n ON n.nspname = t.table_schema
JOIN pg_catalog.pg_class c
  ON c.relnamespace = n.oid
 AND c.relname = t.table_name
JOIN pg_catalog.pg_roles r ON r.rolname = CURRENT_USER
ORDER BY t.i`

/** Колонки, які є на цілі (`pg_attribute`, без знятих і системних). */
const COLUMNS_SQL = `SELECT t.table_schema, t.table_name, t.column_name AS source_column
FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::text[]))
  AS t(table_schema, table_name, column_name)
JOIN pg_catalog.pg_namespace n ON n.nspname = t.table_schema
JOIN pg_catalog.pg_class c
  ON c.relnamespace = n.oid
 AND c.relname = t.table_name
JOIN pg_catalog.pg_attribute a
  ON a.attrelid = c.oid
 AND a.attname = t.column_name
 AND a.attnum > 0
 AND NOT a.attisdropped`

const FULL_ACCESS_EXISTS_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'simetra' AND p.proname = 'rights_full_access_roles'
    AND p.pronargs = 0
) AS present`

interface CatalogRow extends Record<string, unknown> {
  id: string
  scope: string | null
  archetype: string | null
  custom_role: string | null
  deleted: boolean
  /** `bigint`: `pg` віддає його рядком. */
  version: string | number
}

interface DeltaRow extends Record<string, unknown> {
  id: string
  parent: string
  object: string
  action: string
  extent: string
  dimension: string | null
}

interface HolderRow extends Record<string, unknown> {
  scope: string
  actor: string
  archetype: string
}

const column = (columns: Record<string, string>, name: string) =>
  quoteIdent(columns[name]!)

// Визначення стандартних колонок з реєстру.
const R = RIGHTS_COLUMNS
const KEY = keyColumn(false)
const PARENT = tabularParentColumn()
const DELETION = deletionMarkColumn()
const VERSION = versionColumn()

function catalogSql(
  catalog: RightsCatalogInput,
  kind: "roles" | "assignments" | "delta"
): string {
  const table = catalog[kind]
  const cols = catalog.columns[kind]
  // Ключі запису колонок — канонічні імена визначень реєстру.
  const c = (def: StandardColumnDef) => column(cols, def.logicalName)
  const scope =
    catalog.level.level === "global" ? "NULL::uuid" : column(cols, "scope")
  if (kind === "delta")
    return [
      `SELECT ${c(KEY)} AS id, ${c(PARENT)} AS parent,`,
      `  ${c(R.object)} AS object, ${c(R.action)} AS action,`,
      `  ${c(R.extent)} AS extent, ${c(R.dimension)} AS dimension`,
      `FROM ${qualified(table)}`,
    ].join("\n")
  return [
    `SELECT ${c(KEY)} AS id, ${scope} AS scope, ${c(R.archetype)} AS archetype,`,
    `  ${kind === "roles" ? "NULL::uuid" : c(R.customRole)} AS custom_role,`,
    `  ${c(DELETION)} AS deleted, ${c(VERSION)} AS version`,
    `FROM ${qualified(table)}`,
  ].join("\n")
}

function scopeKey(level: RightsLevelKey, scope: string | null): string {
  return level.level === "global"
    ? "global"
    : `scope:${level.scopeKindId}:${scope ?? ""}`
}

/** Сирота, чий довідник може бути відсутнім у бажаній моделі. */
interface Found {
  object: MetadataRef | undefined
  id: string
  version: number
  scope?: string
  role?: string
}

const byId = (a: { id: string }, b: { id: string }) =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0

/** Сироти з довідником бажаної моделі — без дублів, за `id`. */
function kept<T extends Found>(found: T[]): (T & { object: MetadataRef })[] {
  const unique = new Map<string, T & { object: MetadataRef }>()
  for (const item of found)
    if (item.object !== undefined && !unique.has(item.id))
      unique.set(item.id, { ...item, object: item.object })
  return [...unique.values()].sort(byId)
}

/** Id сиріт довідників, яких бажана модель не має. */
const dropped = (found: Found[]) =>
  found.filter((item) => item.object === undefined).map((item) => item.id)

function collectRightsFacts(
  input: RightsSourceInput,
  catalogRows: {
    catalog: RightsCatalogInput
    roles: CatalogRow[]
    assignments: CatalogRow[]
    delta: DeltaRow[]
    holders: HolderRow[]
  }[],
  previous:
    | { role_id: string; storage: string; storage_id: string | null }[]
    | undefined
): Pick<RightsSourceFacts, "fullAccess" | "orphans" | "droppedOrphans"> {
  const beforeRoles = new Set(
    previous?.map(
      (role) =>
        `${role.role_id}|${role.storage === "global" ? "global" : `scope:${role.storage_id}`}`
    )
  )
  const desired = new Map(input.desiredRoles.map((role) => [role.id, role]))
  const domain = new Set(
    input.domain.map((row) =>
      JSON.stringify([
        row.roleId,
        row.object,
        row.action,
        row.extent,
        row.dimensionId,
      ])
    )
  )
  const fullAccess = new Map<
    string,
    { scope: string; before: number; after: number }
  >()
  const roles: Found[] = []
  const assignments: Found[] = []
  const deltas: (Found & { role: string })[] = []
  for (const {
    catalog,
    roles: roleRows,
    assignments: assigned,
    delta,
    holders,
  } of catalogRows) {
    const storage = storageKey(catalog.level)
    const found = (object: MetadataRef | undefined, row: CatalogRow) => ({
      object,
      id: row.id,
      version: Number(row.version),
      ...(row.scope === null ? {} : { scope: row.scope }),
    })
    const live = new Map(
      roleRows.filter((role) => !role.deleted).map((role) => [role.id, role])
    )
    const orphanRoles = new Set<string>()
    for (const role of live.values()) {
      const desiredRole = desired.get(role.archetype ?? "")
      if (desiredRole === undefined || desiredRole.storage !== storage) {
        orphanRoles.add(role.id)
        roles.push(found(catalog.objects.roles, role))
      }
    }
    // Дельту ролі-сироти знімає позначка самої ролі: окремого рядка в
    // пакеті очистки вона не потребує
    for (const row of delta) {
      const parent = live.get(row.parent)
      if (parent === undefined || orphanRoles.has(parent.id)) continue
      const key = JSON.stringify([
        parent.archetype,
        row.object,
        row.action,
        row.extent,
        row.dimension,
      ])
      if (!domain.has(key))
        deltas.push({
          ...found(catalog.objects.roles, parent),
          id: row.id,
          role: parent.id,
        })
    }
    // Живе призначення ролі-сироти не дає позначити роль (`role-in-use`),
    // тож воно — сирота разом з нею
    for (const row of assigned) {
      if (row.deleted) continue
      if (row.custom_role !== null) {
        if (orphanRoles.has(row.custom_role))
          assignments.push({
            ...found(catalog.objects.assignments, row),
            role: row.custom_role,
          })
      } else if (desired.get(row.archetype ?? "")?.storage !== storage)
        assignments.push(found(catalog.objects.assignments, row))
    }
    if (catalog.rootRemoved) continue
    for (const row of holders) {
      const key = scopeKey(catalog.level, row.scope)
      const count = fullAccess.get(key) ?? { scope: key, before: 0, after: 0 }
      if (beforeRoles?.has(`${row.archetype}|${storage}`)) count.before++
      const next = desired.get(row.archetype)
      if (catalog.holdersKept && next?.fullAccess && next.storage === storage)
        count.after++
      fullAccess.set(key, count)
    }
  }
  return {
    fullAccess:
      previous === undefined
        ? []
        : [...fullAccess.values()].sort((a, b) =>
            a.scope.localeCompare(b.scope)
          ),
    orphans: {
      roles: kept(roles),
      assignments: kept(assignments),
      deltas: kept(deltas),
    },
    droppedOrphans: {
      customRoles: [...dropped(roles), ...dropped(deltas)],
      assignments: dropped(assignments),
    },
  }
}

/**
 * Факти джерел прав з цілі — у транзакції `tx` (читальна транзакція
 * `dbs.reader`). Ключі читаються лише з джерел, чиї таблиця й
 * таблиця ролей є на цілі й доступні (інакше з'єднання впало б `42501`) і
 * мають кожну читану колонку; дані — під `row_security = off`: на RLS, яку
 * роль не обходить, це гучна помилка, а не тихий нуль рядків.
 */
export async function readRightsSourceFacts(
  tx: ApplyTransaction,
  input: RightsSourceInput
): Promise<RightsSourceFacts> {
  if (input.tables.length === 0)
    return { owners: [], unknownKeys: [], ...noRightsFacts() }
  const owners = (
    await tx.query<{
      table_schema: string
      table_name: string
      source_owned: boolean
    }>(OWNERS_SQL, [
      input.tables.map((t) => t.schema),
      input.tables.map((t) => t.name),
    ])
  ).map((row) => ({
    table: `${row.table_schema}.${row.table_name}`,
    owned: row.source_owned,
  }))
  const readable = new Set(owners.filter((o) => o.owned).map((o) => o.table))
  const candidates = input.assignments
    .filter(
      ({ source }) =>
        readable.has(tableText(source.table)) &&
        (source.roleTable === undefined ||
          readable.has(tableText(source.roleTable.table)))
    )
    .map((entry) => ({ ...entry, query: unknownKeysQuery(entry.source) }))
  const asked = candidates.flatMap((c) => c.query.columns)
  const present =
    candidates.length === 0
      ? new Set<string>()
      : new Set(
          (
            await tx.query<{
              table_schema: string
              table_name: string
              source_column: string
            }>(COLUMNS_SQL, [
              asked.map((c) => c.table.schema),
              asked.map((c) => c.table.name),
              asked.map((c) => c.column),
            ])
          ).map(
            (row) =>
              `${row.table_schema}.${row.table_name}.${row.source_column}`
          )
        )
  const ready = candidates.filter((c) =>
    c.query.columns.every((col) =>
      present.has(`${tableText(col.table)}.${col.column}`)
    )
  )
  const unknownKeys = await withLocalSettings(
    tx,
    [{ name: "row_security", value: "off" }],
    async () => {
      const found: RightsSourceFacts["unknownKeys"] = []
      for (const { source, keys, query } of ready) {
        const rows = await tx.query<{
          unknown_key: string
          total: string | number
        }>(query.sql, [keys])
        found.push({
          source: source.name,
          keys: rows.map((r) => r.unknown_key),
          more: rows.length === 0 ? 0 : Number(rows[0]!.total) - rows.length,
        })
      }
      return found
    }
  )
  // Довідники прав, які роль застосування не читає, уже дали відмову
  // доступу (`owners`); без жодного читаного довідника архетипи «до» не
  // потрібні, а функція схеми `simetra` для чужої ролі впала б сирим `42501`.
  const catalogs = input.catalogs.filter((catalog) =>
    [catalog.roles, catalog.delta, catalog.assignments].every((table) =>
      readable.has(tableText(table))
    )
  )
  const rights = await withLocalSettings(
    tx,
    [{ name: "row_security", value: "off" }],
    async () => {
      const [exists] =
        catalogs.length === 0
          ? []
          : await tx.query<{ present: boolean }>(FULL_ACCESS_EXISTS_SQL)
      const previous = exists?.present
        ? await tx.query<{
            role_id: string
            storage: string
            storage_id: string | null
          }>(
            "SELECT role_id, storage, storage_id FROM simetra.rights_full_access_roles()"
          )
        : undefined
      const rows = []
      for (const catalog of catalogs) {
        rows.push({
          catalog,
          roles: await tx.query<CatalogRow>(catalogSql(catalog, "roles")),
          assignments: await tx.query<CatalogRow>(
            catalogSql(catalog, "assignments")
          ),
          delta: await tx.query<DeltaRow>(catalogSql(catalog, "delta")),
          holders: catalog.holderTables.every((table) =>
            readable.has(tableText(table))
          )
            ? await tx.query<HolderRow>(catalog.holdersSql)
            : [],
        })
      }
      return collectRightsFacts(input, rows, previous)
    }
  )
  return { owners, unknownKeys, ...rights }
}

// Знімок marker читається вузько: лише id об'єктів і об'єкти каталогів прав.
const entrySnapshot = z.looseObject({
  objects: z.array(z.looseObject({ id: z.string() })),
  contracts: z.looseObject({
    membership: z.array(z.looseObject({ objectId: z.string() })),
    rightsCatalogs: z.array(
      z.looseObject({
        assignments: z.looseObject({ objectId: z.string() }),
      })
    ),
  }),
})

/**
 * Каталоги, що судять правилом запису
 * (`docs/architecture/rights-administration.md`
 * «Розгортання: перевірки плану»): об'єкт, який був у застосованій моделі, а в
 * бажаній уперше стає довідником членства чи «Призначеннями ролей» (будь-якого
 * рівня), — відмова до #752. Його наявні рядки правило запису службових
 * користувачів ніколи не судило, хоч би якою дорогою (промоція, правка після
 * неї, окреме застосування) об'єкт туди прийшов. Ключ — id об'єкта й контракти,
 * не імена; порожня таблиця — теж відмова. Перше застосування (`applied` немає)
 * нічого старого не має.
 */
export function rightsCatalogEntries(
  model: Pick<CompiledModel, "objects" | "contracts">,
  applied: unknown
): EngineDiagnostic[] {
  if (applied === undefined) return []
  const parsed = entrySnapshot.safeParse(applied)
  if (!parsed.success)
    throw new Error(
      `marker snapshot does not have the canonical form: ${parsed.error.message}`
    )
  const old = parsed.data
  const existed = new Set(old.objects.map((o) => o.id))
  const was = {
    membership: new Set(old.contracts.membership.map((m) => m.objectId)),
    assignments: new Set(
      old.contracts.rightsCatalogs.map((c) => c.assignments.objectId)
    ),
  }
  const entering = new Set([
    ...model.contracts.membership
      .map((m) => m.objectId)
      .filter((id) => !was.membership.has(id)),
    ...model.contracts.rightsCatalogs
      .map((c) => c.assignments.objectId)
      .filter((id) => !was.assignments.has(id)),
  ])
  return model.objects
    .filter((o) => existed.has(o.id) && entering.has(o.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((o) =>
      applyDiagnostic("plan.rights-catalog-entry", "error", {
        objectId: o.id,
        kind: o.kind,
        name: o.name,
      })
    )
}

/**
 * Скоупи, що після плану лишаються без носія `fullAccess`, — один пункт
 * дозволу з повним переліком: чи відмовитися від повних прав, вирішує
 * розробник, а план лише показує, кого це торкнеться. Перелік входить у токен
 * хешем, тож дозвіл на один перелік не приймає інший план, що зачепив би ще
 * когось.
 */
export async function fullAccessLossItems(
  facts: Pick<RightsSourceFacts, "fullAccess">
): Promise<PermissionItem[]> {
  const scopes = facts.fullAccess
    .filter((row) => row.before > 0 && row.after === 0)
    .map((row) => row.scope)
    .sort()
  if (scopes.length === 0) return []
  const digest = (await sha256Hex(JSON.stringify(scopes))).slice(0, 12)
  return [
    {
      token: `access:fullAccess:${digest}`,
      summary: scopes.map((scope) => `leaves ${scope} without fullAccess`),
    },
  ]
}

/**
 * Відмова доступу — таблиці, яких роль застосування не читає повністю;
 * попередження (`docs/architecture/rights-administration.md`
 * «Розгортання: перевірки плану») — на кожне джерело з невідомими ключами.
 */
export function rightsSourceDiagnostics(facts: RightsSourceFacts): {
  refusal?: EngineDiagnostic
  warnings: EngineDiagnostic[]
} {
  const denied = facts.owners.filter((o) => !o.owned).map((o) => o.table)
  const warnings = facts.unknownKeys
    .filter((u) => u.keys.length > 0)
    .map((u) =>
      applyDiagnostic("plan.rights-source-unknown-keys", "warning", {
        source: u.source,
        keys: u.keys.join(", "),
        more: u.more,
      })
    )
  const ids = (lists: { id: string }[][], extra: string[]) =>
    [...new Set([...lists.flat().map((row) => row.id), ...extra])].sort()
  const customRoles = ids(
    [facts.orphans.roles, facts.orphans.deltas],
    facts.droppedOrphans.customRoles
  )
  const assignments = ids(
    [facts.orphans.assignments],
    facts.droppedOrphans.assignments
  )
  if (customRoles.length > 0 || assignments.length > 0) {
    // Ліміт — лише тексту: структурний перелік (`orphans`) повний
    const shownRoles = customRoles.slice(0, RIGHTS_SOURCE_LIMIT)
    const shownAssignments = assignments.slice(
      0,
      RIGHTS_SOURCE_LIMIT - shownRoles.length
    )
    warnings.push(
      applyDiagnostic("plan.rights-orphans", "warning", {
        customRoles: shownRoles.join(", "),
        assignments: shownAssignments.join(", "),
        more:
          customRoles.length +
          assignments.length -
          shownRoles.length -
          shownAssignments.length,
      })
    )
  }
  if (denied.length === 0) return { warnings }
  const rest = denied.length - RIGHTS_SOURCE_LIMIT
  return {
    refusal: applyDiagnostic("plan.rights-source-access", "error", {
      tables: denied
        .slice(0, RIGHTS_SOURCE_LIMIT)
        .concat(rest > 0 ? [`… (+${rest})`] : [])
        .join(", "),
    }),
    warnings,
  }
}
