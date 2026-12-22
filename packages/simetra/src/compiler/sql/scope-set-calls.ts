import type { Project } from "simetra/model"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { VERBATIM_SCOPE_SET_FUNCTION } from "../platform/names"
import { call, uuidLiteral } from "../rights/functions"
import type { ReferencedName } from "./dependencies"

/*
 * Прямий виклик дослівної функції множини виду скоупу
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»;
 * Р-F1-10): закріплення скоупу й знімок актора звужують лише обгортку
 * `simetra.rights_scope_set`, тож SQL застосунку, що кличе функцію проєкту
 * напряму, читав би незакріплену множину посеред команди агента. Один предикат
 * для трьох суддів викликів: голів (`Walk.call`), одиниць-виразів
 * (`expressionCallProblem`) і решти тіл (`checkScopeSetCalls`). Досяжне агентом
 * (#725) — замикання обходу `Walk` від голів і ядер команд: там помилка без
 * винятку боргу, поза ним борг — попередження.
 */

/** Дослівні функції множини видів: `схема.ім'я` → id виду. */
export type ScopeSetFunctions = ReadonlyMap<string, string>

export function verbatimScopeSetFunctions(
  project: Pick<Project, "scopeKinds" | "defaultSchema">
): ScopeSetFunctions {
  return new Map(
    project.scopeKinds.flatMap((kind) =>
      typeof kind.setFunction === "string"
        ? []
        : [
            [
              `${kind.setFunction.schema ?? project.defaultSchema}.${kind.setFunction.name}`,
              // Вид без id (його дає `fix`) прямого виклику теж не дозволяє.
              kind.id ?? "",
            ] as const,
          ]
    )
  )
}

/**
 * Id виду, чию дослівну функцію множини кличе виклик напряму, чи
 * `undefined`. Некваліфікований виклик тут не судиться: у тілі з порожнім
 * `search_path` він розв'язується лише в `pg_catalog`, а без нього — уже
 * помилка переліку тіла, голови чи виразу.
 */
export function directScopeSetCall(
  ref: ReferencedName,
  sets: ScopeSetFunctions
): string | undefined {
  return ref.schema === undefined
    ? undefined
    : sets.get(`${ref.schema}.${ref.name}`)
}

/**
 * `sql.scope-set-direct-call`, а для одиниці боргу (`debt`, те саме
 * `debtPredicate`, що рахує ратчет) — попередження `sql.debt-scope-set-call`:
 * виняток боргу лише поза досяжним агентом (#725), а в замиканні `Walk`
 * той самий виклик — помилка з ланцюжком. Підказка називає виклик обгортки тим самим текстом, що й
 * межа тенанта (`scopeSetCall`).
 */
export function scopeSetCallDiagnostic(
  file: string,
  pointer: string,
  params: { unit: string; call: string; kind: string; line?: number },
  debt = false
): Diagnostic {
  const code = debt ? "sql.debt-scope-set-call" : "sql.scope-set-direct-call"
  return diagnostic(code, file, pointer, {
    ...params,
    wrapper: call(VERBATIM_SCOPE_SET_FUNCTION, [uuidLiteral(params.kind)]),
  })
}
