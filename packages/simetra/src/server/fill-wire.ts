import {
  operationFromWire,
  operationToWire,
  type CatalogIndex,
  type CommandError,
  type FillChange,
  type Mapped,
  type RuntimeObject,
  type WireFillRequest,
  type WireFillResult,
  type WireOperation,
} from "simetra/model"
import type { FillAnswer, FillInput } from "./fill"

/*
 * `fill` між формою передачі й рантаймом. Значення й рядки перекладає кодек
 * операції запису: другого для тих самих значень немає.
 */

/** The write operation whose names and values a `fill` request carries. */
export const operationOfFill = ({
  object,
  target,
  values,
  tabularSections,
}: Pick<
  WireFillRequest,
  "object" | "target" | "values" | "tabularSections"
>): WireOperation => ({
  ...("new" in target
    ? { action: "create" as const }
    : { action: "update" as const, id: target.id }),
  object,
  ...(values === undefined ? {} : { values }),
  ...(tabularSections === undefined ? {} : { tabularSections }),
})

type WireChange = Extract<
  WireFillRequest["cause"],
  { type: "change" }
>["changed"][number]

/**
 * Maps a `fill` request to its logical form. A name outside the catalog is
 * `unknown`: after the compatibility check it is a server defect.
 */
export function fillFromWire(
  index: CatalogIndex,
  request: WireFillRequest
): Mapped<FillInput> {
  const { object: id, target, cause, source } = request
  const mapped = operationFromWire(index, operationOfFill(request))
  if (!mapped.ok) return mapped
  const { object, values, tabularSections } = mapped.value as Pick<
    FillInput,
    "object" | "values" | "tabularSections"
  >
  const from = source && index.byId.get(source.object)
  if (source !== undefined && from === undefined)
    return { ok: false, unknown: { object: source.object } }
  const changed: FillChange[] = []
  if (cause.type === "change") {
    for (const [i, change] of cause.changed.entries()) {
      const one = changeFromWire(index, id, change, i)
      if (!one.ok) return one
      changed.push(one.value)
    }
  }
  return {
    ok: true,
    value: {
      object,
      target,
      cause: cause.type === "new" ? cause : { type: "change", changed },
      ...(from === undefined
        ? {}
        : {
            source: {
              object: { kind: from.kind, name: from.name },
              id: source!.id,
            },
          }),
      ...(values === undefined ? {} : { values }),
      ...(tabularSections === undefined ? {} : { tabularSections }),
    },
  }
}

function changeFromWire(
  index: CatalogIndex,
  object: string,
  change: WireChange,
  at: number
): Mapped<FillChange> {
  const entry = index.byId.get(object)!
  const section =
    "section" in change
      ? entry.tabularSections.find((s) => s.id === change.section)
      : undefined
  const attribute = (
    "section" in change ? (section?.attributes ?? []) : entry.attributes
  ).find((a) => a.column === change.attribute)
  if (attribute === undefined)
    return { ok: false, unknown: { object, column: change.attribute } }
  const place = {
    ...("section" in change
      ? { section: section!.name, rowId: change.rowId }
      : {}),
    attribute: attribute.name,
  }
  const { previous } = change
  if (previous === undefined) return { ok: true, value: place }
  const refused: CommandError = {
    code: "command.invalid",
    path: `cause.changed.${at}.previous`,
    pathKind: "structural",
  }
  const mapped = operationFromWire(index, {
    action: "create",
    object,
    ...(section === undefined
      ? { values: previous }
      : { tabularSections: { [section.id]: [previous] } }),
  })
  // Шлях кодека назвав би саме значення форми, а відмовлено підказці про нього.
  if (!mapped.ok)
    return "invalid" in mapped ? { ok: false, invalid: refused } : mapped
  const { values, tabularSections } = mapped.value as Pick<
    FillInput,
    "values" | "tabularSections"
  >
  const row =
    section === undefined ? values : tabularSections?.[section.name]?.[0]
  return row !== undefined && Object.hasOwn(row, attribute.name)
    ? { ok: true, value: { ...place, previous: row[attribute.name] } }
    : { ok: false, invalid: refused }
}

/** Maps the changes of `fill` to their wire form; the runtime has judged them. */
export function fillToWire(
  index: CatalogIndex,
  { kind, name }: Pick<RuntimeObject, "kind" | "name">,
  { values, tabularSections }: FillAnswer
): Mapped<WireFillResult> {
  const mapped = operationToWire(index, {
    action: "create",
    object: { kind, name },
    ...(values === undefined ? {} : { values }),
    ...(tabularSections === undefined ? {} : { tabularSections }),
  })
  if (!mapped.ok) return mapped
  const wire = mapped.value as WireFillResult
  return {
    ok: true,
    value: {
      ...(wire.values === undefined ? {} : { values: wire.values }),
      ...(wire.tabularSections === undefined
        ? {}
        : { tabularSections: wire.tabularSections }),
    },
  }
}
