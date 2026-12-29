import type { CompiledModel } from "../compile"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { PROJECT_FILE } from "../stages/files"

/**
 * Оголошення екрана, які схема приймає й перевіряє, а жоден екран ще не читає,
 * — з номером завдання, що їх намалює. Без попередження розробник шукав би
 * помилку в себе: значення дійсне, а на екрані нічого.
 *
 * Ключ — шлях у файлі; `[тип]` — елемент переліку з таким `type`, `children`
 * форми обходяться самі. Ключ, який екран почав читати, звідси виходить; новий
 * ключ схеми без рішення ловить `test/interface-key-decision.test.ts`.
 */
export const NOT_SHOWN_YET: Readonly<Record<string, number>> = {
  "presentation.form.customizable": 481,
  "presentation.form.elements.visibleWhen": 1759,
  "presentation.form.elements.pinned": 481,
  "presentation.form.elements.movable": 481,
  "presentation.form.elements.collapsible": 481,
  "presentation.form.elements.editor": 490,
  "presentation.form.elements[slot]": 490,
  "presentation.form.elements[component]": 490,
  "presentation.list.groupBy": 481,
  "presentation.list.filterFields": 481,
  "presentation.list.views": 481,
  "presentation.list.variants": 481,
  "presentation.commands": 490,
  "presentation.contributions": 490,
  icon: 490,
  "items[command]": 490,
  "items[page]": 490,
  "interface.handlers": 490,
  "interface.listViews": 490,
  "interface.pages": 490,
}
/** Вид, об'єкти якого цілком чекають екрана. */
export const KIND_NOT_SHOWN_YET = { kind: "InterfaceComponent", issue: 490 }

/**
 * Типові значення схеми: у розібраних даних вони не відрізняються від
 * написаних, а попереджати про те, чого автор не писав, не можна.
 */
const DEFAULTS: Readonly<Record<string, unknown>> = {
  customizable: true,
  movable: true,
}

/** Перше місце, де `value` має непорожнє значення за шляхом `steps`. */
function firstAt(
  value: unknown,
  steps: readonly string[],
  at: string
): string | undefined {
  const [step, ...rest] = steps
  if (step === undefined)
    return Array.isArray(value) && value.length === 0 ? undefined : at
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = firstAt(item, steps, `${at}/${index}`)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  const found = step.startsWith("[")
    ? step === `[${String(record.type)}]`
      ? at
      : undefined
    : record[step] === undefined || record[step] === DEFAULTS[step]
      ? undefined
      : firstAt(record[step], rest, `${at}/${step}`)
  return found ?? firstAt(record.children, steps, `${at}/children`)
}

/** Одне попередження на ключ файлу, вказівник — перше його місце. */
export function notShownDiagnostics(model: CompiledModel): Diagnostic[] {
  const inFile = (file: string, data: unknown, owner: Record<string, string>) =>
    Object.entries(NOT_SHOWN_YET).flatMap(([key, issue]) => {
      const steps = key.replace("[", ".[").split(".")
      const at = firstAt(data, steps, "")
      return at === undefined
        ? []
        : [
            diagnostic("interface.not-shown-yet", file, at, {
              ...owner,
              key,
              issue,
            }),
          ]
    })
  return [
    ...inFile(PROJECT_FILE, model.project, {}),
    ...model.objects.flatMap(({ kind, name, file, data }) =>
      kind === KIND_NOT_SHOWN_YET.kind
        ? [
            diagnostic("interface.not-shown-yet", file, "", {
              kind,
              name,
              issue: KIND_NOT_SHOWN_YET.issue,
            }),
          ]
        : inFile(file, data, { kind, name })
    ),
  ]
}
