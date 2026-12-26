import { useLayoutEffect, type RefObject } from "react"

/** What speaks for itself: a screen reader hears nothing from an inert region. */
const LIVE_REGIONS = [
  "[aria-live]",
  '[role="status"]',
  '[role="alert"]',
  '[role="log"]',
  "output",
].join(", ")

// Скільки місць тримають мітку: на телефоні меню закривається посеред переходу,
// і знята ним мітка лишила б живим поле картки, яку вже покидають.
const holders = new WeakMap<Element, number>()

/**
 * Makes everything inside `root` `inert`, except the live regions and what
 * `keep` selects, and returns what undoes it. `root` itself stays as it is. An
 * element may be held by several calls: it is free after the last of them.
 *
 * With `follow` the content that comes later is covered too; without it only
 * what is there now.
 */
export function blockInput(
  root: Element,
  options: { keep?: string; follow?: boolean } = {}
): () => void {
  const { keep, follow = false } = options
  const kept = keep === undefined ? LIVE_REGIONS : `${LIVE_REGIONS}, ${keep}`
  let held = new Set<Element>()

  // `inert` предка нащадок не знімає, тож мітка стоїть на найбільших
  // піддеревах, де нічого з переліку немає.
  const collect = (parent: Element, found: Set<Element>) => {
    for (const child of parent.children) {
      if (child.matches(kept)) continue
      // Чужа мітка — не наша: знімати її не нам.
      if (child.hasAttribute("inert") && !holders.has(child)) continue
      if (child.querySelector(kept) === null) found.add(child)
      else collect(child, found)
    }
    return found
  }
  const hold = (next: Set<Element>) => {
    for (const one of next) {
      if (held.has(one)) continue
      holders.set(one, (holders.get(one) ?? 0) + 1)
      one.setAttribute("inert", "")
    }
    for (const one of held) {
      if (next.has(one)) continue
      const left = holders.get(one)! - 1
      if (left > 0) {
        holders.set(one, left)
        continue
      }
      holders.delete(one)
      one.removeAttribute("inert")
    }
    held = next
  }

  const mark = () => hold(collect(root, new Set()))
  mark()
  const observer = follow ? new MutationObserver(mark) : undefined
  observer?.observe(root, { childList: true, subtree: true })
  return () => {
    observer?.disconnect()
    hold(new Set())
  }
}

/**
 * {@link blockInput} over everything inside `root`, the later content too, while
 * `on`; not exported from `simetra/ui`.
 */
export function useBlockedInput(
  root: RefObject<Element | null>,
  on: boolean
): void {
  // У фазі коміту: кадр із живим полем устиг би взяти натиск.
  useLayoutEffect(() => {
    if (on && root.current !== null)
      return blockInput(root.current, { follow: true })
  }, [on, root])
}
