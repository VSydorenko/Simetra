import type { MetadataRef } from "../schemas/metadata-ref"
import {
  keyColumnAttribute,
  registerSource,
  type RegisterTableSource,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogEntrySection,
} from "./catalog"
import { reportRef, type CatalogEntryReport } from "./catalog-report"
import { LIMIT_REASONS } from "./errors"
import {
  cellFields,
  listField,
  type CellField,
  type FieldPlaces,
  type FieldUse,
} from "./field-path"
import type {
  WireChange,
  WireCommandError,
  WireWriteError,
  WireOperation,
  WireReadPart,
  WireReadQuery,
  WireReadResult,
  WireServerReadQuery,
} from "./envelope"
import type { CommandError, ErrorPathKind } from "./errors"
import type {
  CatalogInterfaceObject,
  InterfaceCatalog,
} from "./interface-catalog"
import type { Shortage } from "./module"
import type { Operation } from "./operation"
import type { Problem } from "./problem"
import {
  errorAttributeFromWire,
  errorAttributeToWire,
  pathFromWire,
  pathToWire,
} from "./path"
import type {
  Filter,
  FilterCondition,
  KnownMarker,
  ReadQueryPart,
  ReadQueryValue,
  ReadQuery,
  ServerReadQuery,
} from "./read"
import type { Change } from "./result"
import {
  INTEGER_TEXT,
  encodeItemValue,
  encodePair,
  encodeWrittenValue,
  isNonNegativeInteger,
  isPlainObject,
} from "./values"
import {
  WireDecodeError,
  WireEncodeError,
  decodeGroup,
  decodeKey,
  decodeRow,
  decodeValues,
  decodeCells,
  encodeCells,
  encodeColumns,
  encodeGroup,
  encodeRow,
  type LogicalRow,
  type WireRow,
} from "./wire"

/**
 * Мапінг «логічне ↔ фізичне» операції, помилки й набору змін
 * (`docs/architecture/data-read.md` «Дві форми»). Типізований над спільною
 * частиною запису, тож сервер мапить каталогом рантайму, а T4 — клієнтським,
 * тим самим кодом.
 *
 * Імена з даних не стають ключами напряму: вихід збирається через `Map` →
 * `Object.fromEntries`, а ім'я шукається перебором каталогу, тож `__proto__`
 * чи `constructor` — невідоме ім'я, а не зміна прототипу.
 *
 * На сервері `__proto__` у записах форми передачі сюди не доходить:
 * `z.record` Zod викидає цей ключ під час розбору конверта, тож мапінг і
 * звірка сумісності (`server/compatibility.ts`) бачать той самий розібраний
 * вхід — ключ ігнорується розбором в обох місцях.
 */

/**
 * Те спільне, що читач за UUID чи назвою бере і в об'єкта, і в регістра, щоб
 * не розгалужуватись «об'єкт, інакше регістр». Реквізитів і ключа немає, тож
 * там, де чекають {@link CatalogEntry}, запис не годиться за типом.
 */
interface CatalogTarget {
  readonly id: string
  readonly ref: MetadataRef
  /** `<kind>.<name>`. */
  readonly name: string
  readonly kindLabel: string
  readonly scopeKind: string | undefined
  readonly signal: boolean
  readonly publicRead: CatalogEntry["publicRead"]
  /** Контракт прав; у регістра — лише незалежного. */
  readonly rights: CatalogEntry["rights"]
  readonly section: "objects" | "registers"
  /** Хеш, який звіряє частина `version`. */
  readonly versionHash: string
}

/** A report as a refusal and the compatibility check need it. */
interface CatalogReport {
  readonly id: string
  readonly ref: MetadataRef
  readonly readHash: string
  /** The declaration that the paths of a request are followed by. */
  readonly entry: Pick<CatalogEntryReport, "id" | "sources" | "fields">
}

/**
 * Catalog entries by UUID and by `{ kind, name }`; registers (the `registers`
 * section) are indexed apart: only a read and the `write` operation look a
 * target up there, so no object path takes one by mistake. `targetById` and
 * `targetByName` cover
 * both sections.
 */
export interface CatalogIndex {
  readonly byId: ReadonlyMap<string, CatalogEntry>
  readonly byRef: ReadonlyMap<string, CatalogEntry>
  readonly registerById: ReadonlyMap<string, CatalogEntryRegister>
  readonly registerByRef: ReadonlyMap<string, CatalogEntryRegister>
  readonly targetById: ReadonlyMap<string, CatalogTarget>
  readonly targetByName: ReadonlyMap<string, CatalogTarget>
  /**
   * Reports, apart from the targets: a report is formed, never read or
   * written. The error mapping and the check of `readHash` take them.
   */
  readonly reportById: ReadonlyMap<string, CatalogReport>
  readonly reportByName: ReadonlyMap<string, CatalogReport>
  /** How the objects are shown, by the object id; empty without the section. */
  readonly presentationById: ReadonlyMap<string, CatalogInterfaceObject>
}

// Вид — закритий перелік без крапки, тож ключ однозначний.
const refKey = (ref: MetadataRef) => `${ref.kind}.${ref.name}`

/**
 * The logical scope field: the key of a scope kind root, the
 * attribute on the scope column otherwise; none without a scope column.
 */
export function scopeFieldOf(entry: CatalogEntry): string | undefined {
  if (entry.scopeColumn === undefined) return undefined
  if (entry.scopeColumn === entry.key) return entry.keyName
  return entry.attributes.find((a) => a.column === entry.scopeColumn)?.name
}

/**
 * Indexes catalog entries (runtime or client) and, when the catalog has the
 * section, its registers for the mapping functions; with `reports` a refusal
 * names a report. The screens also need the
 * `interface` section of the client catalog. Throws
 * `catalog.duplicate-target` when two of them share a UUID or a name.
 */
export function catalogIndex(
  objects: readonly CatalogEntry[],
  registers: readonly CatalogEntryRegister[] = [],
  presentation?: Pick<InterfaceCatalog, "objects">,
  reports: readonly CatalogEntryReport[] = []
): CatalogIndex {
  const targetById = new Map<string, CatalogTarget>()
  const targetByName = new Map<string, CatalogTarget>()
  const add = (
    entry: CatalogEntry | CatalogEntryRegister,
    own: Pick<
      CatalogTarget,
      | "scopeKind"
      | "signal"
      | "publicRead"
      | "rights"
      | "section"
      | "versionHash"
    >
  ) => {
    const { id, kind, name, kindLabel } = entry
    // Той самий об'єкт іде в кожну відмову споживачу: запис у нього зіпсував би
    // індекс.
    const ref = Object.freeze({ kind, name })
    const target = { id, ref, name: refKey(ref), kindLabel, ...own }
    const taken = targetById.get(id) ?? targetByName.get(target.name)
    if (taken !== undefined) {
      throw new Error(
        `catalog.duplicate-target: "${target.name}" (${id}) clashes with "${taken.name}" (${taken.id}). Every object and register has its own UUID and <kind>.<name>: give one of the entries another id or name.`
      )
    }
    targetById.set(id, target)
    targetByName.set(target.name, target)
  }
  for (const o of objects) {
    add(o, {
      scopeKind: o.scopeKindId,
      signal: o.signal,
      publicRead: o.publicRead,
      rights: o.rights,
      section: "objects",
      versionHash: o.kernelHash,
    })
  }
  for (const r of registers) {
    add(r, {
      scopeKind: r.scopeKind,
      signal: r.signal,
      publicRead: r.publicRead,
      rights: r.rights,
      section: "registers",
      versionHash: r.readHash,
    })
  }
  const reportEntries = reports.map((report): CatalogReport => ({
    id: report.id,
    // Заморожений з тієї самої причини, що й `ref` цілі.
    ref: Object.freeze(reportRef(report)),
    readHash: report.readHash,
    entry: report,
  }))
  return {
    targetById,
    targetByName,
    reportById: new Map(reportEntries.map((r) => [r.id, r])),
    reportByName: new Map(reportEntries.map((r) => [refKey(r.ref), r])),
    byId: new Map(objects.map((o) => [o.id, o])),
    byRef: new Map(objects.map((o) => [refKey(o), o])),
    registerById: new Map(registers.map((r) => [r.id, r])),
    registerByRef: new Map(registers.map((r) => [refKey(r), r])),
    presentationById: new Map(
      (presentation?.objects ?? []).map((o) => [o.id, o])
    ),
  }
}

