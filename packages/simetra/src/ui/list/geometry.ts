/*
 * Геометрія слотів списку: єдине джерело значень, які стоять у розмітці.
 * Розміри фіксовані, щоб гідратація й прокрутка не рухали видимого. Значення
 * дають токени теми, а запасне в `var()` збігається з ними: без жодного
 * CSS-файлу слот не отримує авто-розміру.
 */

/**
 * Row slot height, px, until the real one is read from a slot; equals the
 * fallback of {@link ROW_SLOT}.
 */
export const ROW_HEIGHT = 40

/** Row slot height in CSS; an application sets `--spacing-row`. */
export const ROW_SLOT = "var(--spacing-row, 40px)"

/**
 * The lowest row height of the theme (compact density), px: the rows drawn for
 * {@link ROW_HEIGHT} must cover the scroll area at it too.
 */
export const DENSE_ROW_HEIGHT = 34

/** Visible height of the list scroll area, px. */
export const LIST_HEIGHT = 600

/** Height of the panel over the list, the same in every state. */
export const PANEL_HEIGHT = "var(--spacing-panel, 46px)"
