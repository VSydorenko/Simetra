import { reparsedPrint, unitIdentity } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  quoteIdent,
  type CatalogModel,
} from "simetra/model"
import type { ObjectRight, ObjectRights } from "./fingerprint"
import type { DeferredColumn, GroupMove, GroupTable } from "./group-move"
import type {
  LostRule,
  OutsideKey,
  ReplacedRule,
  RuleFindings,
  RuleRef,
  WidenedColumn,
} from "./group-rules"
import type { GroupRule } from "./group-rules-facts"
import type { ApplyTransaction } from "./port"
import { rightsNotHeld } from "./rights-widening"
import { tableKey } from "./table-key"

/**
 * Підсумок групи (спека промоції §8.1, «Підсумок, без згоди»): що перехід зняв,
 * відклав чи замінив, не питаючи згоди. Рядків таблиць він не читає.
 */

/** Секція артефакту: перелік правил, що просить згоди, і підсумок. */
export interface GroupRules {
  /** Просить `remove:<стара таблиця>`; входить до `contentHash`. */
  lost: LostRule[]
  summary: GroupSummary
}

/** Таблиці й колонки — у старих назвах, крім названих `to` і `filled.column`. */
export interface GroupSummary {
  replaced: ReplacedRule[]
  /** Правила над колонками, яких ніхто не бере. */
  unclaimed: RuleRef[]
  /** Правила, які на цілі не діяли. */
  inactive: RuleRef[]
  outsideKeys: OutsideKey[]
  widened: WidenedColumn[]
  removed: RemovedParts
  deferred: {
    schema: string
    table: string
    column: string
    to: string
    use: DeferredColumn["use"]
  }[]
  /** Дати, яких опис не дає: їх заповнить типове значення виду. */
  filled: { schema: string; table: string; column: string; default: string }[]
  /** Лише таблиці, де щось знято. */
  rights: TableRights[]
  /**
   * Таблиці, чиї політики діяли й на власника (`FORCE ROW LEVEL SECURITY`), а
   * політики виду — ні; `to` — нова назва.
   */
  unforced: { schema: string; table: string; to: string }[]
}

/** Знято з будови таблиць: кількості. */
export interface RemovedParts {
  indexes: number
  defaults: number
  comments: number
  publications: number
  replicaIdentities: number
  sequences: number
}

export interface TableRights {
  schema: string
  table: string
  policies: number
  grants: number
  access: LostAccess[]
}

/** Роль, що більше не читає таблицю чи не пише в неї; членств тут немає. */
export interface LostAccess {
  /** `PUBLIC` чи роль з грантом. */
  role: string
  read: boolean
  /** Дії запису, яких роль більше не має. */
  write: WriteAction[]
}

/** Частина таблиці, яку підсумок лише рахує. */
export type TablePart = {
  kind: "default" | "comment" | "publication" | "sequence"
  schema: string
  table: string
  column: string | null
  /** Об'єкт таблиці з коментарем або публікація. */
  name: string | null
  /** Вираз типового значення або текст коментаря. */
  value: string | null
  /** Лише послідовність, що належить колонці. */
  sequence: OwnedSequence | null
}

export interface OwnedSequence {
  schema: string
  name: string
  /**
   * Нею користується ще хтось: типове значення іншої таблиці, функція, подання.
   * Це каже `pg_depend`, тож назви текстом тут не видно: ні в тілі функції, ні в
   * типовому значенні на зразок `nextval(('app.s'::text)::regclass)`.
   */
  shared: boolean
  /** Послідовність самої identity-колонки: окремим об'єктом вона не є. */
  identity: boolean
}

