import type { UIEvent } from "react"
import type { TableChoice } from "simetra/model"

/** How a table looks: the choice of the person over the usual look of its kind. */
export interface TableLook {
  /** Every second row has a background of its own. */
  readonly stripes: boolean
  /** Lines between the columns. */
  readonly lines: boolean
  /** The first column stays when the rest scroll sideways. */
  readonly pinned: boolean
  /** `undefined` — the person has not chosen: the density of all tables acts. */
  readonly dense?: boolean | undefined
}

/** The usual look of a list and of a register. */
export const LIST_LOOK: TableLook = {
  stripes: false,
  lines: false,
  pinned: true,
}

/** The usual look of the table of a section. */
export const SECTION_LOOK: TableLook = {
  stripes: true,
  lines: true,
  pinned: false,
}

/** What a person may choose of the look. */
export type LookChoice = NonNullable<TableChoice["look"]>

/** The fields that are chosen; `undefined` — none is. */
// Поле зі значенням `undefined` у JSON зникає: без нього тут `look` пішов би на
// сервер порожнім, і той відмовив би всьому тілу.
export function chosenLook(
  look: { readonly [K in keyof LookChoice]?: boolean | undefined } | undefined
): LookChoice | undefined {
  const fields = Object.entries(look ?? {}).filter(
    ([, value]) => value !== undefined
  )
  return fields.length === 0 ? undefined : Object.fromEntries(fields)
}

/** The look of a table: what the person has not touched is usual. */
export const shownLook = (
  usual: TableLook,
  chosen: TableChoice["look"]
): TableLook => ({ ...usual, ...chosenLook(chosen) })

/**
 * The pinned column acts from this width of the part of the table a person
 * sees, px.
 */
// Діє запит `@container simetra-table` у `styles.css`: він знає ширину вже в
// першому кадрі сервера. CSS цього числа не прочитає; збіг тримає
// `table-look.test.ts`.
export const PINNED_FROM = 620

/** The CSS variable with the shown width of the pinned column: as much is covered. */
export const PINNED = "--spacing-table-pinned"

/**
 * The shown width of the first column, a CSS length: while the pinning acts it
 * leaves room for an ordinary column, whatever width is kept. `beside` is what
 * else is pinned at the edges. `"always"` — for {@link PINNED}, which is read
 * only while the pinning acts.
 */
// Тут, а не в стилях: з цієї ж ширини складено ширину рядка, інакше за
// останньою колонкою лишався б порожній хвіст.
export const firstWidth = (
  width: string,
  beside: readonly string[],
  when: "pinned" | "always" = "pinned"
): string =>
  `min(${width}, ${[
    when === "always"
      ? "var(--spacing-table-room)"
      : "var(--spacing-table-cap)",
    ...beside,
  ].join(" - ")})`

/** What stands beside the first column of a list at the edge. */
export const LIST_EDGE = ["var(--spacing-page-x)"]

/** The attributes of the table `styles.css` draws the look by. */
// На таблиці, а не на рядках: зміна вигляду не чіпає ні рядка, ні поля в ньому.
export const lookAttributes = ({
  stripes,
  lines,
  pinned,
}: Omit<TableLook, "dense">) => ({
  "data-stripes": stripes ? "" : undefined,
  "data-lines": lines ? "" : undefined,
  "data-pinned": pinned ? "" : undefined,
})

/** `data-moved` on a scroll area: something of the table is under the pinned column. */
// Прямо в DOM: прокрутка вбік нічого не малює наново.
export const markMoved = (area: Element): void => {
  area.toggleAttribute("data-moved", area.scrollLeft > 0)
}

/** {@link markMoved} for a scroll area that is not a list. */
export const MARKS_MOVED = {
  onScroll: (event: UIEvent) => markMoved(event.currentTarget),
}
