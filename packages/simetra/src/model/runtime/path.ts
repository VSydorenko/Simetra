import type { ErrorPathKind } from "./errors"
import type { CatalogEntry, CatalogEntryAttribute } from "./catalog"
import type { CatalogIndex } from "./mapping"

/**
 * `path` помилки між логічною формою і формою передачі
 * (`docs/architecture/data-read.md` «Дві форми»). Простір імен шляху задає
 * виробник помилки — `pathKind`; мапер рішення за рядком не вгадує, тож
 * зарезервованих імен немає. Сегменти — через крапку, сегмент лише з цифр —
 * індекс:
 *
 * - `structural` — голови конверта операції чи запиту читання й контейнери
 *   `values`, `expectedValues`, `creatorMember`: без змін, як би не
 *   називалися реквізити об'єкта, тож і на дроті шлях логічний;
 * - `attribute` — `<реквізит шапки | keyName | versionName>[.<i>]` ↔ колонка,
 *   `<ТЧ>[.<i>][.<реквізит | keyName ТЧ>[.<j>]]` ↔
 *   `<id ТЧ>[.<i>][.<колонка>[.<j>]]`;
 * - `expectedValues` — `expectedValues.<реквізит шапки>[.<i>]` ↔
 *   `expectedValues.<колонка>[.<i>]`; голову знімає вид, не рядок;
 * - `creatorMember` — `creatorMember.<реквізит | keyName>` записом довідника
 *   членства; голову знімає вид.
 *
 * Імена ТЧ і реквізитів — один простір імен об'єкта (`identity.name-duplicate`),
 * тож збіги всередині `attribute` однозначні. Пошук — лише перебором масивів
 * каталогу, тож `__proto__` чи `constructor` не збігаються ні з чим і лишаються
 * як є.
 */

/** Сегмент — індекс масиву: ні ім'я, ні колонка не складаються лише з цифр. */
const INDEX = /^\d+$/

const MEMBER = "creatorMember"
const EXPECTED = "expectedValues"

type Direction = "toWire" | "fromWire"

/** Одне ім'я ↔ одна колонка; пара — за колонкою id (`attributes` помилки). */
type Field = { name: string; column: string }

const attributeFields = (attributes: readonly CatalogEntryAttribute[]) =>
  attributes.map((a): Field => ({ name: a.name, column: a.column }))

function headerFields(entry: CatalogEntry): Field[] {
  return [
    { name: entry.keyName, column: entry.key },
    { name: entry.versionName, column: entry.versionColumn },
    ...attributeFields(entry.attributes),
  ]
}

function mapField(
  fields: readonly Field[],
  segment: string,
  direction: Direction
): string | undefined {
  return direction === "toWire"
    ? fields.find((f) => f.name === segment)?.column
    : fields.find((f) => f.column === segment)?.name
}

function mapPath(
  index: CatalogIndex,
  objectId: string,
  kind: ErrorPathKind,
  path: string,
  direction: Direction
): string {
  const entry = index.byId.get(objectId)
  if (entry === undefined || kind === "structural") return path
  const [head = "", ...rest] = path.split(".")
  const toWire = direction === "toWire"

  if (kind === "creatorMember") {
    // Голову знімає вид: шлях іншої форми не належить цьому простору.
    if (head !== MEMBER) return path
    const membership =
      entry.creatorMembership === undefined
        ? undefined
        : index.byId.get(entry.creatorMembership)
    const [name, ...tail] = rest
    if (membership === undefined || name === undefined) return path
    const mapped = mapField(headerFields(membership), name, direction) ?? name
    return [MEMBER, mapped, ...tail].join(".")
  }

  // База CAS за полями — ті самі реквізити шапки, що й `values`.
  if (kind === "expectedValues") {
    if (head !== EXPECTED) return path
    const [name, ...tail] = rest
    if (name === undefined) return path
    const field = mapField(attributeFields(entry.attributes), name, direction)
    return [EXPECTED, field ?? name, ...tail].join(".")
  }

  const section = entry.tabularSections.find((s) =>
    toWire ? s.name === head : s.id === head
  )
  if (section !== undefined) {
    const fields: Field[] = [
      { name: section.keyName, column: section.key },
      ...attributeFields(section.attributes),
    ]
    // Ім'я — одразу після ТЧ (`tablesOf` помилок) чи після індексу рядка.
    const at = rest[0] !== undefined && INDEX.test(rest[0]) ? 1 : 0
    const tail = [...rest]
    const name = tail[at]
    if (name !== undefined) {
      tail[at] = mapField(fields, name, direction) ?? name
    }
    return [toWire ? section.id : section.name, ...tail].join(".")
  }

  const mapped = mapField(headerFields(entry), head, direction)
  if (mapped !== undefined) return [mapped, ...rest].join(".")
  return path
}

/**
 * Maps a logical error path of the object `objectId` to its wire form by its
 * `kind`: `attribute` sections become section ids, attributes, the key and
 * the version become physical columns; `creatorMember.<name>` maps through the
 * membership catalog; `expectedValues.<name>` maps the attribute to its
 * column; `structural` passes unchanged. Unknown names pass unchanged, so a
 * path is never lost.
 */
export function pathToWire(
  index: CatalogIndex,
  objectId: string,
  kind: ErrorPathKind,
  path: string
): string {
  return mapPath(index, objectId, kind, path, "toWire")
}

/** The inverse of {@link pathToWire}. */
export function pathFromWire(
  index: CatalogIndex,
  objectId: string,
  kind: ErrorPathKind,
  path: string
): string {
  return mapPath(index, objectId, kind, path, "fromWire")
}
