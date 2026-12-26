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

/** Visible height of the list scroll area, px: how many rows the server draws. */
export const LIST_HEIGHT = 600
