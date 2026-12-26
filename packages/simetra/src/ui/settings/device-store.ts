/*
 * Стан інтерфейсу на пристрої: закрита таблиця ключів, форма запису й сховище
 * браузера з копією першого кадру в cookie. Без React
 * (`docs/architecture/interface-settings.md` «Стан інтерфейсу на пристрої»).
 */

/** The values of the interface state kept on the device, by the key. */
export interface DeviceSettings {
  /** `system` — as the operating system says. */
  theme: "system" | "light" | "dark"
  density: "regular" | "compact"
  /** The menu of the frame shows icons only. */
  menuCollapsed: boolean
}

/** A key of {@link DeviceSettings}; the port refuses any other. */
export type DeviceSettingKey = keyof DeviceSettings

/** The settings the server needs for the first frame. */
export type FirstFrameSettings = Readonly<DeviceSettings>

interface KeyForm<T> {
  readonly format: number
  readonly initial: T
  /** Збережене — чужий вхід: приймається лише те, що названо тут. */
  readonly accepts: (value: unknown) => value is T
}

const oneOf =
  <const T>(...values: readonly T[]) =>
  (value: unknown): value is T =>
    values.includes(value as T)

const KEYS: { readonly [K in DeviceSettingKey]: KeyForm<DeviceSettings[K]> } = {
  theme: {
    format: 1,
    initial: "system",
    accepts: oneOf("system", "light", "dark"),
  },
  density: {
    format: 1,
    initial: "regular",
    accepts: oneOf("regular", "compact"),
  },
  menuCollapsed: { format: 1, initial: false, accepts: oneOf(true, false) },
}
const NAMES = Object.keys(KEYS) as DeviceSettingKey[]

export const INITIAL_SETTINGS: FirstFrameSettings = Object.freeze(
  settingsOf((key) => KEYS[key].initial)
)

function settingsOf(read: (key: DeviceSettingKey) => unknown): DeviceSettings {
  return Object.fromEntries(
    NAMES.map((key) => [key, read(key)])
  ) as unknown as DeviceSettings
}

/** Форма ключа; ключ поза таблицею — відмова. */
export function formOf<K extends DeviceSettingKey>(
  key: K
): KeyForm<DeviceSettings[K]> {
  if (!Object.hasOwn(KEYS, key)) {
    throw new TypeError(
      `useDeviceSetting: "${key}" is not a setting of the interface state. ` +
        "The table of the settings kept on the device is closed, so that every one has a judge of its stored value. " +
        `Use one of: ${NAMES.join(", ")}; a document of the person goes to useSettingsDocument. (ui.device-setting-unknown)`
    )
  }
  return KEYS[key]
}

function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

/** Значення запису; `undefined` — запису немає, він новішого формату чи хибний. */
function valueOf<K extends DeviceSettingKey>(
  key: K,
  raw: string | null
): DeviceSettings[K] | undefined {
  const { format, accepts } = formOf(key)
  const record = raw === null ? undefined : parsed(raw)
  return record?.format === format && accepts(record.value)
    ? record.value
    : undefined
}

// ------------------------------------------------------------------ cookie

const COOKIE = "simetra-interface"
const COOKIE_FORMAT = 1
const YEAR_S = 31_536_000

/**
 * The first-frame settings of `subject` from the `Cookie` header of a request,
 * for the server render; the initial ones without a cookie of this user. Every
 * value is one of a closed list, so it may go to an attribute as it is.
 */
export function firstFrameSettings(
  cookies: string | null | undefined,
  subject: string
): FirstFrameSettings {
  for (const part of (cookies ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=")
    if (name !== COOKIE) continue
    let record: Record<string, unknown> | undefined
    try {
      record = parsed(decodeURIComponent(rest.join("=")))
    } catch {
      // Обірваний `%` у чужому cookie сторінки не валить.
      record = undefined
    }
    // Вибір іншої людини цього браузера — не наш.
    if (record?.format !== COOKIE_FORMAT || record.subject !== subject) continue
    const own = record
    return Object.freeze(
      settingsOf((key) =>
        KEYS[key].accepts(own[key]) ? own[key] : KEYS[key].initial
      )
    )
  }
  return INITIAL_SETTINGS
}

// ------------------------------------------------------------------- store

// Сховище закрите чи повне: вибір живе до кінця вкладки, також після виходу. Ключ
// запису несе людину, тож чужого звідси не дістати.
const kept = new Map<string, string>()

/** The settings of one user in one browser tab. */
export interface DeviceStore {
  read<K extends DeviceSettingKey>(key: K): DeviceSettings[K]
  write<K extends DeviceSettingKey>(key: K, value: DeviceSettings[K]): void
  subscribe(listener: () => void): () => void
}

/**
 * Сховище людини `subject` у вікні `window`. Ключ запису несе `subject`: інша
 * людина цієї ж вкладки чужого не бачить.
 */
export function createDeviceStore(
  window: Window,
  subject: string
): DeviceStore {
  const listeners = new Set<() => void>()
  const nameOf = (key: DeviceSettingKey) => `simetra:${key}:${subject}`

  const rawOf = (name: string): string | null => {
    const own = kept.get(name)
    if (own !== undefined) return own
    try {
      return window.localStorage.getItem(name)
    } catch {
      return null
    }
  }
  const put = (name: string, raw: string) => {
    try {
      window.localStorage.setItem(name, raw)
      kept.delete(name)
    } catch {
      kept.set(name, raw)
    }
  }
  const read: DeviceStore["read"] = (key) =>
    valueOf(key, rawOf(nameOf(key))) ?? formOf(key).initial

  // Копія для сервера: лише перший кадр і чий він.
  const copy = () => {
    const secure = window.location.protocol === "https:" ? "; Secure" : ""
    const text = JSON.stringify({
      format: COOKIE_FORMAT,
      subject,
      ...settingsOf(read),
    })
    window.document.cookie = `${COOKIE}=${encodeURIComponent(text)}; Path=/; Max-Age=${YEAR_S}; SameSite=Lax${secure}`
  }
  const changed = () => {
    for (const listener of [...listeners]) listener()
  }
  const onStorage = (event: StorageEvent) => {
    // Інша вкладка вибрала пізніше. `null` — сховище очищено цілком.
    if (event.key === null) kept.clear()
    else kept.delete(event.key)
    if (event.key === null || NAMES.some((key) => nameOf(key) === event.key))
      changed()
  }

  return {
    read,
    write(key, value) {
      const name = nameOf(key)
      const { format } = formOf(key)
      const before = rawOf(name)
      const known = valueOf(key, before)
      if (known === value) return
      // Новіша збірка ще прочитає своє.
      if (before !== null && known === undefined) put(`${name}:unread`, before)
      put(name, JSON.stringify({ format, value }))
      copy()
      changed()
    },
    subscribe(listener) {
      if (listeners.size === 0) {
        window.addEventListener("storage", onStorage)
        // Cookie міг зникнути чи лишитися від іншої людини.
        copy()
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0)
          window.removeEventListener("storage", onStorage)
      }
    },
  }
}