/**
 * A name outside the catalog: `object` is the object's UUID (or the
 * request's identifier of an unknown object), `section` the section id,
 * `column` a physical and `name` a logical name.
 */
export interface MappedUnknown {
  object: string
  section?: string
  column?: string
  name?: string
}

/**
 * The outcome of a mapping: the mapped value, a name outside the catalog
 * (`unknown` — an input defect of T4 or, on the server after the
 * compatibility check, a server defect), or an input the mapping itself
 * refuses (`invalid`, with the logical path).
 */
export type Mapped<T> =
  | { ok: true; value: T }
  | { ok: false; unknown: MappedUnknown }
  | { ok: false; invalid: CommandError }

/** {@link Mapped} of a mapping that never meets `unknown`: the T4 direction. */
type ToWire<T> = Exclude<Mapped<T>, { unknown: MappedUnknown }>

type Refused = Exclude<Mapped<never>, { ok: true }>

/**
 * Відмова зсередини обходу: так перша відмова зупиняє весь обхід без
 * перевірок після кожного рівня. Назовні не виходить — її ловить `mapped`.
 */
class Refusal {
  constructor(readonly result: Refused) {}
}

const refuseUnknown = (unknown: MappedUnknown): never => {
  throw new Refusal({ ok: false, unknown })
}

const refuseInvalid = (
  path: string,
  pathKind: ErrorPathKind,
  reason?: string
): never => {
  throw new Refusal({
    ok: false,
    invalid: {
      ...{ code: "command.invalid", path, pathKind },
      ...(reason === undefined ? {} : { reason }),
    },
  })
}

function mapped<T>(run: () => T): Mapped<T> {
  try {
    return { ok: true, value: run() }
  } catch (error) {
    if (error instanceof Refusal) return error.result
    throw error
  }
}

const own = (record: Record<string, unknown>, key: string): boolean =>
  Object.hasOwn(record, key)

type Row = Record<string, unknown>

/** Поле без перекладу значення: ключ, версія, власник і номер рядка ТЧ. */
type Plain = { name: string; column: string }

/** Набір полів одного рівня: шапка, рядок ТЧ чи `creatorMember`. */
interface Level {
  plain: readonly Plain[]
  attributes: readonly CatalogEntryAttribute[]
  /** Логічний префікс шляху відмови `invalid`. */
  prefix: string
  /** Вид шляху реквізитів рівня: шапка й ТЧ — `attribute`, решта — свій. */
  pathKind: ErrorPathKind
  /**
   * Рівень несе значення для запису шапки: лише тут дата документа буває днем
   * без часу. База CAS і рядки ТЧ його не мають.
   */
  day?: true
  /** Де шукалося ім'я — для `unknown`. */
  where: { object: string; section?: string }
}

const headerPlain = (entry: CatalogEntry): Plain[] => [
  { name: entry.keyName, column: entry.key },
  { name: entry.versionName, column: entry.versionColumn },
]

const linePlain = (section: CatalogEntrySection): Plain[] => [
  { name: section.keyName, column: section.key },
  { name: section.parentName, column: section.parent },
  { name: section.lineNumberName, column: section.lineNumber },
]

const MEMBER = "creatorMember"

// ---------------------------------------------------------------- to wire

function levelToWire(
  level: Level,
  record: unknown,
  path: string,
  containerKind: ErrorPathKind
): Row {
  if (!isPlainObject(record)) return refuseInvalid(path, containerKind)
  const { plain, attributes, prefix, pathKind, day, where } = level
  // Спершу невідомі імена: це дефект T4, і він важливіший за значення.
  for (const key of Object.keys(record)) {
    if (
      !plain.some((f) => f.name === key) &&
      !attributes.some((a) => a.name === key)
    ) {
      refuseUnknown({ ...where, name: key })
    }
  }
  const out = new Map<string, unknown>()
  for (const field of plain) {
    if (own(record, field.name)) out.set(field.column, record[field.name])
  }
  for (const attribute of attributes) {
    // Відсутнє лишається відсутнім (В9): ядро лишає старе значення.
    if (!own(record, attribute.name)) continue
    const encoded = (day === true ? encodeWrittenValue : encodeItemValue)(
      attribute,
      record[attribute.name],
      `${prefix}${attribute.name}`,
      pathKind
    )
    if ("error" in encoded)
      throw new Refusal({ ok: false, invalid: encoded.error })
    if (attribute.pair !== undefined) {
      const columns = encoded.value as Row
      const { typeColumn } = attribute.pair
      out.set(typeColumn, columns[typeColumn])
      out.set(attribute.column, columns[attribute.column])
    } else {
      out.set(attribute.column, encoded.value)
    }
  }
  return Object.fromEntries(out)
}

function sectionsToWire(entry: CatalogEntry, sections: unknown): Row {
  if (!isPlainObject(sections))
    return refuseInvalid("tabularSections", "structural")
  const out = new Map<string, unknown>()
  for (const name of Object.keys(sections)) {
    const section = entry.tabularSections.find((s) => s.name === name)
    if (section === undefined) return refuseUnknown({ object: entry.id, name })
    const lines = sections[name]
    if (!Array.isArray(lines)) return refuseInvalid(name, "attribute")
    out.set(
      section.id,
      lines.map((line: unknown, i) =>
        levelToWire(
          {
            plain: linePlain(section),
            attributes: section.attributes,
            prefix: `${name}.${i}.`,
            pathKind: "attribute",
            where: { object: entry.id, section: section.id },
          },
          line,
          `${name}.${i}`,
          "attribute"
        )
      )
    )
  }
  return Object.fromEntries(out)
}

/** Довідник членства кореня з творцем; без нього `creatorMember` — відмова. */
function membershipOf(index: CatalogIndex, entry: CatalogEntry): CatalogEntry {
  if (entry.creatorMembership === undefined)
    return refuseInvalid(MEMBER, "structural")
  return (
    index.byId.get(entry.creatorMembership) ??
    refuseUnknown({ object: entry.creatorMembership })
  )
}

const memberLevel = (membership: CatalogEntry): Level => ({
  plain: headerPlain(membership),
  attributes: membership.attributes,
  prefix: `${MEMBER}.`,
  pathKind: "creatorMember",
  where: { object: membership.id },
})

/**
 * `filter`, `records` і `expected` операції `write` в обидва боки: напрям дає
 * `map`. Чи реквізит належить ключу, судить T3 — тут лише імена й кодування.
 * Без записів (регістр накопичення) цілі в операції немає.
 */
function registerWriteMap(
  register: CatalogEntryRegister | undefined,
  unknown: string,
  op: { filter: unknown; records: unknown; expected?: unknown },
  map: typeof levelToWire
): Row {
  if (register?.records === undefined) return refuseUnknown({ object: unknown })
  const { columns } = register.records
  const level = (record: unknown, path: string, containerKind: ErrorPathKind) =>
    map(
      {
        plain: [],
        attributes: columns,
        prefix: `${path}.`,
        pathKind: "record",
        where: { object: register.id },
      },
      record,
      path,
      containerKind
    )
  const set = (field: "records" | "expected") => {
    const records = op[field]
    if (!Array.isArray(records)) return refuseInvalid(field, "structural")
    return records.map((record: unknown, i) =>
      level(record, `${field}.${i}`, "record")
    )
  }
  return {
    filter: level(op.filter, "filter", "structural"),
    records: set("records"),
    ...(op.expected === undefined ? {} : { expected: set("expected") }),
  }
}

