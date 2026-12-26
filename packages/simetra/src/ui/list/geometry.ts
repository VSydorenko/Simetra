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
