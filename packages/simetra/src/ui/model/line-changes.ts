import {
  attributeDefaults,
  plainCopy,
  sectionLineFields,
  type CatalogEntry,
  type CatalogEntrySection,
} from "simetra/model"
import type { DraftLine, LineEdit } from "./draft"
import type { FormChange, FormLineChange } from "./form-controller"
import type { Line } from "./lines"

// Правила зміни рядка — одні для нового запису й для наявного рядка.

/** Реквізити рядка, які пише вставка: ключ рядка дає форма. */
const lineAttributes = (section: CatalogEntrySection): ReadonlySet<string> =>
  new Set(
    sectionLineFields(section)
      .map((f) => f.name)
      .filter((name) => name !== section.keyName)
  )

/** Значення нового рядка; `undefined` — серед даних є поле, якого запис не бере. */
function newLineValues(
  section: CatalogEntrySection,
  key: string,
  given: Line = {}
): Line | undefined {
  const taken = lineAttributes(section)
  const entries = Object.entries(given)
  if (entries.some(([name]) => !taken.has(name))) return undefined
  return {
    [section.keyName]: key,
    // Без типових їх поставила б база, і після втраченої відповіді рядок
    // хибно різнився б від серверного.
    ...attributeDefaults(section.attributes.filter((a) => taken.has(a.name))),
    ...Object.fromEntries(
      entries
        .filter(([, value]) => value !== undefined)
        // Значення без копії лишається як дане: його відхилить запис.
        .map(([name, value]) => [name, (plainCopy(value) ?? { value }).value])
    ),
  }
}

/** The edit a change makes over `lines`, or why it is not taken. */
export function lineEdit(
  section: CatalogEntrySection,
  edit: FormLineChange,
  lines: readonly DraftLine[]
): LineEdit | "fixed" | "stale-row" {
  if (edit.type === "cell") {
    if (!lineAttributes(section).has(edit.attribute)) return "fixed"
    if (!lines.some((line) => line.key === edit.rowId)) return "stale-row"
    // `undefined` у рядку — значення, невідоме каталогу: запис його не несе, тож
    // введене зникло б мовчки. Шапці в такому відмовляє кодек запису.
    if (edit.value === undefined && edit.error === undefined)
      return {
        ...edit,
        error: {
          code: "command.invalid",
          path: edit.attribute,
          pathKind: "attribute",
        },
      }
  }
  if (edit.type !== "add") return edit
  // Ключ — на все життя рядка: повтор збереження шле той самий.
  const key = crypto.randomUUID()
  const values = newLineValues(section, key, edit.values)
  return values === undefined ? "fixed" : { type: "add", line: { key, values } }
}

/**
 * The lines a write carries: only what the write takes and the line has. A
 * value this version of the application does not know is absent from the line,
 * and the server keeps a field it was not given.
 */
export const sentLines = (
  section: CatalogEntrySection,
  lines: readonly DraftLine[]
): Line[] => {
  const names = sectionLineFields(section).map(({ name }) => name)
  return lines.map(({ values }) =>
    Object.fromEntries(
      names
        .filter(
          (name) => Object.hasOwn(values, name) && values[name] !== undefined
        )
        .map((name) => [name, values[name]])
    )
  )
}

/** A line of a section the form does not have would be lost unseen. */
export function checkSections(
  { kind, name: object, tabularSections }: CatalogEntry,
  changes: readonly FormChange[]
) {
  const names = tabularSections.map(({ name }) => name)
  if (
    changes.every((c) => c.section === undefined || names.includes(c.section))
  )
    return
  throw new TypeError(
    `FormState.change: a change names a tabular section "${kind}.${object}" does not declare. ` +
      "A form edits only the sections of its object. " +
      `Pass one of ${names.join(", ") || "none (the object has no sections)"} as section. (ui.form-section-unknown)`
  )
}