/**
 * Maps a logical operation to its wire form (T4): the object becomes its
 * UUID, names become physical columns and section ids, values go through
 * `encodeItemValue` (a pair becomes two columns, an enumeration its label); a
 * day without a time passes in `values` as it is ({@link encodeWrittenValue}).
 * A name outside the catalog is `unknown`; a value the codec
 * refuses is `invalid` with the logical path. A field absent from the input
 * stays absent. `write` looks its target up only among the registers, every
 * other action only among the objects.
 */
export function operationToWire(
  index: CatalogIndex,
  op: Operation
): Mapped<WireOperation> {
  return mapped(() => {
    if (op.action === "write") {
      const register = index.registerByRef.get(refKey(op.object))
      const set = registerWriteMap(register, refKey(op.object), op, levelToWire)
      return { ...op, object: register?.id, ...set } as WireOperation
    }
    const entry =
      index.byRef.get(refKey(op.object)) ??
      refuseUnknown({ object: refKey(op.object) })
    const out: Row = { ...op, object: entry.id }
    if ("values" in op && op.values !== undefined) {
      out.values = levelToWire(
        {
          plain: headerPlain(entry),
          attributes: entry.attributes,
          prefix: "",
          pathKind: "attribute",
          day: true,
          where: { object: entry.id },
        },
        op.values,
        "values",
        "structural"
      )
    }
    // Ключі бази й `values` однакові: префікс відрізняє відмову бази від
    // відмови нового значення того самого реквізиту.
    if ("expectedValues" in op && op.expectedValues !== undefined) {
      out.expectedValues = levelToWire(
        {
          plain: headerPlain(entry),
          attributes: entry.attributes,
          prefix: "expectedValues.",
          pathKind: "expectedValues",
          where: { object: entry.id },
        },
        op.expectedValues,
        "expectedValues",
        "structural"
      )
    }
    if ("tabularSections" in op && op.tabularSections !== undefined) {
      out.tabularSections = sectionsToWire(entry, op.tabularSections)
    }
    if ("creatorMember" in op && op.creatorMember !== undefined) {
      const membership = membershipOf(index, entry)
      out.creatorMember = levelToWire(
        memberLevel(membership),
        op.creatorMember,
        MEMBER,
        "structural"
      )
    }
    return out as WireOperation
  })
}

// -------------------------------------------------------------- from wire

/**
 * Мітка перерахування → логічне ім'я, суворо: невідома мітка (зокрема ім'я
 * замість мітки) — `invalid`, бо інакше `runtime.run` прийняв би ім'я, яке
 * клієнт помилково надіслав без перекладу.
 */
function enumFromWire(
  attribute: CatalogEntryAttribute,
  value: unknown,
  path: string,
  pathKind: ErrorPathKind
): unknown {
  const one = (item: unknown, at: string): unknown => {
    if (item === null) return null
    const name =
      typeof item === "string"
        ? attribute.enumValues?.find((v) => v.label === item)?.name
        : undefined
    return name ?? refuseInvalid(at, pathKind)
  }
  if (attribute.array !== true) return one(value, path)
  if (value === null) return null
  if (!Array.isArray(value)) return refuseInvalid(path, pathKind)
  return value.map((item: unknown, i) => one(item, `${path}.${i}`))
}

/** Пара з двох колонок → `{ type, id }`; id перевіряє вже `runtime.run`. */
function pairFromWire(
  attribute: CatalogEntryAttribute,
  record: Row,
  path: string,
  pathKind: ErrorPathKind
): unknown {
  const { typeColumn, targets } = attribute.pair!
  const label = record[typeColumn]
  const id = record[attribute.column]
  const both = own(record, typeColumn) && own(record, attribute.column)
  if (both && label === null && id === null) return null
  const target =
    both && typeof label === "string"
      ? targets.find((t) => t.label === label)
      : undefined
  if (target === undefined) return refuseInvalid(path, pathKind)
  return { type: `${target.object.kind}.${target.object.name}`, id }
}

function levelFromWire(
  level: Level,
  record: unknown,
  path: string,
  containerKind: ErrorPathKind
): Row {
  if (!isPlainObject(record)) return refuseInvalid(path, containerKind)
  const { plain, attributes, prefix, pathKind, where } = level
  for (const key of Object.keys(record)) {
    if (
      !plain.some((f) => f.column === key) &&
      !attributes.some((a) => a.column === key || a.pair?.typeColumn === key)
    ) {
      refuseUnknown({ ...where, column: key })
    }
  }
  const out = new Map<string, unknown>()
  for (const field of plain) {
    if (own(record, field.column)) out.set(field.name, record[field.column])
  }
  for (const attribute of attributes) {
    const at = `${prefix}${attribute.name}`
    if (attribute.pair !== undefined) {
      if (
        own(record, attribute.pair.typeColumn) ||
        own(record, attribute.column)
      ) {
        out.set(attribute.name, pairFromWire(attribute, record, at, pathKind))
      }
      continue
    }
    // Відсутнє лишається відсутнім (В9).
    if (!own(record, attribute.column)) continue
    const value = record[attribute.column]
    // Решту значень (`BigInt` текстом, `Numeric`, дати, `Json`, `Raw`)
    // перевіряє `runtime.run`: друга перевірка тут розійшлася б з нею.
    out.set(
      attribute.name,
      attribute.enumValues === undefined
        ? value
        : enumFromWire(attribute, value, at, pathKind)
    )
  }
  return Object.fromEntries(out)
}

function sectionsFromWire(entry: CatalogEntry, sections: unknown): Row {
  if (!isPlainObject(sections))
    return refuseInvalid("tabularSections", "structural")
  const out = new Map<string, unknown>()
  for (const id of Object.keys(sections)) {
    const section = entry.tabularSections.find((s) => s.id === id)
    if (section === undefined) {
      return refuseUnknown({ object: entry.id, section: id })
    }
    const lines = sections[id]
    if (!Array.isArray(lines)) return refuseInvalid(section.name, "attribute")
    out.set(
      section.name,
      lines.map((line: unknown, i) =>
        levelFromWire(
          {
            plain: linePlain(section),
            attributes: section.attributes,
            prefix: `${section.name}.${i}.`,
            pathKind: "attribute",
            where: { object: entry.id, section: section.id },
          },
          line,
          `${section.name}.${i}`,
          "attribute"
        )
      )
    )
  }
  return Object.fromEntries(out)
}

/**
 * Maps a wire operation to its logical form (server). An unknown object,
 * section id or physical column is `unknown`, never ignored. Enumeration
 * labels and pairs are translated strictly: an unknown label is `invalid`
 * with the logical path. Other values pass as they are, for `runtime.run`
 * to validate. A field absent from the input stays absent. `write` looks its
 * target up only among the registers, every other action only among the
 * objects. Never throws.
 */
export function operationFromWire(
  index: CatalogIndex,
  wire: WireOperation
): Mapped<Operation> {
  return mapped(() => {
    if (wire.action === "write") {
      const register = index.registerById.get(wire.object)
      const set = registerWriteMap(register, wire.object, wire, levelFromWire)
      return {
        ...wire,
        object: register && { kind: register.kind, name: register.name },
        ...set,
      } as Operation
    }
    const entry =
      index.byId.get(wire.object) ?? refuseUnknown({ object: wire.object })
    const out: Row = {
      ...wire,
      object: { kind: entry.kind, name: entry.name },
    }
    if ("values" in wire && wire.values !== undefined) {
      out.values = levelFromWire(
        {
          plain: headerPlain(entry),
          attributes: entry.attributes,
          prefix: "",
          pathKind: "attribute",
          where: { object: entry.id },
        },
        wire.values,
        "values",
        "structural"
      )
    }
    // Ключі бази й `values` однакові: префікс відрізняє відмову бази від
    // відмови нового значення того самого реквізиту.
    if ("expectedValues" in wire && wire.expectedValues !== undefined) {
      out.expectedValues = levelFromWire(
        {
          plain: headerPlain(entry),
          attributes: entry.attributes,
          prefix: "expectedValues.",
          pathKind: "expectedValues",
          where: { object: entry.id },
        },
        wire.expectedValues,
        "expectedValues",
        "structural"
      )
    }
    if ("tabularSections" in wire && wire.tabularSections !== undefined) {
      out.tabularSections = sectionsFromWire(entry, wire.tabularSections)
    }
    if ("creatorMember" in wire && wire.creatorMember !== undefined) {
      const membership = membershipOf(index, entry)
      out.creatorMember = levelFromWire(
        memberLevel(membership),
        wire.creatorMember,
        MEMBER,
        "structural"
      )
    }
    return out as Operation
  })
}

