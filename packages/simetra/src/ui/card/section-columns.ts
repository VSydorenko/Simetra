import { useLayoutEffect, useMemo, useRef, type RefObject } from "react"
import {
  sectionLineFields,
  type CatalogEntry,
  type CatalogEntrySection,
  type CatalogIndex,
} from "simetra/model"
import { refusalPlaces, type FormSection } from "simetra/ui/model"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import {
  isEditableType,
  namedColumns,
  requiredFor,
  type FieldColumn,
} from "../fields"
import type { RequiredFor } from "../primitives/field"
import type { ListChoice } from "../list/list-choice"
import { useSectionChoice } from "./card-choice"
import type { CardReason } from "./refusal-reasons"

/** Why a column has to be filled, by its name; the rest is absent. */
export type RequiredColumns = Readonly<Record<string, RequiredFor | undefined>>

/** The columns with an editor. A field outside them no write takes: an editor would promise too much. */
export function editableColumns(
  section: CatalogEntrySection,
  columns: readonly FieldColumn[],
  readOnly: readonly string[] | undefined,
  catalog: CatalogIndex
): ReadonlySet<string> {
  const written = new Set(sectionLineFields(section).map(({ name }) => name))
  return new Set(
    columns
      .filter(
        ({ name, attribute }) =>
          written.has(name) &&
          readOnly?.includes(name) !== true &&
          isEditableType(attribute, catalog)
      )
      .map(({ name }) => name)
  )
}

/** What the table of entered lines adds to the choice of the person. */
export interface EnteredColumns {
  readonly shown: FormSection
  readonly reasons: readonly CardReason[]
  /** The columns the form shows without an editor. */
  readonly readOnly: readonly string[] | undefined
  /** The column the person is in: it does not vanish under the hand. */
  readonly at?: string | undefined
  /**
   * Hears the order of every column, the hidden ones last; `undefined` — the
   * order of the form.
   */
  onOrder?(
    this: void,
    section: string,
    names: readonly string[] | undefined
  ): void
}

/** The columns of one table of a section and their widths. */
export interface SectionColumns extends Pick<
  ListChoice,
  "widths" | "setWidths" | "edit" | "problem"
> {
  /** Every column the form names, in its order. */
  readonly offered: readonly FieldColumn[]
  /**
   * The columns the person chose, with the required ones an old choice hides;
   * `undefined` — the choice is still being read.
   */
  readonly chosen: readonly FieldColumn[] | undefined
  /** The same and the hidden ones a refusal is open about, last. */
  readonly shown: readonly FieldColumn[] | undefined
  readonly editable: ReadonlySet<string>
  /** The editable columns a person has to fill: they cannot be hidden. */
  readonly required: RequiredColumns
  /** The element that holds the widths. */
  readonly holder: RefObject<HTMLTableColElement | null>
  /** Fits every shown column to its lines. */
  readonly fit: RefObject<(() => void) | null>
}

const NOTHING: ReadonlySet<string> = new Set()
const NONE_REQUIRED: RequiredColumns = {}

/** Колонки, про які є відкрита відмова: помилка клітинки, причина, відмова ТЧ. */
const refusedColumns = (
  { lineErrors, error }: FormSection,
  reasons: readonly CardReason[],
  section: CatalogEntrySection,
  entry: CatalogEntry
): readonly (string | undefined)[] => [
  ...Object.values(lineErrors).flatMap((cells) => Object.keys(cells ?? {})),
  ...reasons.map(({ reason }) => reason.place?.field),
  ...refusalPlaces(error, entry)
    .filter((place) => place.section === section.name)
    .map(({ field }) => field),
]

/** `columns`, then those of `offered` that `must` be shown too. */
function withMissing(
  columns: readonly FieldColumn[],
  offered: readonly FieldColumn[],
  must: (name: string) => boolean
): readonly FieldColumn[] {
  const more = offered.filter((c) => !columns.includes(c) && must(c.name))
  return more.length === 0 ? columns : [...columns, ...more]
}

/**
 * The columns of a section within those the form names, by the choice of the
 * person. Without `entered` the table only shows lines: nothing is edited.
 */
// Кличе таблиця, а не рядок: зріз вибору новий щокадру картки, а `shown` — ні.
export function useSectionColumns(
  object: string,
  section: CatalogEntrySection,
  /** The columns the form names; without them — every one. */
  names: readonly string[] | undefined,
  entered?: EnteredColumns
): SectionColumns {
  const entry = useCatalogEntry(object)
  const catalog = useCatalogIndex()
  const offered = useMemo(() => namedColumns(section, names), [section, names])
  const choice = useSectionChoice(
    section.id,
    useMemo(() => ({ available: offered, usual: offered }), [offered])
  )
  const isEntered = entered !== undefined
  const readOnly = entered?.readOnly
  const editable = useMemo(
    () =>
      isEntered
        ? editableColumns(section, offered, readOnly, catalog)
        : NOTHING,
    [isEntered, section, offered, readOnly, catalog]
  )
  const required = useMemo<RequiredColumns>(
    () =>
      isEntered
        ? Object.fromEntries(
            offered
              .filter(({ name }) => editable.has(name))
              .map(({ name, attribute }) => [name, requiredFor(attribute)])
          )
        : NONE_REQUIRED,
    [isEntered, offered, editable]
  )

  const { columns } = choice
  const chosen = useMemo(
    () =>
      columns &&
      withMissing(columns, offered, (name) => required[name] !== undefined),
    [columns, offered, required]
  )
  const refused = entered
    ? [
        ...refusedColumns(entered.shown, entered.reasons, section, entry),
        entered.at,
      ]
    : []
  // Ключ, а не перелік: набір у клітинці не має дати рядкам нових колонок.
  const held = offered
    .filter((one) => refused.includes(one.name) && !chosen?.includes(one))
    .map(({ name }) => name)
    .join("\n")
  const shown = useMemo(() => {
    const must = held.split("\n")
    return chosen && withMissing(chosen, offered, (name) => must.includes(name))
  }, [chosen, offered, held])

  const onOrder = entered?.onOrder
  // Порядок причин на картці — той, у якому людина бачить колонки.
  useLayoutEffect(() => {
    const all = withMissing(chosen ?? offered, offered, () => true)
    onOrder?.(
      section.name,
      all === offered ? undefined : all.map(({ name }) => name)
    )
  }, [onOrder, section.name, chosen, offered])

  return {
    widths: choice.widths,
    setWidths: choice.setWidths,
    edit: choice.edit,
    problem: choice.problem,
    ...{ offered, chosen, shown, editable, required },
    holder: useRef<HTMLTableColElement>(null),
    fit: useRef<(() => void) | null>(null),
  }
}
