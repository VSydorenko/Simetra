/** Вікно платформи чи застосунку: своє має роль, рідне — елемент. */
export const DIALOG = '[role="dialog"], [role="alertdialog"], dialog'

/**
 * Що, крім живих регіонів, лишається доступним поруч із висувним меню: саме
 * меню; смуга застосунку, бо «перезавантажити» не чекає; кнопка меню й тло поза
 * ним, бо ними його закривають, а `inert` натисків не дає; вікна, бо під
 * `inert` на питання «Вийти» не було б чим відповісти.
 */
export const KEPT_BESIDE_MENU = [
  '[data-region="frame-menu"]',
  DIALOG,
  "[data-frame-notice]",
  '[data-action="menu"]',
  ".simetra-frame-scrim",
].join(", ")