// ------------------------------------------------------- errors, changes

/**
 * An error in wire form as the mappers see it: the read form plus the fields
 * only a write has (`wireCommandErrorSchema` refuses them). The mappers translate
 * the paths of `problems` and keep the rest untouched.
 */
export type WireMappedError = WireCommandError &
  Partial<
    Pick<
      WireWriteError,
      "fate" | "operationIndex" | "problems" | "problemsTruncated"
    >
  >

/** Проблеми з перекладеними шляхами: місце в об'єкті відмови, як у `path`. */
const mapProblems = (
  problems: readonly Problem[],
  map: (kind: ErrorPathKind, path: string) => string
): Problem[] =>
  problems.map((problem) =>
    problem.path === undefined
      ? problem
      : { ...problem, path: map("attribute", problem.path) }
  )

/**
 * Maps a command error to its wire form: `object` becomes its UUID, `path`
 * maps through that object's entry by its `pathKind`, `attributes` map as
 * `attribute` paths (constraint attributes of the object, never prefixed), of a
 * register by its columns, and the `path` of every problem as an `attribute`
 * path. Without a known `object` all of them stay unchanged (the server sets
 * `object` on every error with any).
 */
export function errorToWire(
  index: CatalogIndex,
  error: CommandError
): WireMappedError {
  const { object, path, pathKind, attributes, shortage, problems, ...rest } =
    error
  // Місце несумісності моделі (`section`, `id`) лишається в процесі: відмова
  // старту не має рантайму й дротом не йде.
  delete rest.section
  delete rest.id
  // Шлях читання регістра відносний джерела, а імена колонок джерел збігаються
  // лише частково, тож він лишається логічним; мапиться лише шлях `record`.
  const entry =
    object === undefined ? undefined : index.targetByName.get(refKey(object))
  const map = (kind: ErrorPathKind, p: string) =>
    entry === undefined ? p : pathToWire(index, entry.id, kind, p)
  const constrained = (a: string) =>
    entry === undefined ? a : errorAttributeToWire(index, entry.id, a)
  // Шлях звіту — у запиті, а не в колонках: на дроті він той самий.
  const id =
    entry?.id ??
    (object === undefined
      ? undefined
      : index.reportByName.get(refKey(object))?.id)
  return {
    ...rest,
    ...(id === undefined ? {} : { object: id }),
    ...(path === undefined ? {} : { path: map(pathKind, path), pathKind }),
    ...(attributes === undefined
      ? {}
      : { attributes: attributes.map(constrained) }),
    ...(problems === undefined ? {} : { problems: mapProblems(problems, map) }),
    ...(shortage === undefined
      ? {}
      : { shortage: shortageToWire(index, shortage) }),
  }
}

/** The inverse of {@link errorToWire}. */
export function errorFromWire(
  index: CatalogIndex,
  error: WireMappedError
): CommandError {
  const { object, path, pathKind, attributes, shortage, problems, ...rest } =
    error
  const entry = object === undefined ? undefined : index.targetById.get(object)
  const map = (kind: ErrorPathKind, p: string) =>
    entry === undefined ? p : pathFromWire(index, entry.id, kind, p)
  const constrained = (a: string) =>
    entry === undefined ? a : errorAttributeFromWire(index, entry.id, a)
  const logical =
    shortage === undefined ? undefined : shortageFromWire(index, shortage)
  const ref =
    entry?.ref ??
    (object === undefined ? undefined : index.reportById.get(object)?.ref)
  const common = {
    ...rest,
    ...(logical === undefined ? {} : { shortage: logical }),
    ...(ref === undefined ? {} : { object: ref }),
    ...(attributes === undefined
      ? {}
      : { attributes: attributes.map(constrained) }),
    ...(problems === undefined ? {} : { problems: mapProblems(problems, map) }),
  }
  // Схема передачі гарантує пару `path` + `pathKind`; половина пари
  // відкидається, а не пропускається далі без виду.
  return path === undefined || pathKind === undefined
    ? common
    : { ...common, path: map(pathKind, path), pathKind }
}

/**
 * The key attributes of a register's `balance` virtual table: the columns a
 * `shortage` key names (`docs/architecture/posting.md` «Події й читання для
 * контролю»). A pair counts once, by its logical name. `undefined` when the
 * register has no `balance` table.
 */
export function shortageKeyAttributes<
  A extends CatalogEntryAttribute,
>(register: {
  readonly virtualTables: readonly {
    readonly kind: string
    readonly columns: readonly A[]
    readonly key: readonly string[]
  }[]
}): readonly A[] | undefined {
  const table = register.virtualTables.find((t) => t.kind === "balance")
  if (table === undefined) return undefined
  const keyed = new Set(
    table.key.map((column) => keyColumnAttribute(table.columns, column))
  )
  return table.columns.filter((c) => keyed.has(c))
}

type WireShortage = NonNullable<WireCommandError["shortage"]>

// Сервер: `ctx.reject` уже звірив `shortage` з каталогом (проведення «Події й
// читання для контролю»), тож невідомий регістр чи ресурс тут — дефект; виняток
// обробник віддає як `command.internal`, а не як відмову без місця нестачі.
function shortageToWire(index: CatalogIndex, shortage: Shortage): WireShortage {
  const register = index.registerByRef.get(refKey(shortage.register))
  const key =
    register === undefined ? undefined : shortageKeyAttributes(register)
  const resource = register?.fields.find(
    (f) => f.role === "resource" && f.name === shortage.resource
  )
  if (register === undefined || key === undefined || resource === undefined) {
    throw new WireEncodeError("shortage")
  }
  return {
    register: register.id,
    resource: resource.column,
    key: encodeColumns(key, shortage.key),
  }
}

// Клієнт: каталог може бути старшим за сервер. Частина, яку індекс не знає
// чи не декодує, випадає цілком — «все або нічого», як невідомий `object`:
// половина місця нестачі (регістр без ключа) нічого б не назвала.
function shortageFromWire(
  index: CatalogIndex,
  wire: WireShortage
): Shortage | undefined {
  const register = index.registerById.get(wire.register)
  const key =
    register === undefined ? undefined : shortageKeyAttributes(register)
  const resource = register?.fields.find(
    (f) => f.role === "resource" && f.column === wire.resource
  )
  if (register === undefined || key === undefined || resource === undefined) {
    return undefined
  }
  try {
    return {
      register: { kind: register.kind, name: register.name },
      resource: resource.name,
      key: decodeKey(key, wire.key),
    }
  } catch (error) {
    if (error instanceof WireDecodeError) return undefined
    throw error
  }
}

/** Maps the object of every change to its UUID; the rest is unchanged. */
export function changesToWire(
  index: CatalogIndex,
  changes: readonly Change[]
): Mapped<WireChange[]> {
  return mapped(() =>
    changes.map((change) => {
      const entry =
        index.byRef.get(refKey(change.object)) ??
        refuseUnknown({ object: refKey(change.object) })
      return { ...change, object: entry.id }
    })
  )
}

