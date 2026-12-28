/*
 * Стан інтерфейсу на пристрої: закрита таблиця ключів, форма запису й сховище
 * браузера з копією першого кадру в cookie. Без React
 * (`docs/architecture/interface-settings.md` «Стан інтерфейсу на пристрої»).
 */

import { reportSettingsSchema, type ReportSettings } from "simetra/model"

/** The values of the interface state kept on the device, by the key. */
export interface DeviceSettings {
  /** `system` — as the operating system says. */
  theme: "system" | "light" | "dark"
  density: "regular" | "compact"
  /** The menu of the frame shows icons only. */
  menuCollapsed: boolean
  /** The record pages the user keeps open, in the order of opening. */
  openPages: readonly OpenPage[]
  /** The records opened last, the latest first. */
  recentRecords: readonly RecordRef[]
  /** The tab the user left open in the card of a record, the latest first. */
  cardTabs: readonly CardTab[]
}

/** A record on the device, or an open report: never its name, which only the core reads. */
export interface RecordRef {
  /** The logical name, `"<Kind>.<Name>"`. */
  readonly object: string
  readonly key: string
}

export interface OpenPage extends RecordRef {
  /** The turn of the last visit: the page with the least one is closed first. */
  readonly used: number
  /** Of an open report: what the person chose; `key` tells its pages apart. */
  readonly settings?: ReportSettings
  /** Beside `settings`: the filters the person switched off, with their values. */
  readonly off?: NonNullable<ReportSettings["filters"]>
  /** Of an open report: opened from a cell of another one. */
  readonly derived?: boolean
}

/** `tab` — the id of a form element or of a tab of the platform. */
export interface CardTab extends RecordRef {
  readonly tab: string
}

/** A key of {@link DeviceSettings}; the port refuses any other. */
export type DeviceSettingKey = keyof DeviceSettings

const FIRST_FRAME = ["theme", "density", "menuCollapsed"] as const

/** The settings the server needs for the first frame. */
export type FirstFrameSettings = Readonly<
  Pick<DeviceSettings, (typeof FIRST_FRAME)[number]>
>

/** The most records a list on the device holds. */
export const RECORDS_MAX = 20

interface KeyForm<T> {
  readonly format: number
  readonly initial: T
  /**
   * Збережене — чужий вхід: значення, яке можна взяти, або `undefined`. З
   * переліку записів береться придатне.
   */
  readonly judge: (value: unknown) => T | undefined
  /** Значення своє в кожного вибраного скоупу. */
  readonly scoped?: true
}

const oneOf =
  <const T>(...values: readonly T[]) =>
  (value: unknown): T | undefined =>
    values.find((one) => one === value)

// Довше жодне ім'я чи ключ не буває, а сміття не росте разом зі сховищем.
const TEXT_MAX = 200
const isText = (value: unknown): value is string => {
  if (typeof value !== "string" || value === "" || value.length > TEXT_MAX)
    return false
  try {
    // Непарний сурогат адреси не дає, а кидає вже під час показу.
    encodeURIComponent(value)
    return true
  } catch {
    return false
  }
}

// Черга росте на одиницю за відкриття; більшої чесна вкладка не напише.
const USED_MAX = 1e12

/** Перелік записів: лише названі поля, без повторів, не довший за межу. */
const recordsBy =
  <T extends RecordRef>(
    pick: (ref: RecordRef, from: Record<string, unknown>) => T | undefined
  ) =>
  (value: unknown): readonly T[] | undefined => {
    if (!Array.isArray(value)) return undefined
    const seen = new Set<string>()
    return value
      .flatMap((one: unknown) => {
        if (typeof one !== "object" || one === null) return []
        const from = one as Record<string, unknown>
        const { object, key } = from
        if (!isText(object) || !isText(key)) return []
        const id = `${object} ${key}`
        const record = seen.has(id) ? undefined : pick({ object, key }, from)
        if (record === undefined) return []
        seen.add(id)
        return [record]
      })
      .slice(0, RECORDS_MAX)
  }

const NO_RECORDS: readonly never[] = Object.freeze([])

