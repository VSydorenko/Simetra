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

/**
 * How high an area the server draws rows for when the list is the page, px: the
 * server does not know the window, and a full HD one is higher than
 * {@link LIST_HEIGHT}.
 */
export const PAGE_LIST_HEIGHT = 1200