/** Maps the object UUID of every change to its reference. */
export function changesFromWire(
  index: CatalogIndex,
  changes: readonly WireChange[]
): Mapped<Change[]> {
  return mapped(() =>
    changes.map((change) => {
      const entry =
        index.byId.get(change.object) ??
        refuseUnknown({ object: change.object })
      return { ...change, object: { kind: entry.kind, name: entry.name } }
    })
  )
}

// ------------------------------------------------------------------ read

/** Колонка, яку запит читання може назвати: шапки чи ТЧ-цілі. */
interface ReadColumn {
  name: string
  column: string
  /** Реквізит каталогу; без нього — ключ, версія, власник чи номер рядка. */
  attribute?: CatalogEntryAttribute
  /**
   * Версія: логічна — `number`, у передачі — рядок цілого (читання даних
   * «Кодек»).
   */
  version?: true
}

/** Ціль імен запиту: шапка об'єкта чи ТЧ як ціль списку. */
interface ReadTarget {
  columns: readonly ReadColumn[]
  where: { object: string; section?: string }
  /**
   * Лише список, лічильник і значення за ключами: поза своїми колонками вони
   * називають поле через посилання.
   */
  paths?: {
    entry: CatalogEntry
    objects: readonly CatalogEntry[]
    use: FieldUse
  }
}

/**
 * Поле через посилання за ключем своєї форми: `logical` — імена через «.»,
 * `wire` — id через «/». `undefined` — цілі шляхи не дозволені чи такого поля
 * каталог не знає: це відмовляється як невідома колонка. Решту відмов шляху
 * (крок, тип, довжина) клієнт дістає такими, якими їх каже саме читання; власне
 * поле серед `values` — теж: воно є в самому рядку.
 */
function pathColumn(
  target: ReadTarget,
  key: string,
  form: "logical" | "wire",
  path: string
): ReadColumn | undefined {
  if (target.paths === undefined) return undefined
  const { entry, objects, use } = target.paths
  const field = listField(entry, key, form, objects, use)
  if ("attribute" in field) {
    const { name, column } = field.attribute
    return { name, column, attribute: field.attribute }
  }
  if ("own" in field || field.refused !== "unknown")
    refuseInvalid(path, "structural", LIMIT_REASONS.fieldPath)
  return undefined
}

const attributeColumns = (
  attributes: readonly CatalogEntryAttribute[]
): ReadColumn[] =>
  attributes.map((a) => ({ name: a.name, column: a.column, attribute: a }))

// Ті самі набори, що й мапи колонок фільтра T3 (`server/read.ts`): пара —
// одна колонка, її `column`; колонка мітки пари запитом не називається.
const objectTarget = (entry: CatalogEntry): ReadTarget => ({
  columns: [
    { name: entry.keyName, column: entry.key },
    { name: entry.versionName, column: entry.versionColumn, version: true },
    ...attributeColumns(entry.attributes),
  ],
  where: { object: entry.id },
})

const sectionTarget = (
  entry: CatalogEntry,
  section: CatalogEntrySection
): ReadTarget => ({
  columns: [...linePlain(section), ...attributeColumns(section.attributes)],
  where: { object: entry.id, section: section.id },
})

/** Напрям мапінгу запиту: що шукається, що виходить і як перекладається значення. */
interface ReadWay {
  /**
   * Ім'я поза каталогом; `path` — логічний шлях вузла. У бік передачі це
   * відмова входу з тим самим шляхом, що й у T3; назад — `unknown`.
   */
  missing(unknown: MappedUnknown, path: string): never
  entry(index: CatalogIndex, object: unknown, path: string): CatalogEntry
  object(entry: CatalogEntry): unknown
  register(index: CatalogIndex, register: unknown): CatalogEntryRegister
  registerOut(register: CatalogEntryRegister): unknown
  section(entry: CatalogEntry, key: string, path: string): CatalogEntrySection
  sectionOut(section: CatalogEntrySection): string
  column(target: ReadTarget, key: string, path: string): ReadColumn
  columnOut(column: ReadColumn): string
  /** Одне значення умови (елемент `in` — окремо); `null` сюди не доходить. */
  value(column: ReadColumn, value: unknown, path: string): unknown
}

const targetRef = (target: { object: MetadataRef }) =>
  `${target.object.kind}.${target.object.name}`

const toWire: ReadWay = {
  missing: (_, path) => refuseInvalid(path, "structural"),
  entry: (index, object, path) =>
    index.byRef.get(refKey(object as MetadataRef)) ??
    refuseInvalid(path, "structural"),
  object: (entry) => entry.id,
  register: (index, register) =>
    index.registerByRef.get(refKey(register as MetadataRef)) ??
    refuseInvalid("register", "structural"),
  registerOut: (register) => register.id,
  section: (entry, name, path) =>
    entry.tabularSections.find((s) => s.name === name) ??
    refuseInvalid(path, "structural"),
  sectionOut: (section) => section.id,
  column: (target, name, path) =>
    target.columns.find((c) => c.name === name) ??
    pathColumn(target, name, "logical", path) ??
    refuseInvalid(path, "structural"),
  columnOut: (column) => column.column,
  value: (column, value, path) => {
    const { attribute } = column
    if (column.version === true) {
      return Number.isSafeInteger(value)
        ? String(value)
        : refuseInvalid(path, "structural")
    }
    if (attribute?.pair !== undefined) {
      const pair = encodePair(attribute, value, path, "structural")
      if ("error" in pair) return refuseInvalid(path, "structural")
      return { type: pair.value.label, id: pair.value.id }
    }
    if (attribute?.enumValues !== undefined) {
      return (
        attribute.enumValues.find((v) => v.name === value)?.label ??
        refuseInvalid(path, "structural")
      )
    }
    // Решта — як є: значення перевіряє сервер тим самим кодуванням, що й
    // команду; `bigint` JSON не несе, тож — рядком цілого.
    return attribute?.type === "BigInt" && typeof value === "bigint"
      ? String(value)
      : value
  },
}

const fromWire: ReadWay = {
  missing: refuseUnknown,
  entry: (index, object) =>
    index.byId.get(object as string) ??
    refuseUnknown({ object: object as string }),
  object: (entry) => ({ kind: entry.kind, name: entry.name }),
  register: (index, register) =>
    index.registerById.get(register as string) ??
    refuseUnknown({ object: register as string }),
  registerOut: (register) => ({ kind: register.kind, name: register.name }),
  section: (entry, id) =>
    entry.tabularSections.find((s) => s.id === id) ??
    refuseUnknown({ object: entry.id, section: id }),
  sectionOut: (section) => section.name,
  column: (target, column, path) =>
    target.columns.find((c) => c.column === column) ??
    pathColumn(target, column, "wire", path) ??
    refuseUnknown({ ...target.where, column }),
  columnOut: (column) => column.name,
  // Переклад суворий, як в операції: невідома мітка, число замість рядка
  // версії чи пара не тієї форми — `invalid`, а не мовчазне значення, яке
  // T3 прочитав би інакше, ніж мав на увазі клієнт.
  value: (column, value, path) => {
    const { attribute } = column
    if (column.version === true) {
      const number =
        typeof value === "string" && INTEGER_TEXT.test(value)
          ? Number(value)
          : undefined
      return number !== undefined && Number.isSafeInteger(number)
        ? number
        : refuseInvalid(path, "structural")
    }
    if (attribute?.pair !== undefined) {
      if (
        !isPlainObject(value) ||
        Object.keys(value).length !== 2 ||
        !own(value, "type") ||
        !own(value, "id")
      ) {
        return refuseInvalid(path, "structural")
      }
      const target = attribute.pair.targets.find((t) => t.label === value.type)
      return target === undefined
        ? refuseInvalid(path, "structural")
        : { type: targetRef(target), id: value.id }
    }
    if (attribute?.enumValues !== undefined) {
      return (
        attribute.enumValues.find((v) => v.label === value)?.name ??
        refuseInvalid(path, "structural")
      )
    }
    return value
  },
}

