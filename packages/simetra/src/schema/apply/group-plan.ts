import {
  type SqlParser,
  readSqlUnits,
  defaultPrivilegeFacts,
  unitTargets,
  granteeNames,
  PUBLIC,
} from "simetra/compiler"
import {
  quoteIdent,
  type CatalogModel,
  type PhysicalSnapshot,
  type CatalogDifference,
} from "simetra/model"
import type {
  DbConnection,
  EngineDiagnostic,
  EngineObjectRef,
  EngineScope,
} from "../engine"
import { applyDiagnostic } from "./diagnostic"
import type { DriftVerdict } from "./drift"
import type { ObjectRights } from "./fingerprint"
import {
  buildGroupMove,
  groupMoveSteps,
  outsideKeyStays,
  qualified,
  readLiveColumns,
  type GroupDescription,
  type GroupMove,
  type GroupTable,
  type LiveColumns,
} from "./group-move"
import { withOwnTypes } from "./group-rows"
import { readGroupRules, type GroupRule } from "./group-rules-facts"
import { ownSequences, readTableParts, type TablePart } from "./group-summary"
import { ApplyDbError, type ApplyDatabase } from "./port"
import { DATA_SETTINGS, withLocalSettings } from "./settings"
import { stepId, type PlanStep } from "./steps"
import { tableKey } from "./table-key"
import { readDescendants, readWriteSession } from "./write-facts"
import type { Node } from "libpg-query"

/**
 * Група у звичайному плані (спека промоції §7.2): відмови цілі, перехід з його
 * кроками й відповідність назв. Кроки двигуна план рахує від копії після цих
 * кроків, а рядки, власників, права й замки — від живої цілі у старих назвах.
 */

interface TableName {
  schema: string
  name: string
}

/** «Канонічна назва → стара» — один параметр звичайного плану. */
export interface GroupNames {
  /** `tableKey` нової назви → `tableKey` старої. */
  tablesNewToOld: ReadonlyMap<string, string>
  /** `JSON.stringify([схема, нова таблиця, нова колонка])` → стара колонка. */
  columnsNewToOld: ReadonlyMap<string, string>
  table: (t: TableName) => TableName
  /** `table` — нова назва. */
  column: (table: TableName, column: string) => string
  /** Посилання дії двигуна в назвах застосованого стану. */
  original: (ref: EngineObjectRef) => EngineObjectRef
}

/** Без групи відповідність тотожна. */
export function groupNames(move: GroupMove | undefined): GroupNames {
  const tables = move?.tables ?? []
  const tablesNewToOld = new Map(
    tables.map((t) => [tableKey(t.schema, t.to), tableKey(t.schema, t.from)])
  )
  const columnsNewToOld = new Map(
    tables.flatMap((t) => {
      const key = (column: string) => JSON.stringify([t.schema, t.to, column])
      return [
        // Нова колонка з іменем відкладеної — не вона: на цілі її ще немає, як
        // немає й імені, яке відкладена лише дістане
        ...t.deferred.map((c) => [key(c.from), c.to] as const),
        ...[...t.deferred, ...t.kept].map((c) => [key(c.to), c.from] as const),
      ]
    })
  )
  const table = (t: TableName): TableName => {
    const old = tablesNewToOld.get(tableKey(t.schema, t.name))
    if (old === undefined) return t
    const [schema, name] = JSON.parse(old) as [string, string]
    return { schema, name }
  }
  const column = (t: TableName, name: string): string =>
    columnsNewToOld.get(JSON.stringify([t.schema, t.name, name])) ?? name
  return {
    tablesNewToOld,
    columnsNewToOld,
    table,
    column,
    original: (ref) => {
      if (ref.table === undefined) return ref
      const at = { schema: ref.schema, name: ref.table }
      return {
        ...ref,
        table: table(at).name,
        // Типове значення двигун називає іменем колонки
        name: ref.kind === "default" ? column(at, ref.name) : ref.name,
      }
    },
  }
}

