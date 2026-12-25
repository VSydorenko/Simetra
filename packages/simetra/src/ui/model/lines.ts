import {
  UUID_TEXT,
  sameFieldValue,
  sectionLineFields,
  type CatalogEntrySection,
} from "simetra/model"

/*
 * Порівняння рядків табличної частини (спека чернетки ТЧ §5.2 «Порівняння
 * рядків»): введені проти серверних. Хибне «рівні» мовчки загубило б введене,
 * тож кожен сумнів — «різні».
 */

/** A line of a tabular section by logical names, with the line key. */
export type Line = Readonly<Record<string, unknown>>

/** One attribute that differs in a line; a missing value is `null`. */
export interface LineFieldChange {
  readonly name: string
  readonly entered: unknown
  readonly server: unknown
}

/** A line both sides have, with the attributes that differ. */
export interface LineChange {
  readonly entered: Line
  readonly server: Line
  readonly fields: readonly LineFieldChange[]
}

/** What differs between the entered and the server lines of one section. */
export interface LinesComparison {
  /** The same lines in the same order with equal values. */
  readonly equal: boolean
  /**
   * Lines without a pair on the server. A line whose key is missing, is not a
   * UUID or repeats on either side has no pair: it is in these two lists.
   */
  readonly enteredOnly: readonly Line[]
  /** Lines without a pair among the entered ones. */
  readonly serverOnly: readonly Line[]
  /** Every difference, also in the attributes the form does not show. */
  readonly changed: readonly LineChange[]
  /** The lines both sides have stand in another order. */
  readonly reordered: boolean
}

// Лише власне поле: ім'я реквізиту може збігтися з полем прототипу.
const valueOf = (line: Line, name: string): unknown =>
  Object.hasOwn(line, name) ? (line[name] ?? null) : null

/** Ключ рядка без регістру; `undefined` — рядка ключем не назвати. */
function keyOf(section: CatalogEntrySection, line: Line): string | undefined {
  const key = valueOf(line, section.keyName)
  return typeof key === "string" && UUID_TEXT.test(key)
    ? key.toLowerCase()
    : undefined
}

/** Рядки за ключем; рядок без ключа й кожен рядок повтореного ключа — поза мапою. */
function byKey(
  section: CatalogEntrySection,
  lines: readonly Line[]
): Map<string, Line> {
  const found = new Map<string, Line>()
  const repeated = new Set<string>()
  for (const line of lines) {
    const key = keyOf(section, line)
    if (key === undefined) continue
    if (found.has(key)) repeated.add(key)
    found.set(key, line)
  }
  for (const key of repeated) found.delete(key)
  return found
}

/**
 * Compares the entered lines of a tabular section with the server ones by the
 * line key: only the fields of `sectionLineFields`, each by `sameFieldValue`.
 * An absent section is an empty one.
 */
export function compareLines(
  section: CatalogEntrySection,
  entered: readonly Line[] = [],
  server: readonly Line[] = []
): LinesComparison {
  const written = new Set(sectionLineFields(section).map((f) => f.name))
  const attributes = section.attributes.filter((a) => written.has(a.name))
  const mine = byKey(section, entered)
  const theirs = byKey(section, server)
  const unpaired = (lines: readonly Line[]) =>
    lines.filter((line) => {
      const key = keyOf(section, line)
      return key === undefined || !mine.has(key) || !theirs.has(key)
    })
  const enteredOnly = unpaired(entered)
  const serverOnly = unpaired(server)

  const common = [...mine.keys()].filter((key) => theirs.has(key))
  const serverOrder = [...theirs.keys()].filter((key) => mine.has(key))
  const reordered = common.some((key, i) => key !== serverOrder[i])

  const changed = common.flatMap((key): LineChange[] => {
    const a = mine.get(key)!
    const b = theirs.get(key)!
    const fields = attributes.flatMap((attribute): LineFieldChange[] => {
      const { name } = attribute
      const x = valueOf(a, name)
      const y = valueOf(b, name)
      return sameFieldValue(attribute, x, y)
        ? []
        : [{ name, entered: x, server: y }]
    })
    return fields.length === 0 ? [] : [{ entered: a, server: b, fields }]
  })

  return {
    equal:
      enteredOnly.length === 0 &&
      serverOnly.length === 0 &&
      changed.length === 0 &&
      !reordered,
    enteredOnly,
    serverOnly,
    changed,
    reordered,
  }
}
