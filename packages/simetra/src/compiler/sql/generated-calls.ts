import { PLATFORM_SCHEMA, type SqlUnitClass } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { CallSite } from "./call-sites"
import { expressionCallDiagnostic } from "./expression-calls"
import { callableAsAttribute } from "./attribute-names"
import { qualifiedName } from "./identity"
import type { SqlUnit } from "./units"

/** Класи згенерованих функцій; обгортка запиту рухів має свій. */
const FUNCTIONS: ReadonlySet<SqlUnitClass> = new Set([
  "function",
  "movementQuery",
])

/**
 * Запис `x.f`, яким Postgres кличе згенеровану функцію
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»): вирок і
 * діагностика ті самі, що для виклику `f(x)` у тому самому місці. Схеми запис
 * не має, а чи може функція бути викликом `x.f`, каже її підпис, тож суд іде
 * після генерації одиниць. `callable` — `qualifiedName` функцій, які SQL
 * застосунку кличе.
 */
export function checkGeneratedAttributes(
  sites: readonly CallSite[],
  units: readonly SqlUnit[],
  callable: ReadonlySet<string>
): Diagnostic[] {
  const refused = new Map<string, Set<SqlUnit>>()
  for (const unit of units) {
    if (
      unit.generator === undefined ||
      !FUNCTIONS.has(unit.class) ||
      callable.has(qualifiedName(unit.schema, unit.name)) ||
      !callableAsAttribute(unit)
    )
      continue
    refused.set(unit.name, (refused.get(unit.name) ?? new Set()).add(unit))
  }
  return sites.flatMap((site) => {
    const found = new Map(
      site.calls.flatMap((call) =>
        call.form === "attribute"
          ? [...(refused.get(call.name) ?? [])].map(
              (unit) => [qualifiedName(unit.schema, unit.name), unit] as const
            )
          : []
      )
    )
    return [...found].map(([name, unit]) =>
      site.kind === "table" && unit.schema !== PLATFORM_SCHEMA
        ? expressionCallDiagnostic(
            { call: name, attribute: unit.name },
            site.file,
            site.pointer,
            site.unit
          )
        : diagnostic("sql.platform-function-call", site.file, site.pointer, {
            unit: site.unit,
            function: name,
            attribute: unit.name,
            ...(site.line === undefined ? {} : { line: site.line }),
          })
    )
  })
}