/** Таблиці групи та колонки, які група пише сама: `BackfillInput.promotion`. */
export const groupWrites = (move: GroupMove) => ({
  tables: new Set(move.tables.map((t) => tableKey(t.schema, t.to))),
  dataColumns: new Set(
    move.tables.flatMap((t) =>
      [
        ...t.computed,
        ...(t.ownerScope === undefined ? [] : [t.ownerScope]),
      ].map((c) => JSON.stringify([t.schema, t.to, c.column]))
    )
  ),
  rowsJudged: true as const,
})

/**
 * Права цілі без таблиць групи: права після переходу оголошує розробник, а
 * старих платформа не судить (спека промоції §8.3), тож для правила розширення
 * такі таблиці нові.
 */
export function rightsOutside(
  rights: ObjectRights,
  move: GroupMove | undefined
): ObjectRights {
  if (move === undefined) return rights
  const moved = new Set(
    move.tables.map((t) => `${quoteIdent(t.schema)}.${quoteIdent(t.from)}`)
  )
  return {
    ...rights,
    objects: rights.objects.filter(
      (o) =>
        !(o.kind === "relation" && moved.has(o.ident)) &&
        !(o.relation !== null && moved.has(o.relation))
    ),
  }
}

export type GroupStart =
  | {
      ok: true
      move: GroupMove
      steps: PlanStep[]
      /** Правила й колонки таблиць групи на цілі — факти для суду правил. */
      rules: GroupRule[]
      columns: LiveColumns
      /** Що підсумок рахує як зняте з будови. */
      parts: TablePart[]
      sequences: ReturnType<typeof ownSequences>
    }
  | { ok: false; diagnostics: EngineDiagnostic[] }

/**
 * Ключі з-поза межі плану, які перехід мусив би зняти (спека промоції §8.1):
 * унікальність чи первинний ключ під ними зникає, а чужої таблиці платформа не
 * міняє.
 */
export function blockingKeys(
  rules: readonly GroupRule[],
  tables: readonly GroupTable[],
  scope: EngineScope
): EngineDiagnostic[] {
  return rules.flatMap((r) => {
    if (
      r.kind !== "foreignKey" ||
      scope.schemas.includes(r.schema) ||
      outsideKeyStays(r, tables)
    )
      return []
    const table = qualified(r.schema, r.table)
    const key = quoteIdent(r.name)
    return [
      applyDiagnostic("plan.promotion-unsupported", "error", {
        reason: "outsideKey",
        table,
        key,
        references: qualified(r.toSchema!, r.toTable!),
        columns: r.facts.pairs.map((c) => quoteIdent(c.to)).join(", "),
        held: r.onPrimaryKey === true ? "primaryKey" : "unique",
        sql: `ALTER TABLE ${table} DROP CONSTRAINT ${key};`,
      }),
    ]
  })
}

/**
 * Колонки-масиви домену (спека промоції §5): стара колонка лишається зі своїм
 * типом, а домен вона вже не тримає, тож бажаний стан із нею не збудувати.
 */
export const domainArrays = (columns: LiveColumns): EngineDiagnostic[] =>
  [...columns].flatMap(([key, { domainArray }]) => {
    if (domainArray === undefined) return []
    const [schema, name, column] = JSON.parse(key) as [string, string, string]
    const table = qualified(schema, name)
    return [
      applyDiagnostic("plan.promotion-unsupported", "error", {
        reason: "domainArray",
        table,
        column: quoteIdent(column),
        domain: domainArray.domain,
        type: domainArray.base,
        sql: `ALTER TABLE ${table} ALTER COLUMN ${quoteIdent(column)} TYPE ${domainArray.base};`,
      }),
    ]
  })

/**
 * Запобіжник переходу (спека промоції §8.1): дія двигуна, що знищує таблицю
 * групи, її реквізит на місці чи відкладену колонку. Назви — нові: стару назву
 * колонки може мати вже новий реквізит.
 */