/** Членство через `FOR ALL TABLES` чи схему перехід не чіпає: його тут немає. */
const PARTS_SQL = `
WITH g AS (
  SELECT c.oid, n.nspname::text AS schema, c.relname::text AS "table"
  FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS x(schema text, name text)
  JOIN pg_catalog.pg_namespace n ON n.nspname = x.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = x.name
), objects AS (
  SELECT 'pg_catalog.pg_constraint'::pg_catalog.regclass AS classoid, k.oid, k.conrelid AS rel, k.conname::text AS name
  FROM pg_catalog.pg_constraint k WHERE k.conrelid IN (SELECT oid FROM g)
  UNION ALL
  SELECT 'pg_catalog.pg_trigger'::pg_catalog.regclass, t.oid, t.tgrelid, t.tgname::text
  FROM pg_catalog.pg_trigger t WHERE t.tgrelid IN (SELECT oid FROM g)
  UNION ALL
  SELECT 'pg_catalog.pg_policy'::pg_catalog.regclass, p.oid, p.polrelid, p.polname::text
  FROM pg_catalog.pg_policy p WHERE p.polrelid IN (SELECT oid FROM g)
  UNION ALL
  SELECT 'pg_catalog.pg_rewrite'::pg_catalog.regclass, r.oid, r.ev_class, r.rulename::text
  FROM pg_catalog.pg_rewrite r WHERE r.ev_class IN (SELECT oid FROM g)
  UNION ALL
  SELECT 'pg_catalog.pg_class'::pg_catalog.regclass, c.oid, i.indrelid, c.relname::text
  FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  WHERE i.indrelid IN (SELECT oid FROM g)
)
SELECT 'default' AS kind, g.schema, g."table", a.attname::text AS "column",
  NULL::text AS name, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS value,
  NULL::pg_catalog.json AS sequence
FROM g JOIN pg_catalog.pg_attrdef d ON d.adrelid = g.oid
JOIN pg_catalog.pg_attribute a ON a.attrelid = g.oid AND a.attnum = d.adnum AND a.attgenerated = ''
UNION ALL
SELECT 'comment', g.schema, g."table", a.attname::text, NULL, d.description, NULL
FROM g JOIN pg_catalog.pg_description d
  ON d.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objoid = g.oid
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = g.oid AND a.attnum = d.objsubid
UNION ALL
SELECT 'comment', g.schema, g."table", NULL, o.name, d.description, NULL
FROM g JOIN objects o ON o.rel = g.oid
JOIN pg_catalog.pg_description d ON d.classoid = o.classoid AND d.objoid = o.oid AND d.objsubid = 0
UNION ALL
SELECT 'publication', g.schema, g."table", NULL, p.pubname::text, NULL, NULL
FROM g JOIN pg_catalog.pg_publication_rel r ON r.prrelid = g.oid
JOIN pg_catalog.pg_publication p ON p.oid = r.prpubid
UNION ALL
SELECT 'sequence', g.schema, g."table", a.attname::text, NULL, NULL,
  pg_catalog.json_build_object('schema', sn.nspname, 'name', c.relname, 'shared', EXISTS (
    SELECT FROM pg_catalog.pg_depend u
    LEFT JOIN pg_catalog.pg_attrdef ad
      ON u.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass AND ad.oid = u.objid
    WHERE u.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND u.refobjid = c.oid
      AND u.deptype <> 'i' AND (ad.oid IS NULL OR ad.adrelid NOT IN (SELECT oid FROM g))),
    'identity', d.deptype = 'i')
FROM g JOIN pg_catalog.pg_depend d
  ON d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = g.oid
  AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.deptype IN ('a', 'i')
JOIN pg_catalog.pg_class c ON c.oid = d.objid AND c.relkind = 'S'
JOIN pg_catalog.pg_namespace sn ON sn.oid = c.relnamespace
JOIN pg_catalog.pg_attribute a ON a.attrelid = g.oid AND a.attnum = d.refobjsubid
`