function conditionMap(
  node: FilterCondition,
  target: ReadTarget,
  way: ReadWay,
  path: string
): FilterCondition {
  const column = way.column(target, node.attribute, `${path}.attribute`)
  const out: FilterCondition = { attribute: way.columnOut(column), op: node.op }
  if (node.value === undefined) return out
  const valuePath = `${path}.value`
  // `null` — як є: `eq null` відхиляє сервер підказкою `use-isNull`.
  const one = (value: unknown, at: string) =>
    value === null ? null : way.value(column, value, at)
  out.value =
    node.op === "in" && Array.isArray(node.value)
      ? node.value.map((item: unknown, i) => one(item, `${valuePath}.${i}`))
      : one(node.value, valuePath)
  return out
}

function filterMap(
  filter: Filter,
  target: ReadTarget,
  way: ReadWay,
  path: string
): Filter {
  if ("not" in filter) {
    return { not: filterMap(filter.not, target, way, `${path}.not`) }
  }
  if ("and" in filter) {
    return {
      and: filter.and.map((f, i) =>
        filterMap(f, target, way, `${path}.and.${i}`)
      ),
    }
  }
  if ("or" in filter) {
    return {
      or: filter.or.map((f, i) => filterMap(f, target, way, `${path}.or.${i}`)),
    }
  }
  return conditionMap(filter, target, way, path)
}

type QueryShape = Partial<{
  object: unknown
  tabularSection: string
  tabularSections: true | string[]
  where: Filter
  orderBy: { attribute: string }[]
  groupBy: { attribute: string }[]
  sum: string[]
  include: string[]
  values: string[]
}>

/** The `source` of a register read, as far as the mapping reads it. */
type SourceShape =
  | RegisterTableSource
  | { virtualTable: string; recorder?: { object: unknown; id: string } }

type RegisterShape = {
  register: unknown
  source: SourceShape
  where?: Filter
  orderBy?: { attribute: string }[]
  groupBy?: { attribute: string }[]
  sum?: string[]
}

/** Колонки джерела регістра; `undefined` — такого джерела в нього немає. */
function sourceColumns(
  register: CatalogEntryRegister,
  source: SourceShape
): readonly CatalogEntryAttribute[] | undefined {
  return registerSource(register, source)?.columns
}

/** Імена умов, порядку й груп мапляться за колонками цілі; решта — як є. */
function mapConditions(
  query: Pick<QueryShape, "where" | "orderBy" | "groupBy" | "sum">,
  target: ReadTarget,
  way: ReadWay,
  out: Row
): void {
  if (query.where !== undefined) {
    out.where = filterMap(query.where, target, way, "where")
  }
  if (query.orderBy !== undefined) {
    out.orderBy = query.orderBy.map((item, i) => ({
      ...item,
      attribute: way.columnOut(
        way.column(target, item.attribute, `orderBy.${i}.attribute`)
      ),
    }))
  }
  if (query.groupBy !== undefined) {
    out.groupBy = query.groupBy.map((item, i) => ({
      attribute: way.columnOut(
        way.column(target, item.attribute, `groupBy.${i}.attribute`)
      ),
    }))
  }
  if (query.sum !== undefined) {
    out.sum = query.sum.map((name, i) =>
      way.columnOut(way.column(target, name, `sum.${i}`))
    )
  }
}

function registerQueryMap(
  index: CatalogIndex,
  query: RegisterShape,
  way: ReadWay
): Row {
  const register = way.register(index, query.register)
  const { source } = query
  const [name, path] =
    typeof source === "string"
      ? [source, "source"]
      : [source.virtualTable, "source.virtualTable"]
  const columns =
    sourceColumns(register, source) ??
    way.missing({ object: register.id, name }, path)
  // Поля без імен (`limit`, `offset`, `count`, параметри моменту) — як є.
  const out: Row = { ...query, register: way.registerOut(register) }
  if (typeof source !== "string" && source.recorder !== undefined) {
    // Документ-реєстратор — об'єкт каталогу: мітку виду для
    // `p_recorder_type` сервер бере з його запису.
    out.source = {
      ...source,
      recorder: {
        ...source.recorder,
        object: way.object(
          way.entry(index, source.recorder.object, "source.recorder.object")
        ),
      },
    }
  }
  mapConditions(
    query,
    { columns: attributeColumns(columns), where: { object: register.id } },
    way,
    out
  )
  return out
}

function readQueryMap(
  index: CatalogIndex,
  query: QueryShape | RegisterShape,
  way: ReadWay
): Row {
  if ("register" in query) return registerQueryMap(index, query, way)
  const entry = way.entry(index, query.object, "object")
  // Поля без імен (`id`, `keys`, `owner`, `limit`, `offset`, `count`) — як є.
  const out: Row = { ...query, object: way.object(entry) }
  const objects = [...index.byId.values()]
  let target = objectTarget(entry)
  if (query.tabularSection !== undefined) {
    const section = way.section(entry, query.tabularSection, "tabularSection")
    out.tabularSection = way.sectionOut(section)
    target = sectionTarget(entry, section)
  } else if (!("groupBy" in query)) {
    target.paths = { entry, objects, use: "arrange" }
  }
  if (query.values !== undefined) {
    const shown: ReadTarget = {
      ...{ columns: [], where: target.where },
      paths: { entry, objects, use: "show" },
    }
    out.values = query.values.map((key, i) =>
      way.columnOut(way.column(shown, key, `values.${i}`))
    )
  }
  if (Array.isArray(query.tabularSections)) {
    out.tabularSections = query.tabularSections.map((key, i) =>
      way.sectionOut(way.section(entry, key, `tabularSections.${i}`))
    )
  }
  mapConditions(query, target, way, out)
  if (query.include !== undefined) {
    // `include` є лише в картці й списку об'єкта: ціль — шапка.
    const header = objectTarget(entry)
    out.include = query.include.map((key, i) =>
      way.columnOut(way.column(header, key, `include.${i}`))
    )
  }
  return out
}

/**
 * Maps a logical read query to its wire form (T4): the object becomes its
 * UUID, names in `where`, `orderBy`, `include`, `groupBy` and `sum` physical
 * columns, paths of `values` ids joined by "/", sections their ids. Condition
 * values: a version becomes integer
 * text, an enumeration its label, a pair `{ type: <target label>, id }`, a
 * `bigint` integer text; the rest stays as is. A register read maps its
 * register and `source.recorder.object` to UUIDs and its attribute names to
 * the columns of its source; the moment parameters pass as they are. A name
 * outside the catalog (a register or virtual table too) and an
 * untranslatable value are `invalid` with the logical path of the node, as
 * the server gives it; `unknown` is never returned.
 */
export function readQueryToWire(
  index: CatalogIndex,
  query: ReadQuery
): ToWire<WireReadQuery>
export function readQueryToWire(
  index: CatalogIndex,
  query: ServerReadQuery
): ToWire<WireServerReadQuery>
export function readQueryToWire(
  index: CatalogIndex,
  query: ServerReadQuery
): ToWire<WireServerReadQuery> {
  // `toWire` відмовляє лише `invalid`.
  return mapped(
    () =>
      readQueryMap(
        index,
        query as QueryShape | RegisterShape,
        toWire
      ) as WireServerReadQuery
  ) as ToWire<WireServerReadQuery>
}

/**
 * Maps a wire read query to its logical form (server). An unknown object,
 * register, virtual table, section id or column is `unknown`, never ignored;
 * a version that is not safe integer text, an unknown enumeration label or
 * pair target label is `invalid` with the logical path. Other values pass as
 * they are, for `runtime.read` to validate. Never throws.
 */
export function readQueryFromWire(
  index: CatalogIndex,
  wire: WireReadQuery
): Mapped<ReadQuery>
export function readQueryFromWire(
  index: CatalogIndex,
  wire: WireServerReadQuery
): Mapped<ServerReadQuery>
export function readQueryFromWire(
  index: CatalogIndex,
  wire: WireServerReadQuery
): Mapped<ServerReadQuery> {
  return mapped(
    () =>
      readQueryMap(
        index,
        wire as QueryShape | RegisterShape,
        fromWire
      ) as ServerReadQuery
  )
}