export const unrealizedMove = (
  steps: readonly PlanStep[],
  move: GroupMove
): EngineDiagnostic[] =>
  unrealizedObjects(steps, {
    group: true,
    tables: move.tables.map((t) => ({ schema: t.schema, name: t.to })),
    columns: move.tables.flatMap((t) =>
      [...t.kept, ...t.deferred].map((c) => ({
        schema: t.schema,
        table: t.to,
        name: c.to,
      }))
    ),
  })

/**
 * Перехід групи й кроки 1–5 (спека промоції §5) з живої цілі. Порядок відмов:
 * дрейф таблиць групи, далі таблиці, яких перехід не бере, — і лише тоді
 * побудова: вона спирається на обидва факти.
 */
export async function readGroup(p: {
  reader: ApplyDatabase
  target: DbConnection
  group: GroupDescription
  verdict: Extract<DriftVerdict, { ok: true }>
  /** Каталог marker і знімок його моделі. */
  applied: CatalogModel
  before: Pick<PhysicalSnapshot, "tables">
  after: Pick<PhysicalSnapshot, "tables">
  live: CatalogModel
  /** Межа плану: таблиць поза нею перехід не міняє. */
  scope: EngineScope
  role: string
  parse: SqlParser
}): Promise<GroupStart> {
  const { group, live, parse } = p
  const tables = group.tables.map((t) => t.table)
  const drifted = groupDriftRefusal({
    verdict: p.verdict,
    tables,
    applied: p.applied,
    live,
    parse,
  })
  if (drifted !== undefined) return { ok: false, diagnostics: [drifted] }
  return p.reader.transaction(p.target, "rollback", async (tx) => {
    const descendants = await readDescendants(tx, tables)
    const unsupported = tables.flatMap((t): EngineDiagnostic[] => {
      const table = `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`
      const children = descendants.get(tableKey(t.schema, t.name))
      if (children !== undefined)
        return [
          applyDiagnostic("plan.promotion-unsupported", "error", {
            reason: "descendants",
            table,
            children: children.join(", "),
          }),
        ]
      const key = live.tables.find(
        (l) => l.schema === t.schema && l.name === t.name
      )?.primaryKey
      return key === undefined
        ? [
            applyDiagnostic("plan.promotion-unsupported", "error", {
              reason: "primaryKey",
              table,
            }),
          ]
        : []
    })
    if (unsupported.length > 0) return { ok: false, diagnostics: unsupported }
    const { columns, rules, parts } = await withLocalSettings(
      tx,
      DATA_SETTINGS,
      async () => ({
        columns: await readLiveColumns(tx, tables),
        rules: await readGroupRules(tx, tables),
        parts: await readTableParts(tx, tables),
      })
    )
    const built = buildGroupMove({
      group,
      before: p.before,
      after: p.after,
      catalog: live,
      columns,
      parse,
    })
    if (!built.ok) return built
    const blocking = [
      ...blockingKeys(rules, built.move.tables, p.scope),
      ...domainArrays(columns),
    ]
    if (blocking.length > 0) return { ok: false, diagnostics: blocking }
    let move: GroupMove
    try {
      move = await withOwnTypes(tx, built.move)
    } catch (error) {
      if (!(error instanceof ApplyDbError)) throw error
      return {
        ok: false,
        diagnostics: [
          applyDiagnostic("apply.step-failed", "error", {
            step: "group values",
            sqlstate: error.sqlstate ?? "unknown",
            error: error.message,
          }),
        ],
      }
    }
    const steps = groupMoveSteps(rules, move)
    // Значення групи йдуть через тимчасові таблиці, а їхній запис спирається на
    // внутрішні тригери ключів — ті самі умови, що й у кроків даних
    if (steps.some((s) => s.data !== undefined)) {
      const session = await readWriteSession(tx)
      const refusals = [
        ...(session.role === "origin"
          ? []
          : [
              applyDiagnostic("plan.replication-role", "error", {
                value: session.role,
              }),
            ]),
        ...(session.temp
          ? []
          : [
              applyDiagnostic("plan.temp-privilege", "error", {
                role: quoteIdent(p.role),
              }),
            ]),
      ]
      if (refusals.length > 0) return { ok: false, diagnostics: refusals }
    }
    return {
      ok: true,
      move,
      rules,
      columns,
      parts,
      sequences: ownSequences(parts, p.applied),
      steps: steps.map((s, i) => ({ ...s, id: stepId(i) })),
    }
  })
}