/** Частини таблиць за назвами — на цілі й бажаній тіні, під `DATA_SETTINGS`. */
export const readTableParts = async (
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<TablePart[]> =>
  (
    await tx.query<TablePart>(PARTS_SQL, [
      JSON.stringify(tables.map((t) => ({ schema: t.schema, name: t.name }))),
    ])
  ).map((x) =>
    x.kind === "default" && x.value !== null
      ? { ...x, value: reparsedPrint(x.value) }
      : x
  )

export interface GroupSummaryInput {
  move: GroupMove
  findings: RuleFindings
  /** Факти цілі у старих назвах і бажаної тіні — у нових. */
  live: SummarySide & {
    tables: CatalogModel["tables"]
    /** `ownSequences` цілі. */
    sequences: readonly { schema: string; name: string }[]
  }
  desired: SummarySide & { tables: CatalogModel["tables"] }
}

interface SummarySide {
  rules: readonly GroupRule[]
  parts: readonly TablePart[]
  rights: ObjectRights
}

/**
 * Послідовності, які зникають разом зі своїми колонками. Спільна чи створена повз
 * платформу (немає в `applied`) просить згоди за кроком, тож підсумок її не
 * рахує.
 */
export const ownSequences = (
  parts: readonly TablePart[],
  applied: CatalogModel
): { schema: string; name: string }[] => {
  const units = new Set(applied.units.map((u) => u.identity))
  return parts.flatMap(({ sequence }) => {
    if (sequence === null || sequence.shared) return []
    const { schema, name, identity } = sequence
    return identity || units.has(unitIdentity("sequence", schema, name))
      ? [{ schema, name }]
      : []
  })
}

/** Права, якими роль міняє рядки. */
export const WRITE_ACTIONS = ["INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const
export type WriteAction = (typeof WRITE_ACTIONS)[number]

/** Доступ цих ролей описують права виду, а не гранти старої таблиці. */
const DESCRIBED: ReadonlySet<string> = new Set([
  ...Object.values(PLATFORM_ROLES),
  ...Object.values(PROVIDER_API_ROLES),
])

export function groupSummary(p: GroupSummaryInput): GroupSummary {
  const { move, live, desired } = p
  const { replaced, unclaimed, inactive, outsideKeys, widened } = p.findings
  const tables = move.tables
  return {
    replaced,
    unclaimed,
    inactive,
    outsideKeys,
    widened,
    removed: removedParts(tables, live, desired, [
      ...p.findings.lost,
      ...replaced,
      ...unclaimed,
    ]),
    deferred: tables.flatMap((t) =>
      t.deferred.map(({ from, to, use }) => ({
        schema: t.schema,
        table: t.from,
        column: from,
        to,
        use,
      }))
    ),
    filled: tables.flatMap((t) => filledDates(t, desired.tables)),
    rights: tables.flatMap((t) => tableRights(t, live, desired.rights)),
    unforced: unforcedTables(move, live.tables, desired.tables),
  }
}

/** Один перелік на підсумок і на крок `NO FORCE`, який за ним не питає згоди. */
export function unforcedTables(
  move: GroupMove,
  live: CatalogModel["tables"],
  desired: CatalogModel["tables"]
): GroupSummary["unforced"] {
  const forced = (
    tables: CatalogModel["tables"],
    schema: string,
    name: string
  ): boolean =>
    tables.some(
      (t) =>
        t.schema === schema &&
        t.name === name &&
        t.rowLevelSecurity === "forced"
    )
  return move.tables.flatMap(({ schema, from, to }) =>
    forced(live, schema, from) && !forced(desired, schema, to)
      ? [{ schema, table: from, to }]
      : []
  )
}

/**
 * Частина цілі, якої в бажаному стані на тому самому місці немає: так
 * підсумок не називає знятим того, що лишилось, — коментаря відкладеної колонки
 * чи членства, яке застосунок оголосив і для нової таблиці. Типове значення, яке
 * вже назвав суд (`judged`), удруге не рахується.
 */
function removedParts(
  tables: readonly GroupTable[],
  live: GroupSummaryInput["live"],
  desired: SummarySide,
  judged: readonly RuleRef[]
): RemovedParts {
  const numbered = new Set(
    judged.flatMap((r) =>
      r.kind === "sequenceDefault"
        ? [JSON.stringify([r.schema, r.table, r.name])]
        : []
    )
  )
  const sequences = new Set(
    live.sequences.map((s) => tableKey(s.schema, s.name))
  )
  const partKey = (
    x: TablePart,
    table: string,
    column: string | null,
    name: string | null
  ) => JSON.stringify([x.kind, x.schema, table, column, name, x.value])
  const wanted = new Set(
    desired.parts.map((x) => partKey(x, x.table, x.column, x.name))
  )
  const identities = new Set(
    desired.rules.flatMap((r) =>
      r.kind === "replicaIdentity"
        ? [JSON.stringify([r.schema, r.table, r.name])]
        : []
    )
  )
  const count: RemovedParts = {
    indexes: 0,
    defaults: 0,
    comments: 0,
    publications: 0,
    replicaIdentities: 0,
    sequences: 0,
  }
  const COUNTED = {
    default: "defaults",
    comment: "comments",
    publication: "publications",
    sequence: "sequences",
  } as const
  for (const t of tables) {
    const own = (x: { schema: string; table: string }) =>
      x.schema === t.schema && x.table === t.from
    const columns = new Map(
      [...t.kept, ...t.deferred].map((c) => [c.from, c.to])
    )
    for (const part of live.parts.filter(own)) {
      const column =
        part.column === null ? null : (columns.get(part.column) ?? null)
      if (
        part.kind === "default" &&
        numbered.has(JSON.stringify([part.schema, part.table, part.column]))
      )
        continue
      const name = part.name === t.primaryKey.from ? t.primaryKey.to : part.name
      if (
        (part.sequence === null ||
          sequences.has(tableKey(part.sequence.schema, part.sequence.name))) &&
        !wanted.has(partKey(part, t.to, column, name))
      )
        count[COUNTED[part.kind]]++
    }
    for (const r of live.rules.filter(own)) {
      if (r.kind === "index" && !r.facts.unique) count.indexes++
      if (
        r.kind === "replicaIdentity" &&
        !identities.has(JSON.stringify([t.schema, t.to, r.name]))
      )
        count.replicaIdentities++
    }
  }
  return count
}

/** Колонки-дати, які додасть двигун: наявним рядкам їх дає типове значення. */
function filledDates(
  t: GroupTable,
  desired: CatalogModel["tables"]
): GroupSummary["filled"] {
  const given = new Set([
    ...[...t.kept, ...t.deferred].map((c) => c.to),
    ...t.computed.map((c) => c.column),
    ...(t.ownerScope === undefined ? [] : [t.ownerScope.column]),
  ])
  const table = desired.find((x) => x.schema === t.schema && x.name === t.to)
  return (table?.columns ?? []).flatMap((c) =>
    c.default !== undefined &&
    !given.has(c.name) &&
    /^(date|timestamp)/.test(c.type)
      ? [
          {
            schema: t.schema,
            table: t.from,
            column: c.name,
            default: c.default,
          },
        ]
      : []
  )
}

/** Знято політик і прав таблиці; права її колонок — теж її. */
function tableRights(
  t: GroupTable,
  live: SummarySide,
  desired: ObjectRights
): TableRights[] {
  const at = (table: string) => `${quoteIdent(t.schema)}.${quoteIdent(table)}`
  const renamed = new Map([
    [at(t.from), at(t.to)],
    ...[...t.kept, ...t.deferred].map(
      (c) =>
        [
          `${at(t.from)}.${quoteIdent(c.from)}`,
          `${at(t.to)}.${quoteIdent(c.to)}`,
        ] as const
    ),
  ])
  const held = live.rights.rights.flatMap((r) => {
    const ident = renamed.get(r.ident)
    return ident === undefined ||
      r.grantee === "=owner" ||
      (r.kind !== "relation" && r.kind !== "column")
      ? []
      : [{ ...r, ident }]
  })
  const own = new Set(
    desired.objects.flatMap((o) =>
      (o.kind === "relation" && o.ident === at(t.to)) ||
      (o.kind === "column" && o.relation === at(t.to))
        ? [o.ident]
        : []
    )
  )
  const now = desired.rights.filter((r) => own.has(r.ident))
  const policies = live.rules.filter(
    (r) => r.kind === "policy" && r.schema === t.schema && r.table === t.from
  ).length
  const grants = rightsNotHeld(held, desired).length
  const access = lostAccess(held, now)
  return policies + grants + access.length === 0
    ? []
    : [{ schema: t.schema, table: t.from, policies, grants, access }]
}

/** Право на частину колонок — теж доступ; право усіх має й названа роль. */
function lostAccess(
  was: readonly ObjectRight[],
  now: readonly ObjectRight[]
): LostAccess[] {
  const has = (
    rights: readonly ObjectRight[],
    roles: readonly string[],
    privilege: string
  ) =>
    rights.some((r) => r.privilege === privilege && roles.includes(r.grantee))
  return [...new Set(was.map((r) => r.grantee))]
    .filter((role) => !DESCRIBED.has(role))
    .sort()
    .flatMap((role) => {
      const lost = (privilege: string) =>
        has(was, [role], privilege) && !has(now, [role, "public"], privilege)
      const read = lost("SELECT")
      const write = WRITE_ACTIONS.filter(lost)
      return read || write.length > 0
        ? [{ role: role === "public" ? "PUBLIC" : role, read, write }]
        : []
    })
}
