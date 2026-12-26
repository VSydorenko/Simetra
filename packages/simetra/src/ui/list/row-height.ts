import { ROW_HEIGHT } from "./geometry"

/** What the virtualizer works with. */
export interface RowHeightState {
  /**
   * `false` after hydration until the first scroll, or until the list finds
   * nothing to scroll: the server HTML stands as
   * it is, so neither the row number nor the visible range is applied yet.
   */
  readonly active: boolean
  /** Row height for the virtualizer, px. */
  readonly height: number
}

/*
 * Висота рядка живе в CSS, а віртуалізатору потрібне число. Сховище поза
 * станом React, бо число приходить зі спостерігача розміру й з прокрутки:
 * зміну `useSyncExternalStore` React завжди малює синхронно, до малювання
 * кадру, а `setState` звідти міг би дати кадр зі старим діапазоном.
 */
export function createRowHeight(active: boolean) {
  let state: RowHeightState = { active, height: ROW_HEIGHT }
  // Висота, яку слот має насправді: до першої прокрутки вона вже може бути
  // інша, ніж застосована.
  let real: number | undefined
  const listeners = new Set<() => void>()
  const set = (next: RowHeightState) => {
    if (next.active === state.active && next.height === state.height) return
    state = next
    for (const listener of listeners) listener()
  }
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    /** The first scroll: the number already read and the range apply. */
    activate() {
      set({ active: true, height: real ?? state.height })
    },
    /**
     * A height read from a slot. Returns the height it replaces when the
     * layout has changed under the reader, and `undefined` for the first one.
     */
    see(next: number): number | undefined {
      const before = real
      if (before === next) return undefined
      real = next
      // Перша висота після гідратації чекає прокрутки; пізніша зміна — це
      // зміна щільності, вона діє одразу.
      if (state.active || before !== undefined)
        set({ active: true, height: next })
      return before
    },
  }
}

/**
 * The height a slot has, px. The used value and not a rectangle: a rectangle is
 * scaled by a transform of an ancestor and is zero in a hidden container.
 */
export function slotHeight(slot: Element): number | undefined {
  const height = Number.parseFloat(getComputedStyle(slot).height)
  return height > 0 ? height : undefined
}