type WireReadQueryPart = Extract<WireReadPart, { type: "query" }>

/**
 * Maps a read part to its wire form (T4): the query as
 * {@link readQueryToWire} maps it, `known` carried unchanged — its keys are
 * UUIDs and its versions integer text in both forms.
 */
export function readPartToWire(
  index: CatalogIndex,
  part: ReadQueryPart<ServerReadQuery>
): ToWire<WireReadQueryPart> {
  const query = readQueryToWire(index, part.query)
  if (!query.ok) return query
  return {
    ok: true,
    value: {
      type: "query",
      query:
        part.known === undefined
          ? query.value
          : ({ ...query.value, known: part.known } as WireServerReadQuery),
    },
  }
}

/**
 * Maps a wire read part to its logical form (server): `known` is taken off
 * the wire query and carried beside the logical one, which never has it;
 * the query maps as {@link readQueryFromWire} maps it, register forms
 * included. `Q` — the forms the caller reads: a caller that may meet a
 * register form (the server; T4 sends register pages) passes
 * `ServerReadQuery`; the default keeps the object forms. Never throws.
 */
export function readPartFromWire<Q extends ServerReadQuery = ReadQuery>(
  index: CatalogIndex,
  part: WireReadQueryPart
): Mapped<ReadQueryPart<Q>> {
  const { known, ...wire } = part.query as WireServerReadQuery & {
    known?: ReadQueryPart["known"]
  }
  const query = readQueryFromWire(index, wire as WireServerReadQuery)
  if (!query.ok) return query
  const value: ReadQueryPart<Q> = { type: "query", query: query.value as Q }
  if (known !== undefined) value.known = known
  return { ok: true, value }
}

/**
 * Рядки ТЧ-цілі кодує той самий кодек, що й ТЧ картки: рядок картки з однією
 * ТЧ. Так у T0 одна точка кодування рядка ТЧ, і шлях відмови —
 * `<ТЧ>.<i>.<реквізит>`, як у картці.
 */
function encodeLines(
  entry: CatalogEntry,
  section: CatalogEntrySection,
  rows: readonly LogicalRow[]
): WireRow[] {
  const card = encodeRow(entry, {
    tabularSections: Object.fromEntries([[section.name, rows]]),
  })
  return (card.tabularSections as Record<string, WireRow[]>)[section.id]!
}

function decodeLines(
  entry: CatalogEntry,
  section: CatalogEntrySection,
  rows: readonly WireRow[]
): LogicalRow[] {
  const card = decodeRow(entry, {
    tabularSections: Object.fromEntries([[section.id, rows]]),
  })
  return (card.tabularSections as Record<string, LogicalRow[]>)[section.name]!
}

/**
 * Колонки джерела регістра запиту; запит уже пройшов мапінг, тож невідоме —
 * дефект.
 */
function registerRowColumns(
  index: CatalogIndex,
  query: Extract<ServerReadQuery, { register: unknown }>,
  fail: (path: string) => Error
): readonly CatalogEntryAttribute[] {
  const register = index.registerByRef.get(refKey(query.register))
  if (register === undefined) throw fail("register")
  const columns = sourceColumns(register, query.source as SourceShape)
  if (columns === undefined) throw fail("source")
  return columns
}

/** Запис і ТЧ-ціль запиту; запит уже пройшов мапінг, тож невідоме — дефект. */
function queryTarget(
  index: CatalogIndex,
  query: ReadQuery,
  fail: (path: string) => Error
): { entry: CatalogEntry; section?: CatalogEntrySection } {
  const entry = index.byRef.get(refKey(query.object))
  if (entry === undefined) throw fail("object")
  if (!("tabularSection" in query)) return { entry }
  const section = entry.tabularSections.find(
    (s) => s.name === query.tabularSection
  )
  if (section === undefined) throw fail("tabularSection")
  return { entry, section }
}

/**
 * Реквізити ключа й сум запиту за логічними іменами цілі (шапка об'єкта чи
 * джерело регістра); одні для обох напрямків кодека.
 */
function groupAttributes(
  index: CatalogIndex,
  query: ServerReadQuery,
  fail: (path: string) => Error
): {
  keys: readonly CatalogEntryAttribute[]
  sums: readonly CatalogEntryAttribute[]
} {
  // Групи у відповідь на іншу форму — дефект того, хто відповів.
  if (!("groupBy" in query)) throw fail("groupBy")
  // Форма груп не приймає `tabularSection`, тож ціль об'єкта — лише шапка.
  const attributes =
    "register" in query
      ? registerRowColumns(index, query, fail)
      : queryTarget(index, query, fail).entry.attributes
  const { groupBy, sum = [] } = query
  const named = (field: string, names: readonly string[]) =>
    names.map((name) => {
      const attribute = attributes.find((a) => a.name === name)
      if (attribute === undefined) throw fail(`${field}.${name}`)
      return attribute
    })
  return {
    keys: named(
      "groupBy",
      groupBy.map((g) => g.attribute)
    ),
    sums: named("sum", sum),
  }
}

/**
 * The key of a marker's position in a partial marker
 * (`docs/architecture/data-read.md` «Умовне читання й епоха версій»).
 */
export const KNOWN_MARKER = "$known"

/**
 * The marker rule of a wire row of an object read
 * (`docs/architecture/data-read.md` «Умовне читання й епоха версій»),
 * shared by the client codec and the server decoder: an integer is a marker at
 * that position of `known`; an object with `$known` and without the key column
 * `keyColumn` is a partial marker with its copies in wire form. Anything else
 * is a row — `undefined` — even with a `$known` column: a row always has its
 * key. The position is returned as is; each side checks it.
 */
export function splitKnownMarker(
  keyColumn: string,
  raw: unknown
): { known: unknown; copies: Record<string, unknown> } | undefined {
  if (typeof raw === "number") return { known: raw, copies: {} }
  if (!isPlainObject(raw) || own(raw, keyColumn) || !own(raw, KNOWN_MARKER)) {
    return undefined
  }
  const { [KNOWN_MARKER]: known, ...copies } = raw
  return { known, copies }
}

/**
 * Маркер у логічній формі відрізняє від рядка відсутність ключа: рядок
 * читання завжди його має, а маркер — ніколи (`docs/architecture/data-read.md` «Умовне читання й епоха версій»).
 */
const isKnownMarker = (
  entry: CatalogEntry,
  row: Row | KnownMarker
): row is KnownMarker =>
  !Object.hasOwn(row, entry.keyName) && Object.hasOwn(row, "known")

function encodeMarker(entry: CatalogEntry, marker: KnownMarker): unknown {
  if (!isNonNegativeInteger(marker.known)) throw new WireEncodeError("known")
  if (marker.copies === undefined || Object.keys(marker.copies).length === 0) {
    return marker.known
  }
  const copies = encodeRow(entry, marker.copies)
  // Колонка копії `$known` перезаписала б позицію маркера.
  if (own(copies, KNOWN_MARKER)) throw new WireEncodeError("copies")
  return Object.fromEntries([
    [KNOWN_MARKER, marker.known],
    ...Object.entries(copies),
  ])
}

function decodeRowOrMarker(
  entry: CatalogEntry,
  raw: unknown
): LogicalRow | KnownMarker {
  const marker = splitKnownMarker(entry.key, raw)
  if (marker === undefined) return decodeRow(entry, raw as WireRow)
  const { known, copies } = marker
  // Від'ємне чи дробове сервер не шле, а клієнт узяв би за індекс `known` поза
  // масивом.
  if (!isNonNegativeInteger(known)) throw new WireDecodeError(KNOWN_MARKER)
  return Object.keys(copies).length === 0
    ? { known }
    : { known, copies: decodeRow(entry, copies) }
}

