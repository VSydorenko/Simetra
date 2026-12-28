import type { FormState, OpenReason } from "simetra/ui/model"
import type { FormPlace } from "./form-body"

/** The place of a reason or of the focus on this card, by the names of the form. */
export interface CardSpot {
  /** The field of the header or the section. */
  readonly at: FormPlace
  /** The key of the line of the section; none — the whole section. */
  readonly rowId?: string | undefined
  /** The column of the line; none — the whole line. */
  readonly column?: string | undefined
}

/** An open reason with the place where the person sees it and can correct it. */
export interface CardReason {
  readonly reason: OpenReason
  /** `undefined` — the card has no such place now: the band says the reason. */
  readonly spot: CardSpot | undefined
  /** The number of the line on the screen, from zero, whatever was sent. */
  readonly line?: number | undefined
}

/** The columns the form shows in the table of a section, and those it edits. */
export interface SectionPlaces {
  readonly columns: readonly string[]
  /** Whether a person can correct the cell now. */
  edits(this: void, rowId: string, column: string): boolean
}

/** What the card has on the screen: the rest of the reasons go to the band. */
export interface CardPlaces {
  /** Every field and section of the form, in the order a person reads them. */
  readonly places: readonly FormPlace[]
  /** The field has an editor now. */
  hasEditor(this: void, field: string): boolean
  /** The table of the section with its lines entered; `undefined` — it has none. */
  tableOf(this: void, section: string): SectionPlaces | undefined
}

type Rank = readonly [place: number, line: number, column: number]

/**
 * Where a place stands in the form. The whole section goes before its lines, a
 * whole line before its cells; a place the form does not have goes last.
 */
function rankOf(
  draft: FormState,
  { places, tableOf }: CardPlaces,
  type: FormPlace["type"],
  name: string,
  rowId: string | undefined,
  column: string | undefined
): Rank {
  const at = places.findIndex((p) => p.type === type && p.name === name)
  return [
    at === -1 ? places.length : at,
    rowId === undefined ? -1 : lineOf(draft, name, rowId),
    column === undefined ? -1 : (tableOf(name)?.columns.indexOf(column) ?? -1),
  ]
}

const lineOf = (draft: FormState, section: string, rowId: string): number =>
  draft.sections[section]?.lines.findIndex(({ key }) => key === rowId) ?? -1

const compare = (a: Rank, b: Rank): number =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

function spotOf(
  draft: FormState,
  { places, hasEditor, tableOf }: CardPlaces,
  { place }: OpenReason
): CardSpot | undefined {
  if (place === undefined) return undefined
  if (place.section === undefined) {
    const at = places.find((p) => p.type === "field" && p.name === place.field)
    return at !== undefined && hasEditor(place.field) ? { at } : undefined
  }
  const { section, rowId, field } = place
  const at = places.find((p) => p.type === "section" && p.name === section)
  const table = tableOf(section)
  if (at === undefined || table === undefined) return undefined
  if (rowId === undefined) return { at }
  // Рядок міг прибрати хтось інший: його причину каже смуга.
  if (lineOf(draft, section, rowId) === -1) return undefined
  if (field === undefined) return { at, rowId }
  return table.edits(rowId, field) ? { at, rowId, column: field } : undefined
}

/**
 * Every open reason in the order of the form, those about no place of it last.
 * The one source for the fields, the cells, the band, the tabs and the focus: a
 * reason stands either at its place or in the band, never nowhere.
 */
export function cardReasons(
  draft: FormState,
  card: CardPlaces
): readonly CardReason[] {
  return draft.reasons
    .map((reason) => {
      const { place } = reason
      const { section, rowId } =
        place?.section === undefined
          ? { section: undefined, rowId: undefined }
          : place
      const line =
        section === undefined || rowId === undefined
          ? -1
          : lineOf(draft, section, rowId)
      const rank: Rank =
        place === undefined
          ? [Infinity, 0, 0]
          : place.section === undefined
            ? rankOf(draft, card, "field", place.field, undefined, undefined)
            : rankOf(draft, card, "section", place.section, rowId, place.field)
      return {
        rank,
        one: {
          reason,
          spot: spotOf(draft, card, reason),
          line: line === -1 ? undefined : line,
        },
      }
    })
    .sort((a, b) => compare(a.rank, b.rank))
    .map(({ one }) => one)
}

/**
 * The reason to go to from `last`, where the focus stood last: the next one in
 * the order of the form, after the last of them the first again. Reasons of one
 * place are one stop.
 */
export function nextReason(
  draft: FormState,
  card: CardPlaces,
  /** In the order of the form, as {@link cardReasons} gives them. */
  reasons: readonly CardReason[],
  last: CardSpot | undefined
): CardSpot | undefined {
  const spots = reasons.flatMap(({ spot }) => spot ?? [])
  if (last === undefined) return spots[0]
  const rank = ({ at, rowId, column }: CardSpot) =>
    rankOf(draft, card, at.type, at.name, rowId, column)
  const from = rank(last)
  return spots.find((spot) => compare(rank(spot), from) > 0) ?? spots[0]
}
