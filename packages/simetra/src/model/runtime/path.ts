import type { ErrorPathKind } from "./errors"
import type {
  CatalogEntry,
  CatalogEntryAttribute,
  CatalogEntryRegister,
} from "./catalog"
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
 *   членства; голову знімає вид;
 * - `record` — місце в операції `write` регістра: `filter.<реквізит>[.<j>]`,
 *   `records.<i>[.<реквізит>[.<j>]]`, `expected.<i>[.<реквізит>[.<j>]]` ↔ ті самі
 *   з колонкою. Єдиний вид, який шукає запис серед регістрів: решта шляхів
 *   регістра (читання й звіт) відносна джерела й лишається логічною.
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

/** Колонки запису чи руху: ними називає реквізити відмова над регістром. */
const registerFields = (register: CatalogEntryRegister): Field[] =>
  attributeFields((register.records ?? register.movements)?.columns ?? [])

function mapRecordPath(
  register: CatalogEntryRegister,
  path: string,
  direction: Direction
): string {
  const [head = "", ...tail] = path.split(".")
  // Набір, а не запис, реквізиту не називає: ім'я — одразу після `filter` чи
  // після індексу запису.
  const at =
    head === "filter"
      ? 0
      : (head === "records" || head === "expected") &&
          tail[0] !== undefined &&
          INDEX.test(tail[0])
        ? 1
        : undefined
  const name = at === undefined ? undefined : tail[at]
  if (at === undefined || name === undefined) return path
  tail[at] = mapField(registerFields(register), name, direction) ?? name
  return [head, ...tail].join(".")
}

function mapPath(
  index: CatalogIndex,
  objectId: string,
  kind: ErrorPathKind,
  path: string,
  direction: Direction
): string {
  if (kind === "record") {
    const register = index.registerById.get(objectId)
    return register === undefined
      ? path
      : mapRecordPath(register, path, direction)
  }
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
 * column; `record` maps the attribute by the entry of the register `objectId`;
 * `structural` passes unchanged. Unknown names pass unchanged, so a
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

const mapAttribute = (
  index: CatalogIndex,
  objectId: string,
  attribute: string,
  direction: Direction
): string => {
  const register = index.registerById.get(objectId)
  return register === undefined
    ? mapPath(index, objectId, "attribute", attribute, direction)
    : (mapField(registerFields(register), attribute, direction) ?? attribute)
}

/**
 * Maps one of the constraint `attributes` of an error of the object or
 * register `objectId` to its column, as {@link pathToWire} maps an
 * `attribute` path. An unknown name passes unchanged.
 */
// Окремо від шляху: `path` виду `attribute` над регістром — шлях читання, він
// лишається логічним, а `attributes` — реквізити самого регістра.
export function errorAttributeToWire(
  index: CatalogIndex,
  objectId: string,
  attribute: string
): string {
  return mapAttribute(index, objectId, attribute, "toWire")
}

/** The inverse of {@link errorAttributeToWire}. */
export function errorAttributeFromWire(
  index: CatalogIndex,
  objectId: string,
  attribute: string
): string {
  return mapAttribute(index, objectId, attribute, "fromWire")
}
