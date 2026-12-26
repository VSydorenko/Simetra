import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"

/** Екрани, чию незбережену роботу вихід зараз загубив би. */
interface UnsavedScreens {
  set(screen: object, unsaved: boolean): void
  any(): boolean
  subscribe(listener: () => void): () => void
}

function createScreens(): UnsavedScreens {
  const screens = new Set<object>()
  const listeners = new Set<() => void>()
  return {
    set(screen, unsaved) {
      const before = screens.size > 0
      if (unsaved) screens.add(screen)
      else screens.delete(screen)
      if (before === screens.size > 0) return
      for (const listener of [...listeners]) listener()
    },
    any: () => screens.size > 0,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

// Окремо від адаптера навігації: зміну крапки читає лише рамка, а не кожен, хто
// кличе `useNavigation`.
const ScreensContext = createContext<UnsavedScreens | null>(null)

/**
 * Одне місце на застосунок: вікно має власний `NavigationProvider`, а його
 * правки рамка теж мусить бачити.
 */
export function UnsavedScreensProvider(props: { children?: ReactNode }) {
  const outer = useContext(ScreensContext)
  const [own] = useState(createScreens)
  return createElement(
    ScreensContext.Provider,
    { value: outer ?? own },
    props.children
  )
}

/** Каже рамці про ризик екрана; `judge` кличеться після кожного кадру. */
export function useReportUnsaved(judge: () => boolean): void {
  const screens = useContext(ScreensContext)
  const [screen] = useState(() => ({}))
  useEffect(() => screens?.set(screen, judge()))
  useEffect(() => () => screens?.set(screen, false), [screens, screen])
}

const noScreens = () => () => {}

/**
 * Whether a mounted record screen holds unsaved edits, for a mark of your own on
 * the page it stands on. A save in flight is not unsaved. Call it under the
 * `NavigationProvider` of the application.
 */
export function useUnsaved(): boolean {
  const screens = useContext(ScreensContext)
  return useSyncExternalStore(
    screens?.subscribe ?? noScreens,
    () => screens?.any() ?? false,
    () => false
  )
}
