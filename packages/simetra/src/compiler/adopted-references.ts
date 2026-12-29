import {
  PLATFORM_ROLES,
  isObjectTable,
  quoteIdent,
  type ObjectTable,
  type PhysicalTable,
} from "simetra/model"
import type {
  CatalogCommandContract,
  CommandReference,
} from "./catalog-command/contracts"
import { qualified } from "./contracts"
import { compareStrings, diagnostic, type Diagnostic } from "./diagnostics"
import type { RenderedUnit } from "./mechanics-units"
import { PUBLIC } from "./sql/grant-facts"
import { qualifiedName } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import { policyOf } from "./sql/policy-functions"
import { generatedUnit, type SqlUnit, type VerbatimUnit } from "./sql/units"

/** Прийнята таблиця, на яку посилаються команди, і що ядро з неї читає. */
export interface AdoptedReferenceTarget {
  table: ObjectTable
  /** Колонки, які називає перевірка посилання (`referenceViolations`). */
  columns: string[]
  /** Колонки посилань (`<таблиця>.<колонка>`), відсортовані. */
  from: string[]
}

/** Контракт ядра об'єкта чи регістра; ТЧ має лише об'єкт. */
type Contracts = readonly (Pick<
  CatalogCommandContract,
  "table" | "references"
> &
  Partial<Pick<CatalogCommandContract, "tabularSections">>)[]

/**
 * Прийняті таблиці, видимість яких перевіряють ядра команд об'єкта й
 * запису регістра. Джерело — ті самі
 * контракти, з яких рендериться перевірка, тож грант і умова не розходяться.
 */
export function adoptedReferenceTargets(
  contracts: Contracts
): AdoptedReferenceTarget[] {
  const found = new Map<
    string,
    { table: ObjectTable; columns: Set<string>; from: Set<string> }
  >()
  const collect = (
    source: ObjectTable,
    references: readonly CommandReference[]
  ) => {
    for (const reference of references)
      for (const { table, columns, column } of adoptedReads(reference)) {
        const key = qualifiedName(table.schema, table.name)
        const entry = found.get(key) ?? {
          table,
          columns: new Set<string>(),
          from: new Set<string>(),
        }
        for (const c of columns) entry.columns.add(c)
        entry.from.add(`${source.name}.${column}`)
        found.set(key, entry)
      }
  }
  for (const contract of contracts) {
    collect(contract.table, contract.references)
    for (const section of contract.tabularSections ?? [])
      collect(section.table, section.references)
  }
  return [...found]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([, { table, columns, from }]) => ({
      table,
      columns: [...columns].sort(compareStrings),
      from: [...from].sort(compareStrings),
    }))
}

/**
 * Ключ цілі й колонка скоупу там, де тенанта звіряє ядро, а не складений FK.
 * Вид скоупу цілі тут завжди той самий, що в рядка: інший без `crossScope` —
 * помилка `scope.cross-kind`. `choice` прийнятої цілі не має
 * (`choice.attribute-type`).
 */
function adoptedReads(
  reference: CommandReference
): { table: ObjectTable; columns: string[]; column: string }[] {
  const scope = (table: PhysicalTable, judged: boolean) =>
    judged && reference.crossScope !== true
      ? table.columns
          .filter((c) => c.origin.scopeKindId !== undefined)
          .map((c) => c.name)
      : []
  if (reference.form === "single")
    return reference.adopted === true && isObjectTable(reference.target)
      ? [
          {
            table: reference.target,
            columns: [
              reference.targetKey,
              ...scope(reference.target, !reference.scopeHeld),
            ],
            column: reference.column,
          },
        ]
      : []
  return reference.targets
    .filter((t) => t.adopted === true)
    .map((t) => ({
      table: t.table,
      columns: [t.key, ...scope(t.table, true)],
      column: reference.idColumn,
    }))
}

/**
 * The grant that lets a command check a reference to an adopted table. The
 * promotion classifier builds the same statement to tell it from a grant of
 * the application.
 */
export function adoptedReferenceGrant(
  table: Pick<PhysicalTable, "schema" | "name">,
  columns: readonly string[],
  parse: SqlParser
): RenderedUnit {
  return {
    ...generatedUnit(
      `GRANT SELECT (${columns.map(quoteIdent).join(", ")}) ON TABLE ${qualified(table)} TO ${quoteIdent(PLATFORM_ROLES.command)};`,
      table.schema,
      parse
    ),
    generator: "adoptedReference",
  }
}

/**
 * `SELECT` ролі команд на колонки, які читає перевірка посилання: потреба
 * випливає з `Ref`, роль — платформи, тож оголосити грант застосунок не може
 * (`docs/architecture/rights.md` «Посилання на прийняту таблицю»). `USAGE` на
 * схему додає `buildSchemaUsageUnits`. Тотожний дослівний грант перемагає, як
 * і там: оператор один.
 */
export function buildAdoptedReferenceUnits(
  targets: readonly AdoptedReferenceTarget[],
  units: readonly SqlUnit[],
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const verbatim = new Set(
    units.filter((u) => u.file !== undefined).map((u) => u.identity)
  )
  return targets
    .map(({ table, columns }): SqlUnit => ({
      ...adoptedReferenceGrant(table, columns, parse),
      ownerObjectId: table.origin.objectId,
      module,
    }))
    .filter((u) => !verbatim.has(u.identity) && !verbatim.has(`${u.identity}*`))
}

/**
 * RLS цілі увімкнено, а жодна дозвільна політика читання не стосується ролі
 * команд: рядків вона не бачить, тож кожне нове посилання відхиляється.
 * Вивести політику платформа не може: хто бачить рядок, вирішує застосунок.
 * Роль команд ні в яку іншу не входить (`docs/architecture/cluster-roles.md`),
 * тож політика стосується її лише за іменем чи через `PUBLIC`.
 */
export function checkAdoptedReferences(
  targets: readonly AdoptedReferenceTarget[],
  units: readonly VerbatimUnit[],
  fileOf: (objectId: string) => string
): Diagnostic[] {
  const readers = units.flatMap((unit) => {
    const policy = policyOf(unit)
    return policy !== undefined &&
      policy.tree.permissive === true &&
      ["all", "select"].includes(policy.tree.cmd_name ?? "all")
      ? [policy]
      : []
  })
  return targets.flatMap(({ table, from }) => {
    if (table.rowLevelSecurity === "off") return []
    const own = readers.filter(
      (p) => p.table.schema === table.schema && p.table.name === table.name
    )
    const seen = own.some((p) =>
      p.roles.some((r) => r === PUBLIC || r === PLATFORM_ROLES.command)
    )
    if (seen) return []
    return [
      diagnostic(
        "customTable.reference-unreadable",
        fileOf(table.origin.objectId),
        "/rowLevelSecurity",
        {
          table: qualifiedName(table.schema, table.name),
          references: from.join(", "),
          policies: own
            .map((p) => `${p.unit.name} (${p.unit.file ?? ""})`)
            .join(", "),
          create: `CREATE POLICY ${quoteIdent(`${table.name}_command_read`)} ON ${qualified(table)} FOR SELECT TO ${quoteIdent(PLATFORM_ROLES.command)} USING (<condition>);`,
        }
      ),
    ]
  })
}