/** Таблиці й колонки, які перехід зберіг, у нових назвах. */
export function unrealizedObjects(
  steps: readonly PlanStep[],
  kept: {
    tables: readonly { schema: string; name: string }[]
    columns: readonly { schema: string; table: string; name: string }[]
    /** Перехід групи: відмова каже про неї, а не про запис промоції. */
    group?: true
  }
): EngineDiagnostic[] {
  const objects = [
    ...kept.tables.map((t) => ({
      text: `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`,
      ref: { kind: "table", schema: t.schema, name: t.name },
    })),
    ...kept.columns.map((c) => ({
      text: `${quoteIdent(c.schema)}.${quoteIdent(c.table)}.${quoteIdent(c.name)}`,
      ref: { kind: "column", schema: c.schema, table: c.table, name: c.name },
    })),
  ]
  const hit = new Set<string>()
  for (const step of steps) {
    if (step.origin !== "engine") continue
    for (const r of objects) {
      const destroyed = step.destroyed.some((d) => sameRef(d, r.ref))
      // Лише структурні форми: рядкова ідентичність
      // двигуна в T2 не відтворюється. `DROP COLUMN` адаптер називає
      // вжитою саму таблицю: втрату тоді несе знята колонка, і її перевіряє
      // рядок колонки — інакше зняття вилученої колонки
      // (очікуване) назвало б нереалізованою перейменовану таблицю
      const lossy =
        step.dataLoss &&
        step.consumed.some((d) => sameRef(d, r.ref)) &&
        !(r.ref.kind === "table" && dropsColumnOf(step, r.ref))
      if (destroyed || lossy) hit.add(r.text)
    }
  }
  const lost = objects.map((r) => r.text).filter((t) => hit.has(t))
  return lost.length === 0
    ? []
    : [
        applyDiagnostic("plan.rename-not-realized", "error", {
          objects: lost.join(", "),
          ...(kept.group === true ? { group: "yes" } : {}),
        }),
      ]
}

/** Крок знімає колонку таблиці `table`. */
const dropsColumnOf = (step: PlanStep, table: EngineObjectRef): boolean =>
  step.destroyed.some(
    (d) =>
      d.kind === "column" && d.schema === table.schema && d.table === table.name
  )

export const sameRef = (a: EngineObjectRef, b: EngineObjectRef): boolean =>
  a.kind === b.kind &&
  a.schema === b.schema &&
  (a.table ?? "") === (b.table ?? "") &&
  a.name === b.name

/** Скільки об'єктів називає відмова; про решту вона каже числом. */
const NAMED_LIMIT = 20

const UNIT = "units."

const isGrant = (path: string): boolean =>
  path.startsWith(`${UNIT}grant:`) ||
  path.startsWith(`${UNIT}defaultPrivileges:`)

/**
 * Дрейф таблиць групи (спека промоції §7.2): перехід будується від marker, тож
 * таблиця групи мусить бути такою, якою її marker знає. Решту бази судить
 * звичайний гейт з дозволом `drift`. Різниця без жодного названого об'єкта може
 * бути й у таблиці групи — тож теж відмова.
 */
