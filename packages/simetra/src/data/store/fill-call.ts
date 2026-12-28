import {
  CommandFailure,
  WireDecodeError,
  dayWithoutTime,
  decodeRow,
  encodeWrittenValue,
  isPlainObject,
  operationToWire,
  wireFillResultSchema,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type FillChange,
  type MetadataRef,
  type RequestOptions,
  type WireFillRequest,
  type WireFillResult,
} from "simetra/model"
import { DataError, ident, namesOf, what } from "../errors"
import type { FillOptions, FillOutcome, FillRequest } from "../fill"
import { checkLines, isRowKey } from "./command-package"
import type { CoreSession } from "./core"
import { refuseUnwritable } from "./overlay"
import type { SectionLines, Values } from "./types"

/*
 * Запит `fill` очима ядра: нічого не пише, у сховище рядків відповіді не кладе,
 * сам не повторюється. Єдине, що він від ядра бере, — суд, чи відповідь ще можна
 * показати: права й рядки могли змінитись, доки хук рахував.
 */

export interface FillCallDeps {
  readonly core: Pick<
    CoreSession,
    "rightsLosses" | "readEpoch" | "preloadRights" | "movedSince"
  >
  readonly index: CatalogIndex
  /** The transport wrapper of the runtime; rejects with a `CommandFailure`. */
  send(request: WireFillRequest, options: RequestOptions): Promise<unknown>
  readonly timeoutMs: number
}

export type FillCall = (
  request: FillRequest,
  options?: FillOptions
) => Promise<FillOutcome>

const refOf = ({ kind, name }: MetadataRef) => `${kind}.${name}`

/**
 * Підказка, а не вхід запису: значення, якого кодек не бере, — просто невідоме,
 * і відмовляти за ним запитові не можна.
 */
function previousToWire(
  attribute: CatalogEntryAttribute,
  { previous }: FillChange
): { readonly previous?: Record<string, unknown> } {
  if (previous === undefined) return {}
  const encoded = encodeWrittenValue(
    attribute,
    previous,
    attribute.name,
    "attribute"
  )
  if ("error" in encoded) return {}
  return {
    previous:
      attribute.pair === undefined
        ? { [attribute.column]: encoded.value }
        : (encoded.value as Record<string, unknown>),
  }
}

/** Помилки викликача: до транспорту, як у решти методів писаря. */
function wireRequest(
  index: CatalogIndex,
  { object, target, cause, source, content }: FillRequest
):
  | { readonly entry: CatalogEntry; readonly wire: WireFillRequest }
  | { readonly refused: FillOutcome } {
  const entryOf = (name: string) => {
    const found = index.byRef.get(name)
    if (found !== undefined) return found
    throw new DataError(
      "data.unknown-object",
      what`fill got an object name that is not in the client catalog`
    )
  }
  const entry = entryOf(object)
  const { values, tabularSections } = content
  const isNew = "new" in target
  const on = what`fill of ${ident(`${entry.kind}.${entry.name}`)}`
  const isTarget = isNew
    ? target.new && (target.scope === undefined || isRowKey(target.scope))
    : isRowKey(target.id)
  if (!isTarget)
    throw new DataError(
      "data.fill-request-invalid",
      what`${on} got a target that names no record`
    )
  if (!isPlainObject(values))
    throw new DataError(
      "data.fill-request-invalid",
      what`${on} got values that are not an object`
    )
  // Рядки судить та сама перевірка, що й запис: форма шле їх тим самим складом.
  if (tabularSections !== undefined)
    checkLines(entry, what`fill`, tabularSections, isNew)
  const unknown = (names: readonly { readonly name: string }[]) =>
    new DataError(
      "data.unknown-attribute",
      what`${on} names a field the object does not declare; fields: ${namesOf(names)}`
    )
  const known = (
    attributes: readonly CatalogEntryAttribute[],
    name: string
  ): CatalogEntryAttribute => {
    const attribute = attributes.find((one) => one.name === name)
    if (attribute === undefined) throw unknown(attributes)
    return attribute
  }
  if (
    Object.keys(values).some(
      (name) => !entry.attributes.some((one) => one.name === name)
    )
  )
    throw unknown(entry.attributes)
  // Лише `content`: реквізит із самої причини людина могла змінити інакше.
  refuseUnwritable(isNew ? "create" : "update", on, entry, values)
  const placeToWire = (
    attribute: CatalogEntryAttribute,
    change: FillChange
  ) => ({
    attribute: attribute.column,
    ...previousToWire(attribute, change),
  })
  const changeToWire = (change: FillChange) => {
    const { section: name, rowId, attribute } = change
    if (name === undefined)
      return placeToWire(known(entry.attributes, attribute), change)
    const section = entry.tabularSections.find((one) => one.name === name)
    if (section === undefined)
      throw new DataError(
        "data.unknown-section",
        what`${on} names a changed cell of a section the object does not declare; sections: ${namesOf(entry.tabularSections)}`
      )
    if (rowId === undefined)
      throw new DataError(
        "data.line-key-invalid",
        what`${on} names a changed cell of ${ident(section.name)} without the key of its line`
      )
    return {
      ...{ section: section.id, rowId },
      ...placeToWire(known(section.attributes, attribute), change),
    }
  }

  // Кодек операції запису: другого для тих самих значень немає.
  const mapped = operationToWire(index, {
    action: "create",
    object: { kind: entry.kind, name: entry.name },
    values: { ...values },
    ...(tabularSections === undefined
      ? {}
      : { tabularSections: { ...tabularSections } as never }),
  })
  if (!mapped.ok) {
    if ("invalid" in mapped)
      return { refused: { status: "refused", error: mapped.invalid } }
    throw unknown(entry.attributes)
  }
  const { value } = mapped
  if (value.action !== "create") throw new Error("unreachable: fill: create")
  return {
    entry,
    wire: {
      type: "fill",
      object: entry.id,
      target: isNew
        ? {
            new: true,
            ...(target.scope === undefined ? {} : { scope: target.scope }),
          }
        : { id: target.id },
      cause:
        cause.type === "new"
          ? { type: "new" }
          : { type: "change", changed: cause.changed.map(changeToWire) },
      ...(source === undefined
        ? {}
        : {
            source: { object: entryOf(refOf(source.object)).id, id: source.id },
          }),
      values: value.values,
      ...(value.tabularSections === undefined
        ? {}
        : { tabularSections: value.tabularSections }),
      kernels: { [entry.id]: entry.kernelHash },
    },
  }
}

