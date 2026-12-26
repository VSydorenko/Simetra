/*
 * Що лишається доступним поруч із висувним меню: живі регіони, бо сторінка й
 * далі оголошує свої зміни; смуга застосунку, бо «перезавантажити» не чекає;
 * кнопка меню й тло поза ним, бо ними його закривають, а `inert` натисків не
 * дає; вікна, бо під `inert` на питання «Вийти» не було б чим відповісти.
 */

/** Вікно платформи чи застосунку: своє має роль, рідне — елемент. */
export const DIALOG = '[role="dialog"], [role="alertdialog"], dialog'

const KEPT = [
  "[aria-live]",
  '[role="status"]',
  '[role="alert"]',
  '[role="log"]',
  "output",
  DIALOG,
  "[data-frame-notice]",
  '[data-action="menu"]',
  ".simetra-frame-scrim",
].join(", ")

/**
 * Робить `inert` усе в документі, крім `element` і переліку вище; повертає
 * скасування. `inert` предка нащадок не знімає, тож мітка стоїть на
 * найбільших піддеревах, де нічого з переліку немає.
 */
export function inertOutside(element: Element): () => void {
  const marked: Element[] = []
  const mark = (parent: Element) => {
    for (const child of parent.children) {
      if (
        child === element ||
        child.matches(KEPT) ||
        child.hasAttribute("inert")
      )
        continue
      if (child.contains(element) || child.querySelector(KEPT) !== null) {
        mark(child)
        continue
      }
      child.setAttribute("inert", "")
      marked.push(child)
    }
  }
  mark(element.ownerDocument.body)
  return () => {
    for (const one of marked) one.removeAttribute("inert")
  }
}