const KEYS: { readonly [K in DeviceSettingKey]: KeyForm<DeviceSettings[K]> } = {
  theme: {
    format: 1,
    initial: "system",
    judge: oneOf("system", "light", "dark"),
  },
  density: {
    format: 1,
    initial: "regular",
    judge: oneOf("regular", "compact"),
  },
  menuCollapsed: { format: 1, initial: false, judge: oneOf(true, false) },
  openPages: {
    format: 1,
    initial: NO_RECORDS,
    scoped: true,
    judge: recordsBy((ref, { used, settings, off, derived }) => {
      if (!Number.isSafeInteger(used) || (used as number) >= USED_MAX)
        return undefined
      const page = {
        ...{ ...ref, used: used as number },
        ...(derived === true ? { derived } : {}),
      }
      // Хибні налаштування сторінки не забирають: звіт відкриється з першим
      // варіантом.
      if (settings === undefined) return page
      const own = reportSettingsSchema.safeParse(settings)
      if (!own.success) return page
      // Вимкнені відбори судить та сама схема: форма в них однакова.
      const aside = reportSettingsSchema.safeParse({
        ...own.data,
        filters: off,
      })
      const filters = aside.success ? aside.data.filters : undefined
      return {
        ...{ ...page, settings: own.data },
        ...(filters === undefined ? {} : { off: filters }),
      }
    }),
  },
  recentRecords: {
    format: 1,
    initial: NO_RECORDS,
    scoped: true,
    judge: recordsBy((ref) => ref),
  },
  // Скоупу не має: запис і так один, а його вкладки від вибору не залежать.
  cardTabs: {
    format: 1,
    initial: NO_RECORDS,
    judge: recordsBy((ref, { tab }) =>
      isText(tab) ? { ...ref, tab } : undefined
    ),
  },
}
const NAMES = Object.keys(KEYS) as DeviceSettingKey[]

export const INITIAL_SETTINGS: FirstFrameSettings = Object.freeze(
  firstFrameBy((key) => KEYS[key].initial)
)

function firstFrameBy(
  read: (key: (typeof FIRST_FRAME)[number]) => unknown
): FirstFrameSettings {
  return Object.fromEntries(
    FIRST_FRAME.map((key) => [key, read(key)])
  ) as unknown as FirstFrameSettings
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
  const { format, judge } = formOf(key)
  const record = raw === null ? undefined : parsed(raw)
  return record?.format === format ? judge(record.value) : undefined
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
      firstFrameBy((key) => KEYS[key].judge(own[key]) ?? KEYS[key].initial)
    )
  }
  return INITIAL_SETTINGS
}

// ------------------------------------------------------------------- store

// Сховище закрите чи повне: вибір живе до кінця вкладки, також після виходу. Ключ
// запису несе людину, тож чужого звідси не дістати.
const kept = new Map<string, string>()

/** Текст, якого ця збірка не читає, лишається під цією назвою. */
const UNREAD = ":unread"

/** The settings of one user in one browser tab. */
export interface DeviceStore {
  /**
   * `part` — what else the value depends on, such as the selected scope; the
   * same object is returned until the stored text changes.
   */
  read<K extends DeviceSettingKey>(key: K, part?: string): DeviceSettings[K]
  /** `change` gets the value stored now, also by another tab. */
  write<K extends DeviceSettingKey>(
    key: K,
    change: (now: DeviceSettings[K]) => DeviceSettings[K],
    part?: string
  ): void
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
  const nameOf = (key: DeviceSettingKey, part = "") =>
    `simetra:${key}:${subject}${part && `:${part}`}`
  // Розібране — за текстом: перелік лишається тим самим об'єктом, доки його не
  // змінили, інакше кожен кадр бачив би нове значення.
  const parsedBy = new Map<string, { raw: string | null; value: unknown }>()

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
  const read = <K extends DeviceSettingKey>(
    key: K,
    part?: string
  ): DeviceSettings[K] => {
    const name = nameOf(key, part)
    const raw = rawOf(name)
    const before = parsedBy.get(name)
    if (before !== undefined && before.raw === raw)
      return before.value as DeviceSettings[K]
    const value = valueOf(key, raw) ?? formOf(key).initial
    parsedBy.set(name, { raw, value })
    return value
  }

  // Копія для сервера: лише перший кадр і чий він.
  const copy = () => {
    const secure = window.location.protocol === "https:" ? "; Secure" : ""
    const text = JSON.stringify({
      format: COOKIE_FORMAT,
      subject,
      ...firstFrameBy((key) => read(key)),
    })
    window.document.cookie = `${COOKIE}=${encodeURIComponent(text)}; Path=/; Max-Age=${YEAR_S}; SameSite=Lax${secure}`
  }
  const changed = () => {
    for (const listener of [...listeners]) listener()
  }
  const isOwn = (name: string) =>
    !name.endsWith(UNREAD) &&
    NAMES.some((key) => {
      const own = nameOf(key)
      return name === own || name.startsWith(`${own}:`)
    })
  const onStorage = (event: StorageEvent) => {
    // Інша вкладка вибрала пізніше. `null` — сховище очищено цілком.
    if (event.key === null) kept.clear()
    else kept.delete(event.key)
    if (event.key === null || isOwn(event.key)) changed()
  }

  return {
    read,
    write(key, change, part) {
      const name = nameOf(key, part)
      const { format } = formOf(key)
      const before = rawOf(name)
      const known = valueOf(key, before)
      const now = read(key, part)
      const value = change(now)
      if (value === now && (known !== undefined || before === null)) return
      // Новіша збірка ще прочитає своє.
      if (before !== null && known === undefined) put(name + UNREAD, before)
      put(name, JSON.stringify({ format, value }))
      if ((FIRST_FRAME as readonly string[]).includes(key)) copy()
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
