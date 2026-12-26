/*
 * Числа, без яких сервер і jsdom не знають, скільки рядків малювати. Розміри
 * слотів дає лише `simetra/ui/styles.css`.
 */

/**
 * Row height, px, until the real one is read from a slot: an estimate for the
 * virtualizer, not a size. Equals `--spacing-row` of the theme.
 */
export const ROW_HEIGHT = 40

/** Header height of a result table, px: `--spacing-table-head` of the theme. */
export const TABLE_HEAD_HEIGHT = 34

/**
 * Height of the list scroll area, px, until the page gives another one: how
 * many rows the server draws. A list that is the page takes the free height.
 */
export const LIST_HEIGHT = 600

/** A table inside a card shows this many rows, more scroll in its own area. */
export const PART_ROWS_MAX = 10

/** Rows a table inside a card has the place for while it has none. */
export const PART_ROWS_EMPTY = 3

/**
 * The CSS height of a table with this many rows: from the variables, so any
 * density is right. A card lets it take only a part of the screen
 * (`--simetra-area-max` of its styles), or the page would have no place to be
 * scrolled by.
 */
export const areaHeight = (rows: number): string =>
  `min(calc(var(--spacing-table-head) + ${rows} * var(--spacing-row)), var(--simetra-area-max, 9999px))`

/**
 * The least height the rows are drawn for when the list is the page, px: the
 * server does not know the window, and a full HD one is higher than
 * {@link LIST_HEIGHT}.
 */
export const PAGE_LIST_HEIGHT = 1200