/** Кидає `WireDecodeError` на значення не тієї форми чи рядок без ключа. */
function filledOf(
  entry: CatalogEntry,
  { values = {}, tabularSections }: WireFillResult
): FillOutcome {
  // Дата документа буває днем без часу: кодек рядка бази такого не знає, бо в
  // базі лежить лише момент.
  const days = entry.attributes.flatMap((attribute) =>
    Object.hasOwn(values, attribute.column) &&
    dayWithoutTime(attribute, values[attribute.column]) !== undefined
      ? [attribute]
      : []
  )
  const columns = new Set(days.map(({ column }) => column))
  const moments = Object.fromEntries(
    Object.entries(values).filter(([column]) => !columns.has(column))
  )
  const { tabularSections: sections, ...header } = decodeRow(
    entry,
    {
      ...moments,
      ...(tabularSections === undefined ? {} : { tabularSections }),
    },
    // Невідома мітка — не «без змін»: форма мовчки лишила б старе значення.
    { strict: true }
  )
  const filled = {
    ...header,
    ...Object.fromEntries(
      days.map(({ name, column }) => [name, values[column]])
    ),
  }
  for (const section of entry.tabularSections)
    for (const line of (sections as SectionLines | undefined)?.[section.name] ??
      [])
      if (typeof line[section.keyName] !== "string")
        throw new WireDecodeError(section.id)
  return {
    status: "filled",
    ...(Object.keys(filled).length === 0 ? {} : { values: filled as Values }),
    // ТЧ, якої каталог клієнта не знає, кодек відкидає, як і в читанні.
    ...(!isPlainObject(sections) || Object.keys(sections).length === 0
      ? {}
      : { tabularSections: sections as SectionLines }),
  }
}

/** Builds the `fill` of a data writer over the core and the transport. */
export function createFillCall({
  core,
  index,
  send,
  timeoutMs,
}: FillCallDeps): FillCall {
  return async (request, { signal } = {}) => {
    const made = wireRequest(index, request)
    if ("refused" in made) return made.refused
    const { entry, wire } = made
    const { target, source } = request
    signal?.throwIfAborted()

    const abort = new AbortController()
    const cancel = () => abort.abort(signal?.reason)
    signal?.addEventListener("abort", cancel, { once: true })
    // Причина скасування: людина чи строк. Строк — відмова, а не виняток.
    let late = false
    const timer = setTimeout(() => {
      late = true
      abort.abort(new Error("fill: no answer in time"))
    }, timeoutMs)
    // Транспорт може не слухати сигналу, а форма чекати його не мусить.
    const aborted = new Promise<never>((_, reject) => {
      abort.signal.addEventListener(
        "abort",
        () => reject(abort.signal.reason as Error),
        { once: true }
      )
    })
    aborted.catch(() => {})
    try {
      // Без першого знімка прав сам його прихід скидав би першу відповідь.
      await Promise.race([core.preloadRights(), aborted])
      const start = core.readEpoch()
      const answer = await Promise.race([
        send(wire, { signal: abort.signal }),
        aborted,
      ])
      // Скасування могло прийти разом із відповіддю: її вже ніхто не чекає.
      signal?.throwIfAborted()
      const name = `${entry.kind}.${entry.name}`
      if (
        // Хук читає й інші об'єкти, а яких саме, клієнт не знає.
        core.rightsLosses.lost(name, start) ||
        core.movedSince(
          name,
          "new" in target
            ? { scope: target.scope ?? null }
            : { key: target.id },
          start
        ) ||
        (source !== undefined &&
          core.movedSince(refOf(source.object), { key: source.id }, start))
      )
        return { status: "stale" }
      const parsed = wireFillResultSchema.safeParse(answer)
      if (!parsed.success) throw new WireDecodeError("fill")
      return filledOf(entry, parsed.data)
    } catch (error) {
      if (late) return { status: "refused", error: { code: "command.timeout" } }
      if (abort.signal.aborted) throw abort.signal.reason
      if (error instanceof CommandFailure)
        return { status: "refused", error: error.error }
      // Значення не тієї форми: показувати їх не можна, як і числа звіту.
      if (error instanceof WireDecodeError)
        return { status: "refused", error: { code: "command.unavailable" } }
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", cancel)
    }
  }
}
