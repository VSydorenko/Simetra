import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react"
import { useKeptSetting } from "../settings/device-settings"
import { RECORDS_MAX } from "../settings/device-store"
import { leftTab } from "./focus-handover"
import { MAIN_TAB } from "./form-body"

const still = () => () => {}

/**
 * The open tab of the card: the one the form of the new record had open, else
 * the one the user left open in the card of this record, else the first. A field
 * of a closed tab takes no focus, so what has to follow the opening runs in the
 * frame that shows the tab.
 */
export function useOpenTab(
  object: string,
  id: string | undefined,
  card: RefObject<HTMLElement | null>
) {
  const [kept, setKept] = useKeptSetting("cardTabs")
  const [left] = useState(() => leftTab(object, id))
  const remembered = kept.find(
    (one) => one.object === object && one.key === id
  )?.tab
  const [open, setOpen] = useState(left ?? remembered ?? MAIN_TAB)
  const next = useRef<() => void>(undefined)
  // Перед іншими ефектами картки: вони й просять відкрити вкладку.
  useLayoutEffect(() => {
    const then = next.current
    next.current = undefined
    then?.()
  })
  const show = (tab: string, then: () => void) => {
    if (tab === open) return then()
    next.current = then
    setOpen(tab)
  }
  const keep = (tab: string) => {
    if (id === undefined) return
    setKept((all) => {
      const rest = all.filter((one) => one.object !== object || one.key !== id)
      // Перша вкладка відкрилась би й без пам'яті, а місце забрала б в іншої.
      return tab === MAIN_TAB
        ? rest
        : [{ object, key: id, tab }, ...rest].slice(0, RECORDS_MAX)
    })
  }
  // Сервер пам'яті пристрою не має, тож гідратована картка бере її тут, один
  // раз: далі вкладку вибирає людина, а не інша вкладка браузера.
  const hydrated = useSyncExternalStore(
    still,
    () => true,
    () => false
  )
  useLayoutEffect(() => {
    if (!hydrated) return
    if (left !== undefined) return keep(left)
    if (remembered === undefined) return
    // Запис, до якого вертаються, з пам'яті не випадає.
    keep(remembered)
    // Людина встигла стати в полі ще до гідратації: лишається, де працює.
    const active = document.activeElement
    if (
      !card.current?.contains(active) ||
      active?.closest(".simetra-tabs__panel") == null
    )
      setOpen(remembered)
  }, [hydrated])
  return {
    open,
    setOpen,
    show,
    /** The user opened the tab: the card of this record remembers it. */
    choose(tab: string) {
      setOpen(tab)
      keep(tab)
    },
  }
}
