import { qualifiedName } from "./identity"
import type { Project } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { VERBATIM_SCOPE_SET_FUNCTION } from "../platform/names"
import { call, uuidLiteral } from "../rights/functions"

/*
 * Функції множини, які кличе лише платформа (спека декларацій функцій §5.8,
 * `docs/architecture/application-sql.md` «Виклики функцій платформи»):
 * закріплення скоупу й знімок актора звужують лише функції прав, тож SQL
 * застосунку, що кличе функцію проєкту напряму, читав би незвужену множину
 * посеред команди агента. Місця викликів судить збирач `checkFunctionCallers`.
 */

/** Чия це множина: виду скоупу (id) чи виміру доступу (ім'я). */
export type PlatformSet = { kind: string } | { dimension: string }

const nameOf = (
  { defaultSchema }: Pick<Project, "defaultSchema">,
  fn: { schema?: string; name: string }
) => qualifiedName(fn.schema ?? defaultSchema, fn.name)

/** Функції множини скоупу й значень виміру, названі в метаданих. */
export function platformSetFunctions(
  project: Pick<Project, "scopeKinds" | "accessDimensions" | "defaultSchema">
): ReadonlyMap<string, PlatformSet> {
  return new Map<string, PlatformSet>([
    ...project.accessDimensions.flatMap(({ name, values }) =>
      "function" in values
        ? [[nameOf(project, values.function), { dimension: name }] as const]
        : []
    ),
    ...project.scopeKinds.flatMap(({ id, setFunction }) =>
      typeof setFunction === "string"
        ? []
        : // Вид без id (його дає `fix`) прямого виклику теж не дозволяє.
          [[nameOf(project, setFunction), { kind: id ?? "" }] as const]
    ),
  ])
}

/**
 * Відмова прямого виклику. `schema` і `name` — ключ ремонту (§5.1); `wrapper`
 * — виклик обгортки тим самим текстом, що й межа тенанта (`scopeSetCall`).
 */
export function setCallDiagnostic(
  set: PlatformSet,
  file: string,
  pointer: string,
  site: {
    schema: string
    name: string
    unit: string
    bare?: string
    line?: number
  }
): Diagnostic {
  const params = { ...site, call: `${site.schema}.${site.name}` }
  return "kind" in set
    ? diagnostic("sql.scope-set-direct-call", file, pointer, {
        ...params,
        kind: set.kind,
        wrapper: call(VERBATIM_SCOPE_SET_FUNCTION, [uuidLiteral(set.kind)]),
      })
    : diagnostic("sql.dimension-values-direct-call", file, pointer, {
        ...params,
        dimension: set.dimension,
      })
}
