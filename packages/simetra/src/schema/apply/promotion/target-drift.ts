import {
  PUBLIC,
  defaultPrivilegeFacts,
  granteeNames,
  readSqlUnits,
  unitTargets,
  type Node,
  type SqlParser,
} from "simetra/compiler"
import {
  quoteIdent,
  type CatalogDifference,
  type CatalogModel,
} from "simetra/model"
import type { EngineDiagnostic } from "../../engine"
import { applyDiagnostic } from "../diagnostic"
import type { DriftVerdict } from "../drift"

/** Скільки об'єктів називає відмова; про решту вона каже числом. */
const NAMED_LIMIT = 20

const UNIT = "units."
const isGrant = (path: string): boolean =>
  path.startsWith(`${UNIT}grant:`) ||
  path.startsWith(`${UNIT}defaultPrivileges:`)

/**
 * Промоція застосовується лише до цілі, рівної застосованому стану (спека
 * промоції §8, ADR-0193). Хто пише прийняту таблицю, вирішує `promote` над
 * файлами, а `record.base` прив'язує той вердикт до стану marker, тож ціль поза
 * цим станом могла дістати письменника, якого ніхто не судив. Дозвіл `drift`
 * промоції не відкриває. `undefined` — ціль доведено рівною.
 *
 * Гранти й типові привілеї названо першими й з ролями: саме їх відкличе
 * застосування попереднього стану, до якого відсилає підказка.
 */
export function promotionDriftRefusal(p: {
  verdict: Extract<DriftVerdict, { ok: true }>
  /** Таблиці одиниці в старих іменах. */
  tables: readonly { schema: string; name: string }[]
  /** Застосований каталог і каталог цілі: з них — ролі й цілі одиниць. */
  applied: CatalogModel | undefined
  live: CatalogModel
  parse: SqlParser
  file: string
}): EngineDiagnostic | undefined {
  const { verdict, file } = p
  if (verdict.proven) return undefined
  if (unverified(verdict))
    return applyDiagnostic("plan.promotion-drift", "error", {
      file,
      cause: "unverified",
    })
  const { own, named } = differenceReader(p)
  return applyDiagnostic("plan.promotion-drift", "error", {
    file,
    cause: "drift",
    ...named(verdict.differences),
    // Секція відбитка без різниці моделі об'єкта не називає: і про належність
    // до одиниці тоді нічого не відомо
    elsewhere:
      verdict.differences.length > 0 && !verdict.differences.some(own)
        ? "yes"
        : "no",
  })
}

/**
 * Дрейф таблиць групи (спека промоції §7.2): перехід будується від marker, тож
 * таблиця групи мусить бути такою, якою її marker знає. Решту бази судить
 * звичайний гейт з дозволом `drift`. Різниця без жодного названого об'єкта може
 * бути й у таблиці групи — тож теж відмова.
 */
export function groupDriftRefusal(
  p: Omit<Parameters<typeof promotionDriftRefusal>[0], "file">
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
const unverified = (verdict: ProvenVerdict): boolean =>
  verdict.differences.length === 0 && verdict.drift?.reason !== "drift"

/** Чия відмінність і як її назвати у відмові — одне для обох форм переходу. */
function differenceReader(p: {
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
