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

/**
 * One attribute that differs in a line. A value missing from the entered line
 * is `null`. A value missing from the server line is not: the client dropped a
 * value its catalog does not know (a new enumeration value or pair target), so
 * there is no `server`, and `serverUnknown` says so. Reloading the page, which
 * brings the new catalog, fixes it.
 */
export type LineFieldChange = {
  readonly name: string
  readonly entered: unknown
} & (
  | { readonly server: unknown; readonly serverUnknown?: undefined }
  | { readonly server?: undefined; readonly serverUnknown: true }
)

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

/** Значення поля; `undefined` — рядок його не несе чи каталог його не знає. */
// Лише власне поле: ім'я реквізиту може збігтися з полем прототипу.
const valueOf = (line: Line, name: string): unknown =>
  Object.hasOwn(line, name) ? line[name] : undefined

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

/** The lines of the server in the order of their numbers: the shown order. */
export const linesInOrder = <T extends { readonly values: Line }>(
  section: CatalogEntrySection,
  lines: readonly T[] = []
): readonly T[] =>
  [...lines].sort(
    (a, b) =>
      Number(a.values[section.lineNumberName]) -
      Number(b.values[section.lineNumberName])
  )

/**
 * Compares the entered lines of a tabular section with the server ones by the
 * line key: only the fields of `sectionLineFields`, each by `sameFieldValue`.
 * An absent section is an empty one. The sides are not interchangeable: a field
 * missing from an entered line is `null`, one missing from a server line is
 * unknown and always differs.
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
      const x = valueOf(a, name) ?? null
      const y = valueOf(b, name)
      // Декодер дає `undefined` значенню, якого каталог клієнта не знає
      // (`wire.ts::decodeInto`); справжній NULL приходить як `null`.
      if (y === undefined) return [{ name, entered: x, serverUnknown: true }]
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

/** The names a write of a line carries, the key included. */
const writtenNames = (section: CatalogEntrySection): readonly string[] =>
  sectionLineFields(section).map(({ name }) => name)

/**
 * Whether nobody changed the lines between two reads of the server: those the
 * edit began from and those shown now. A value this version of the application
 * does not know is absent on either side, and then the answer is no: whether it
 * changed cannot be told.
 */
export function linesUntouched(
  section: CatalogEntrySection,
  base: readonly Line[],
  server: readonly Line[]
): boolean {
  const names = writtenNames(section)
  return (
    base.every((line) =>
      names.every((name) => valueOf(line, name) !== undefined)
    ) && compareLines(section, base, server).equal
  )
}

/**
 * Whether saving the entered lines over the server ones would lose a value this
 * version of the application does not know: it would be written over, or its
 * line, removed by someone else, would come back without it. `base` — the lines
 * the edit began from, when there were any.
 */
export function losesUnknown(
  section: CatalogEntrySection,
  { changed, enteredOnly }: LinesComparison,
  base: readonly Line[] = []
): boolean {
  const names = writtenNames(section)
  const began = byKey(section, base)
  return (
    changed.some(({ entered, fields }) =>
      fields.some(
        ({ name, serverUnknown }) =>
          serverUnknown === true && valueOf(entered, name) !== undefined
      )
    ) ||
    // Новий рядок людини має лише введене: пропуск у ньому — порожнє.
    enteredOnly.some((line) => {
      const key = keyOf(section, line)
      return (
        key !== undefined &&
        began.has(key) &&
        names.some((name) => valueOf(line, name) === undefined)
      )
    })
  )
}
