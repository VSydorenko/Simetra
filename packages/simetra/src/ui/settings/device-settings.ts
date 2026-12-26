import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { useDataRuntime } from "simetra/data/react"
import { useSelectedScope, type SelectedScope } from "../selected-scope"
import {
  createDeviceStore,
  formOf,
  INITIAL_SETTINGS,
  type DeviceSettingKey,
  type DeviceSettings,
  type DeviceStore,
  type FirstFrameSettings,
} from "./device-store"

interface Port {
  /** `undefined` — nobody is signed in: the values are initial, a change is lost. */
  readonly store: DeviceStore | undefined
  readonly first: FirstFrameSettings
}

const PortContext = createContext<Port | null>(null)

const noStore = () => () => {}

/** The attributes of `<html>` that show the theme and the density. */
export function appearanceAttributes(
  settings: Pick<DeviceSettings, "theme" | "density"> = INITIAL_SETTINGS
): { "data-theme"?: "light" | "dark"; "data-density"?: "compact" } {
  const { theme, density } = settings
  return {
    ...(theme === "system" ? {} : { "data-theme": theme }),
    ...(density === "compact" ? { "data-density": density } : {}),
  }
}

/**
 * Gives {@link useDeviceSetting} the interface state this browser keeps for the
 * signed-in user, and shows the theme and the density on `<html>`. Render one,
 * below `DataRuntimeProvider`. `firstFrame` is what the server took from the
 * cookie by `firstFrameSettings`; send the same value to the client, so that the
 * first frame repeats the HTML.
 */
export function DeviceSettingsProvider(props: {
  firstFrame?: FirstFrameSettings | undefined
  children?: ReactNode
}) {
  const { firstFrame = INITIAL_SETTINGS, children } = props
  const subject = useDataRuntime()?.subject
  const port = useMemo<Port>(
    () => ({
      store:
        subject === undefined || typeof window === "undefined"
          ? undefined
          : createDeviceStore(window, subject),
      first: subject === undefined ? INITIAL_SETTINGS : firstFrame,
    }),
    [subject, firstFrame]
  )
  return createElement(
    PortContext.Provider,
    { value: port },
    createElement(RootAppearance),
    children
  )
}

/** Пише атрибути на `<html>`: документ малює застосунок, а не постачальник. */
function RootAppearance() {
  const [theme] = useDeviceSetting("theme")
  const [density] = useDeviceSetting("density")
  useLayoutEffect(() => {
    const root = document.documentElement
    const shown = appearanceAttributes({ theme, density })
    for (const name of ["data-theme", "data-density"] as const) {
      const value = shown[name]
      if (value === undefined) root.removeAttribute(name)
      else root.setAttribute(name, value)
    }
  }, [theme, density])
  return null
}

/** A new value, or what makes it of the value stored now. */
type Change<T> = T | ((now: T) => T)

/** Усі вибрані види в сталому порядку; нічого не вибрано — порожньо. */
const scopePart = (selected: SelectedScope): string => {
  const kinds = Object.entries(selected).sort(([a], [b]) => (a < b ? -1 : 1))
  return kinds.length === 0 ? "" : JSON.stringify(kinds)
}

/**
 * One value of the interface state and its setter, as `useState` gives them. The
 * value belongs to the signed-in user and lives in this browser; another tab
 * sees a change at once. `openPages` and `recentRecords` are kept for each selected scope. Throws `TypeError` `ui.device-setting-unknown` for a key
 * out of the table.
 */
export function useDeviceSetting<K extends DeviceSettingKey>(
  key: K
): readonly [DeviceSettings[K], (next: Change<DeviceSettings[K]>) => void] {
  const port = useContext(PortContext)
  if (port === null) {
    throw new Error(
      "useDeviceSetting: there is no DeviceSettingsProvider above. " +
        "The theme, the density and the collapsed menu are kept per user, and the provider knows whose they are. " +
        "Render DeviceSettingsProvider of simetra/ui below DataRuntimeProvider and around AppFrame. (ui.device-settings-missing)"
    )
  }
  return useSettingOf(port, key)
}

const NO_PORT: Port = { store: undefined, first: INITIAL_SETTINGS }

/**
 * {@link useDeviceSetting} for a host an application may render without the
 * provider: there it remembers nothing. Not exported from `simetra/ui`.
 */
export const useKeptSetting = <K extends DeviceSettingKey>(key: K) =>
  useSettingOf(useContext(PortContext) ?? NO_PORT, key)

function useSettingOf<K extends DeviceSettingKey>(
  { store, first }: Port,
  key: K
): readonly [DeviceSettings[K], (next: Change<DeviceSettings[K]>) => void] {
  const { initial, scoped } = formOf(key)
  const selected = useSelectedScope()
  const part = scoped === true ? scopePart(selected) : undefined
  const value = useSyncExternalStore(
    store?.subscribe ?? noStore,
    () => (store === undefined ? initial : store.read(key, part)),
    () => (Object.hasOwn(first, key) ? (first as DeviceSettings)[key] : initial)
  )
  const set = useCallback(
    (next: Change<DeviceSettings[K]>) =>
      store?.write(key, typeof next === "function" ? next : () => next, part),
    [store, key, part]
  )
  return [value, set]
}
