import type { Project, SqlUnitClass } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { CallSite } from "./call-sites"
import { callableAsAttribute } from "./attribute-names"
import { qualifiedName } from "./identity"
import type { PolicyFunctions } from "./policy-functions"
import {
  platformSetFunctions,
  setCallDiagnostic,
  type PlatformSet,
} from "./scope-set-calls"
import type { VerbatimUnit } from "./units"

/*
 * Хто кличе функції, доступ до яких обмежено (спека декларацій функцій §5.8,
 * ADR-0194). Закрита схема захищає свої функції лише від запиту, який мусить
 * назвати ім'я. Подання, тригер чи функція, що вже розв'язали ім'я, виконали б
 * їх для ролі, яка схеми не бачить, тож закриту функцію кличуть лише дослівні
 * політики й функції її схеми. Функцію множини скоупу чи значень виміру кличе
 * лише платформа: прямий виклик читав би множину повз закріплення скоупу й
 * знімок актора, а definer-функцію з ним не зупинив би й відкликаний `EXECUTE`.
 */

/** Класи одиниць, що ділять простір `pg_proc`. */
const ROUTINES: ReadonlySet<SqlUnitClass> = new Set([
  "function",
  "procedure",
  "aggregate",
])

/** Функція з обмеженими викликачами: рядок таблиці «функція → хто кличе». */
interface Callee {
  unit: VerbatimUnit
  /** Чия множина; без неї функція — закрита чи функція політики. */
  set?: PlatformSet
  /** Блок рухів і вираз таблиці — не одиниці: їм не дозволено нічого. */
  allows: (caller: VerbatimUnit | undefined) => boolean
}

/** Заборонений виклик, знайдений у деревах. */
interface Call {
  callee: Callee
  /**
   * Чим іще міг бути збіг за голим іменем: вбудованою функцією чи колонкою
   * (запис `x.f`). Підказка називає вихід для хибного збігу.
   */
  bare?: "builtin" | "attribute"
}

export interface FunctionCallersInput {
  units: readonly VerbatimUnit[]
  project: Project
  policies: PolicyFunctions
  sites: readonly CallSite[]
}

/**
 * `sql.closed-function-call`, `sql.scope-set-direct-call` і
 * `sql.dimension-values-direct-call`: одна діагностика на пару «хто кличе —
 * кого кличуть».
 *
 * Закриті — кожна функція закритої схеми й кожна функція політики, також
 * відхилена й у відкритій схемі: інакше автор спершу переносив би її, а тоді
 * діставав другу хвилю помилок. Тому у відкритій схемі сусід, який сам не
 * функція політики, її не кличе: з нею він не переїде. Подання, тригер чи
 * процедура тієї самої схеми — не виняток: їх виконує роль, яка схеми не бачить.
 * Функцію множини не кличе ніхто, також політика, сусід і вона сама.
 */
export function checkFunctionCallers(
  input: FunctionCallersInput
): Diagnostic[] {
  const { units, project, policies, sites } = input
  const sets = platformSetFunctions(project)
  const candidates = new Set(policies.candidates)
  const closed = (unit: VerbatimUnit) =>
    policies.closedSchemas.has(unit.schema) || candidates.has(unit)
  const byName = new Map<string, Callee[]>()
  for (const unit of units) {
    if (!ROUTINES.has(unit.class)) continue
    const set = sets.get(qualifiedName(unit.schema, unit.name))
    if (set === undefined && !closed(unit)) continue
    const callee: Callee =
      set !== undefined
        ? { unit, set, allows: () => false }
        : {
            unit,
            allows: (caller) =>
              caller?.class === "policy" ||
              (caller?.class === "function" &&
                caller.schema === unit.schema &&
                closed(caller)),
          }
    byName.set(unit.name, [...(byName.get(unit.name) ?? []), callee])
  }
  if (byName.size === 0) return []

  /** Кого місце кличе без дозволу. */
  const refused = (site: CallSite): Iterable<Call> => {
    const found = new Map<string, Call>()
    for (const call of site.calls) {
      const attribute = call.form === "attribute"
      const match = attribute
        ? "attribute"
        : call.builtin
          ? "builtin"
          : undefined
      for (const callee of byName.get(call.name) ?? []) {
        const { unit } = callee
        if (
          attribute
            ? !callableAsAttribute(unit)
            : call.schema !== undefined && unit.schema !== call.schema
        )
          continue
        if (callee.allows(site.caller)) continue
        const key = qualifiedName(unit.schema, unit.name)
        const bare = found.get(key)?.bare ?? match
        found.set(key, { callee, ...(bare === undefined ? {} : { bare }) })
      }
    }
    return found.values()
  }

  return sites.flatMap((site) =>
    [...refused(site)].map(({ callee, bare }) => {
      const { schema, name } = callee.unit
      const at = {
        schema,
        name,
        unit: site.unit,
        ...(bare === undefined ? {} : { bare }),
        ...(site.line === undefined ? {} : { line: site.line }),
      }
      return callee.set !== undefined
        ? setCallDiagnostic(callee.set, site.file, site.pointer, at)
        : diagnostic("sql.closed-function-call", site.file, site.pointer, {
            ...at,
            function: `${schema}.${name}`,
          })
    })
  )
}