/** Поля, клітинки яких несе відповідь; запит уже пройшов мапінг, тож хибне — дефект. */
function answeredFields(
  index: CatalogIndex,
  query: ReadQuery,
  entry: CatalogEntry,
  fail: (path: string) => Error
): readonly CellField<CatalogEntryAttribute>[] {
  if ("tabularSection" in query) return []
  const fields = cellFields(entry, query as FieldPlaces, [
    ...index.byId.values(),
  ])
  if ("refused" in fields) throw fail(fields.at)
  return [...fields.values()]
}

/**
 * Encodes a read result for the wire (server): rows through `encodeRow` of
 * the query's object (or its section, for a section read), `included` keyed
 * by the target's UUID, `ownerVersion` as integer text. A marker of a row
 * the client holds becomes its position in `known`, or
 * `{ $known, <copy columns> }` with its copies. The `cells` of a list stand
 * beside the rows, place by place, keyed by the ids of the path joined by "/".
 * A count passes as is; groups
 * go through `encodeGroup` with the attributes `groupBy` and `sum` of the
 * query name.
 * Throws {@link WireEncodeError} for a value the codec rejects or an object
 * outside the catalog — a server defect, not an input error.
 */
export function readResultToWire(
  index: CatalogIndex,
  query: ServerReadQuery,
  result: ReadQueryValue
): WireReadResult {
  if ("count" in result) return { ...result }
  if ("groups" in result) {
    const { keys, sums } = groupAttributes(
      index,
      query,
      (path) => new WireEncodeError(path)
    )
    return {
      groups: result.groups.map((group) => encodeGroup(keys, sums, group)),
    }
  }
  if ("register" in query) {
    const columns = registerRowColumns(
      index,
      query,
      (path) => new WireEncodeError(path)
    )
    // Рядок регістра — лише колонки джерела: ні маркерів, ні `included`.
    const out: WireReadResult = {
      rows: result.rows.map((row) => encodeColumns(columns, row as LogicalRow)),
    }
    if (result.more !== undefined) out.more = true
    return out
  }
  const { entry, section } = queryTarget(
    index,
    query,
    (path) => new WireEncodeError(path)
  )
  // Маркер буває лише в читанні шапки: `known` форма ТЧ не приймає.
  const out: WireReadResult = {
    rows:
      section === undefined
        ? result.rows.map((row) =>
            isKnownMarker(entry, row)
              ? (encodeMarker(entry, row) as WireRow)
              : encodeRow(entry, row)
          )
        : encodeLines(entry, section, result.rows as LogicalRow[]),
  }
  // Клітинки є рівно тоді, коли запит називає чужі поля: інше — дефект того,
  // хто відповів.
  const fields = answeredFields(
    index,
    query,
    entry,
    (path) => new WireEncodeError(path)
  )
  const { cells } = result
  if (
    fields.length === 0
      ? cells !== undefined
      : cells?.length !== out.rows.length
  )
    throw new WireEncodeError("cells")
  if (cells !== undefined) {
    out.cells = cells.map((one) => encodeCells(fields, one))
  }
  if (result.included !== undefined) {
    const included = new Map<string, WireRow[]>()
    for (const [key, rows] of Object.entries(result.included)) {
      const target = index.byRef.get(key)
      if (target === undefined) throw new WireEncodeError(`included.${key}`)
      included.set(
        target.id,
        rows.map((row) => encodeRow(target, row))
      )
    }
    out.included = Object.fromEntries(included)
  }
  if (result.ownerVersion !== undefined) {
    if (!Number.isSafeInteger(result.ownerVersion)) {
      throw new WireEncodeError("ownerVersion")
    }
    out.ownerVersion = String(result.ownerVersion)
  }
  // Сервер ставить `more` на дроті сам (fitParts), тож логічне поле тут
  // недосяжне на сервері; проходить лише для симетрії з декодером.
  if (result.more !== undefined) out.more = true
  return out
}

/**
 * Decodes a wire read result (T4) through `decodeRow`: rows of the query's
 * object or section, `included` keyed `"<kind>.<name>"`, `ownerVersion` a
 * safe integer. A row of an object read that is an integer, or an object
 * with `$known` and without the key column, is a {@link KnownMarker}; an
 * object with the key column is a row, even with a `$known` column. Included
 * rows of an object the catalog does not know are dropped, as `decodeRow`
 * drops unknown columns. Groups go through `decodeGroup`, which is strict.
 * `cells` come back keyed by the names of the path joined by "."; they are as
 * strict as groups: one per row, exactly the fields the query names through
 * references, and `null` in a hidden one. Only an enumeration label outside the
 * catalog is let through, as in a row.
 * Throws {@link WireDecodeError} for a value of the
 * wrong form, a marker index that is not a non-negative safe integer among
 * them.
 */
export function readResultFromWire(
  index: CatalogIndex,
  query: ServerReadQuery,
  wire: WireReadResult
): ReadQueryValue {
  if ("count" in wire) return { ...wire }
  if ("groups" in wire) {
    const { keys, sums } = groupAttributes(
      index,
      query,
      (path) => new WireDecodeError(path)
    )
    return {
      groups: wire.groups.map((group) => decodeGroup(keys, sums, group)),
    }
  }
  if ("register" in query) {
    const columns = registerRowColumns(
      index,
      query,
      (path) => new WireDecodeError(path)
    )
    // Рядок регістра маркером бути не може, а нестрогий декодер прийняв би
    // частковий маркер за порожній рядок. Колонка з таким іменем — значення.
    const markable = !columns.some(
      (c) => c.column === KNOWN_MARKER || c.pair?.typeColumn === KNOWN_MARKER
    )
    // Один декодер з рядком об'єкта: `BigInt` лишається `bigint`, `Numeric`
    // — рядком зі збереженим масштабом.
    const out: ReadQueryValue = {
      rows: wire.rows.map((row) => {
        if (!isPlainObject(row)) throw new WireDecodeError("row")
        if (markable && own(row, KNOWN_MARKER)) {
          throw new WireDecodeError(KNOWN_MARKER)
        }
        return decodeValues(columns, row)
      }),
    }
    if (wire.cells !== undefined) throw new WireDecodeError("cells")
    if (wire.more !== undefined) out.more = true
    return out
  }
  const { entry, section } = queryTarget(
    index,
    query,
    (path) => new WireDecodeError(path)
  )
  // Маркер серед рядків ТЧ — хибна відповідь: його відхиляє `decodeRow`
  // (рядок ТЧ — об'єкт).
  const out: ReadQueryValue = {
    rows:
      section === undefined
        ? wire.rows.map((row) => decodeRowOrMarker(entry, row))
        : decodeLines(entry, section, wire.rows as WireRow[]),
  }
  const fields = answeredFields(
    index,
    query,
    entry,
    (path) => new WireDecodeError(path)
  )
  const { cells } = wire
  if (
    fields.length === 0
      ? cells !== undefined
      : cells?.length !== out.rows.length
  )
    throw new WireDecodeError("cells")
  if (cells !== undefined) {
    out.cells = cells.map((one) => decodeCells(fields, one))
  }
  if (wire.included !== undefined) {
    const included = new Map<string, LogicalRow[]>()
    for (const [id, rows] of Object.entries(wire.included)) {
      const target = index.byId.get(id)
      if (target === undefined) continue
      included.set(
        refKey(target),
        rows.map((row) => decodeRow(target, row))
      )
    }
    out.included = Object.fromEntries(included)
  }
  if (wire.ownerVersion !== undefined) {
    const version: unknown = wire.ownerVersion
    const number =
      typeof version === "string" && INTEGER_TEXT.test(version)
        ? Number(version)
        : undefined
    if (number === undefined || !Number.isSafeInteger(number)) {
      throw new WireDecodeError("ownerVersion")
    }
    out.ownerVersion = number
  }
  // Без цього обрізана за бюджетом сторінка на клієнті виглядала б повною.
  if (wire.more !== undefined) out.more = true
  return out
}