export function groupDriftRefusal(
  p: DriftSubject
): EngineDiagnostic | undefined {
  const { verdict } = p
  if (verdict.proven) return undefined
  if (unverified(verdict))
    return applyDiagnostic("plan.promotion-drift", "error", {
      cause: "unverified",
    })
  const { own, named } = differenceReader(p)
  const ours = verdict.differences.filter(own)
  if (ours.length === 0 && verdict.differences.length > 0) return undefined
  return applyDiagnostic("plan.promotion-drift", "error", {
    cause: "drift",
    ...named(ours),
    elsewhere: "no",
  })
}

type ProvenVerdict = Extract<DriftVerdict, { ok: true }>

/** Відбитки не порівняно, а моделі різниці не показали: рівності не доведено. */
export const unverified = (verdict: ProvenVerdict): boolean =>
  verdict.differences.length === 0 && verdict.drift?.reason !== "drift"

/** Чия відмінність і як її назвати у відмові — одне для обох форм переходу. */
export function differenceReader(p: {
  verdict: ProvenVerdict
  tables: readonly { schema: string; name: string }[]
  applied: CatalogModel | undefined
  live: CatalogModel
  parse: SqlParser
}) {
  const { verdict, parse } = p
  const units = new Map(
    [...(p.applied?.units ?? []), ...p.live.units].map((u) => [u.identity, u])
  )
  const statement = (path: string) => {
    const unit = path.startsWith(UNIT)
      ? units.get(path.slice(UNIT.length))
      : undefined
    if (unit === undefined) return undefined
    const [read] = readSqlUnits(
      [{ file: unit.identity, text: unit.sql, schema: "" }],
      parse,
      []
    ).units
    return { unit, read }
  }
  const own = (d: CatalogDifference): boolean => {
    const found = statement(d.path)
    // Типові привілеї схеми на `TABLES` діють і на таблиці одиниці в ній
    const schemas =
      found?.read === undefined
        ? []
        : defaultPrivilegeFacts([found.read])
            .filter((f) => f.objtype === "OBJECT_TABLE")
            .flatMap((f) => f.schemas)
    return p.tables.some(({ schema, name }) => {
      const table = `tables.${schema}.${name}`
      if (d.path === table || d.path.startsWith(`${table}.`)) return true
      if (found === undefined) return false
      const { unit } = found
      return (
        schemas.includes(schema) ||
        (unit.class === "replicaIdentity" &&
          unit.schema === schema &&
          unit.name === name) ||
        unitTargets(unit, parse).some(
          (t) => t.kind === "table" && t.schema === schema && t.object === name
        )
      )
    })
  }
  const rolesOf = (paths: readonly string[]) =>
    new Set(
      paths.filter(isGrant).flatMap((path) => {
        const tree = statement(path)?.read?.tree as
          | {
              GrantStmt?: { grantees?: Node[] }
              AlterDefaultPrivilegesStmt?: { action?: { grantees?: Node[] } }
            }
          | undefined
        return granteeNames(
          (tree?.GrantStmt ?? tree?.AlterDefaultPrivilegesStmt?.action)
            ?.grantees
        ).map((role) => (role === PUBLIC ? role : quoteIdent(role)))
      })
    )
  const named = (differences: readonly CatalogDifference[]) => {
    const paths = differences.map((d) => d.path)
    const ordered = [
      ...paths.filter(isGrant),
      ...paths.filter((path) => !isGrant(path)),
    ]
    return {
      sections: (verdict.drift?.sections ?? []).join(", "),
      objects: ordered.slice(0, NAMED_LIMIT).join(", "),
      omitted: Math.max(0, ordered.length - NAMED_LIMIT),
      roles: [...rolesOf(paths)].sort().join(", "),
    }
  }
  return { own, named }
}

/** Що судить дрейф: вердикт, таблиці й обидва каталоги. */
export interface DriftSubject {
  verdict: Extract<DriftVerdict, { ok: true }>
  /** Таблиці одиниці в старих іменах. */
  tables: readonly { schema: string; name: string }[]
  /** Застосований каталог і каталог цілі: з них — ролі й цілі одиниць. */
  applied: CatalogModel | undefined
  live: CatalogModel
  parse: SqlParser
}
