import {
  createContext,
  createElement,
  Fragment,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react"
import { useDialogPlace, type DialogPlace } from "../primitives/dialog"

/*
 * Події React ідуть із порталу деревом компонентів. Вікно, намальоване в самій
 * таблиці, віддавало б їй свої `Enter` і фокус: рядок документа додавався б із
 * пошуку поля, а зникла кнопка тягла б фокус у картку. Спинити подію не можна:
 * `Esc` слухає вже `document`. Тож таблиця складає вікно, а стоїть воно поруч з
 * екраном, у якому вона намальована.
 */

interface Slot {
  /** `of` — who puts it: one that has gone does not take away the next one's. */
  put(of: object, node: ReactNode): void
  drop(of: object): void
  read(): ReactNode
  subscribe(tell: () => void): () => void
}

function createSlot(): Slot {
  let held: { readonly of: object; readonly node: ReactNode } | undefined
  const listeners = new Set<() => void>()
  const tell = () => {
    for (const one of listeners) one()
  }
  return {
    put(of, node) {
      held = { of, node }
      tell()
    },
    drop(of) {
      if (held?.of !== of) return
      held = undefined
      tell()
    },
    read: () => held?.node ?? null,
    subscribe(one) {
      listeners.add(one)
      return () => void listeners.delete(one)
    },
  }
}

const SettingsPlaceContext = createContext<
  { readonly slot: Slot; readonly within: DialogPlace | undefined } | undefined
>(undefined)

/**
 * Where the settings of the tables under it stand: beside them, outside their
 * handlers. A table host of its own has one; a host inside a card takes the one
 * of the card. A dialog between them starts anew: the settings opened from a
 * dialog belong to it.
 */
export function SettingsPlace(props: { children: ReactNode }): ReactElement {
  const above = useContext(SettingsPlaceContext)
  const within = useDialogPlace()
  const own = useMemo(() => ({ slot: createSlot(), within }), [within])
  if (above !== undefined && above.within === within)
    return createElement(Fragment, null, props.children)
  return createElement(
    SettingsPlaceContext.Provider,
    { value: own },
    props.children,
    createElement(Settings, { slot: own.slot })
  )
}

const nothing = () => null

function Settings({ slot }: { slot: Slot }): ReactNode {
  return useSyncExternalStore(slot.subscribe, slot.read, nothing)
}

/** Draws the node in the nearest {@link SettingsPlace}; `null` — nothing. */
export function useInSettingsPlace(node: ReactElement | null): void {
  const slot = useContext(SettingsPlaceContext)?.slot
  const of = useRef({})
  const isShown = node !== null
  useLayoutEffect(() => {
    if (node !== null) slot?.put(of.current, node)
  })
  // Окремо від показу: прибране на кожен кадр вікно відкривалось би наново.
  useLayoutEffect(() => {
    const mine = of.current
    if (isShown) return () => slot?.drop(mine)
  }, [slot, isShown])
}
