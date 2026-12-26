// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, useState } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import type { CatalogEntryAttribute, CommandError } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { FieldEditor, FieldView } from "../field"
import { MessagesProvider } from "../../messages"
import { en } from "../../model/messages"
import { inZone, useProcessZone } from "./zone.support"

useProcessZone("America/New_York")
afterEach(cleanup)

const AT = catalogEntryAttribute({ name: "at", column: "at", type: "DateTime" })

describe("показ DateTime у поясі проєкту", () => {
  it.each<[string, unknown, string]>([
    ["31 грудня за Києвом", "2026-12-31T21:30:00Z", "2026-12-31 23:30"],
    ["уже 1 січня", "2026-12-31T22:30:00+00:00", "2027-01-01 00:30"],
    ["ненульові секунди", "2026-07-15T10:00:10Z", "2026-07-15 13:00:10"],
    ["частка без нулів", "2026-07-15T10:00:07.12Z", "2026-07-15 13:00:07.12"],
    [
      "нульовий хвіст частки",
      "2026-07-15T10:00:07.120000Z",
      "2026-07-15 13:00:07.12",
    ],
    [
      "частка на нульовій секунді",
      "2026-07-15T10:00:00.000456Z",
      "2026-07-15 13:00:00.000456",
    ],
    ["нульова частка", "2026-07-15T10:00:00.000Z", "2026-07-15 13:00"],
    ["null", null, ""],
    ["текст без зсуву — не момент", "2026-03-29T03:30", "2026-03-29T03:30"],
  ])("%s", (_, value, expected) => {
    const { container } = render(
      inZone(createElement(FieldView, { attribute: AT, value }))
    )
    expect(container.textContent).toBe(expected)
  })
})

describe("DateTime, якого ця версія не знає", () => {
  // Значення такого поля сховище не показує: без тексту це порожня дата.
  it.each([null, undefined, "2026-12-31T21:30:00Z"])(
    "value %s: the text says it is unknown, not an empty or a stale date",
    (value) => {
      const { container } = render(
        inZone(
          createElement(FieldView, { attribute: AT, value, unknown: true })
        )
      )
      expect(container.textContent).toBe(en["value.unknown"])
    }
  )
})

describe("DateTime без CatalogProvider", () => {
  const value = "2026-07-15T10:00:00Z"
  it.each([
    ["показ", createElement(FieldView, { attribute: AT, value })],
    [
      "показ порожнього",
      createElement(FieldView, { attribute: AT, value: null }),
    ],
    [
      "поле",
      createElement(FieldEditor, { attribute: AT, value, onChange: () => {} }),
    ],
  ])("%s — помилка з кодом", (_, element) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(() => render(element)).toThrow(/\(ui\.time-zone-missing\)$/)
    spy.mockRestore()
  })
})

/** The field over a host that keeps its value and refusal as a draft does. */
function mounted(attribute: CatalogEntryAttribute, saved: string | null) {
  const given: [value: unknown, error?: CommandError][] = []
  let host!: (value: unknown, error?: CommandError) => void
  function Host() {
    const [draft, setDraft] = useState<{
      value: unknown
      error?: CommandError
    }>({ value: saved })
    host = (value, error) =>
      setDraft(error === undefined ? { value } : { value, error })
    return createElement(FieldEditor, {
      attribute,
      value: draft.value,
      "aria-invalid": draft.error !== undefined || undefined,
      onChange: (...answer: [unknown, CommandError?]) => {
        given.push(answer)
        host(...answer)
      },
    })
  }
  const view = render(inZone(createElement(Host)))
  const input = () => view.container.querySelector("input")!
  // jsdom не знає недописаного: `badInput` тут ставить тест, а справжній
  // браузер перевіряє e2e.
  const partial = (badInput: boolean) =>
    Object.defineProperty(input(), "validity", {
      configurable: true,
      value: { badInput },
    })
  return {
    input,
    given,
    note: () => view.container.querySelector("span")?.textContent ?? null,
    /** The host replaces the value: a re-read, «Take server version», «Cancel». */
    replace: (value: unknown) => act(() => host(value)),
    type(text: string) {
      partial(false)
      fireEvent.change(input(), { target: { value: text } })
    },
    /** One part of a whole date is cleared: the browser gives `""`. */
    clearPart() {
      partial(true)
      fireEvent.change(input(), { target: { value: "" } })
    },
    partial,
  }
}

const refusal = (name: string, reason: string) => ({
  code: "command.invalid",
  reason,
  path: name,
  pathKind: "attribute",
})
const UNFINISHED = refusal("at", "date-unfinished")

describe("поле DateTime: місцевий час ↔ момент", () => {
  it("вводить і показує час проєкту, а не браузера", () => {
    const o = mounted(AT, "2026-07-15T10:00:07.123Z")
    expect(o.input().type).toBe("datetime-local")
    expect(o.input().value).toBe("2026-07-15T13:00:07.123")
    // Правка хвилин не губить секунд і мілісекунд.
    o.type("2026-07-15T13:05:07.123")
    o.type("2026-12-31T23:30")
    expect(o.given).toEqual([
      ["2026-07-15T10:05:07.123Z"],
      ["2026-12-31T21:30:00Z"],
    ])
  })

  it.each([
    ["2026-07-15T10:00:07.120456Z", "2026-07-15T13:00:07.12"],
    ["2026-07-15T10:00:00.000456Z", "2026-07-15T13:00"],
    ["2026-07-15T10:00:00+00:00", "2026-07-15T13:00"],
  ])("%s: змінили й повернули — момент той самий", (saved, local) => {
    const o = mounted(AT, saved)
    expect(o.input().value).toBe(local)
    o.type("2026-08-15T13:00")
    // Браузер віддає той самий час і з нульовими секундами.
    o.type(local === "2026-07-15T13:00" ? `${local}:00` : local)
    expect(o.given).toEqual([["2026-08-15T10:00:00Z"], [saved]])
  })

  it("«взяти серверне» замінює пам'ять: повертається новий момент", () => {
    const o = mounted(AT, "2026-07-15T10:00:07.120456Z")
    o.type("2026-08-15T13:00")
    o.replace("2026-07-15T10:00:07.120999Z")
    o.type("2026-08-15T13:00")
    o.type("2026-07-15T13:00:07.12")
    expect(o.given.at(-1)).toEqual(["2026-07-15T10:00:07.120999Z"])
  })

  it("неіснуючий час — відмова з причиною, введене на місці", () => {
    const o = mounted(AT, "2026-03-28T10:00:00Z")
    o.type("2026-03-29T03:30")
    expect(o.given).toEqual([
      ["2026-03-29T03:30", refusal("at", "time-nonexistent")],
    ])
    expect(o.input().value).toBe("2026-03-29T03:30")
    cleanup()
    // Після розмонтування поле дістає введений текст, а не момент.
    expect(mounted(AT, "2026-03-29T03:30").input().value).toBe(
      "2026-03-29T03:30"
    )
  })

  it("рік, якого момент не має, відхиляє кодек", () => {
    const o = mounted(AT, null)
    o.type("10000-07-15T13:00")
    expect(o.given).toEqual([
      [
        "10000-07-15T13:00",
        { code: "command.invalid", path: "at", pathKind: "attribute" },
      ],
    ])
  })
})

describe("поле DateTime: повторений час", () => {
  const SECOND = "2026-10-25T01:30:00Z"

  it("новий час — перший із двох, зсув видно", () => {
    const o = mounted(AT, null)
    o.type("2026-10-25T03:30")
    expect(o.given).toEqual([["2026-10-25T00:30:00Z"]])
    expect(o.note()).toContain("UTC+3")
    o.type("2026-10-25T04:30")
    expect(o.note()).not.toContain("UTC")
  })

  it.each<[string, (o: ReturnType<typeof mounted>) => void]>([
    ["стерли хвилини", (o) => o.clearPart()],
    // Чернетка вже тримає момент з іншим зсувом.
    [
      "через однозначний час",
      (o) => {
        o.type("2026-10-25T02:30")
        expect(o.given).toEqual([["2026-10-24T23:30:00Z"]])
      },
    ],
  ])("%s другого 03:30 і набрали 45 — другий 03:45", (_, before) => {
    const o = mounted(AT, SECOND)
    expect(o.note()).toContain("UTC+2")
    before(o)
    o.type("2026-10-25T03:45")
    expect(o.given.at(-1)).toEqual(["2026-10-25T01:45:00Z"])
  })
})

describe.each<[string, CatalogEntryAttribute, string, string, string]>([
  [
    "DateTime",
    AT,
    "2026-07-15T10:00:00Z",
    "2026-07-15T13:00",
    "2026-08-15T13:00",
  ],
  [
    "Date",
    catalogEntryAttribute({ name: "at", column: "at", type: "Date" }),
    "2026-07-15",
    "2026-07-15",
    "2026-08-15",
  ],
])("недописана дата: %s", (_, attribute, saved, local, other) => {
  it("стерли частину — відмова з попереднім значенням, набране не чіпають", () => {
    const o = mounted(attribute, saved)
    o.clearPart()
    expect(o.given).toEqual([[saved, UNFINISHED]])
    // Повернене значення затерло б решту набраного.
    expect(o.input().value).toBe("")
    fireEvent.blur(o.input())
    expect(o.given).toHaveLength(1)
    o.type(other)
    expect(o.given).toHaveLength(2)
    expect(o.given[1]).toHaveLength(1)
    expect(o.input().value).toBe(other)
  })

  it.each<[string, (input: HTMLInputElement) => void]>([
    ["втрата фокуса", (input) => void fireEvent.blur(input)],
    [
      "Ctrl",
      (input) =>
        void fireEvent.keyDown(input, { key: "Control", ctrlKey: true }),
    ],
    [
      "⌘",
      (input) => void fireEvent.keyDown(input, { key: "Meta", metaKey: true }),
    ],
    [
      "Alt",
      (input) => void fireEvent.keyDown(input, { key: "Alt", altKey: true }),
    ],
    ["Enter", (input) => void fireEvent.keyDown(input, { key: "Enter" })],
  ])("порожнє поле, дописане частково: %s дає відмову", (_n, leave) => {
    const o = mounted(attribute, null)
    leave(o.input())
    expect(o.given).toEqual([])
    o.partial(true)
    // Доки людина набирає, відмови немає.
    fireEvent.keyDown(o.input(), { key: "1" })
    fireEvent.keyUp(o.input(), { key: "1" })
    expect(o.given).toEqual([])
    leave(o.input())
    expect(o.given).toEqual([[null, UNFINISHED]])
  })

  it("стерли все — null без відмови, доки фокус іще в полі", () => {
    const o = mounted(attribute, saved)
    o.clearPart()
    // Далі браузер події зміни не дає: значення вже було `""`.
    o.partial(false)
    fireEvent.keyUp(o.input(), { key: "Backspace" })
    expect(o.given).toEqual([[saved, UNFINISHED], [null]])
  })

  it("«скасувати» повертає збережене й прибирає набране", () => {
    const o = mounted(attribute, saved)
    o.clearPart()
    o.replace(saved)
    expect(o.input().value).toBe(local)

    cleanup()
    const empty = mounted(attribute, null)
    empty.partial(true)
    fireEvent.blur(empty.input())
    const typed = empty.input()
    empty.replace(null)
    // Порожнє значення набраних частин не стирає: їх стирає новий елемент.
    expect(empty.input()).not.toBe(typed)
  })

  it("чуже значення замінює недописане", () => {
    const o = mounted(attribute, null)
    o.partial(true)
    fireEvent.blur(o.input())
    o.replace(saved)
    expect(o.input().value).toBe(local)
  })
})

describe("назва поясу біля поля", () => {
  const field = createElement(FieldEditor, {
    attribute: AT,
    value: "2026-12-31T21:30:00Z",
    onChange: () => {},
    "aria-describedby": "why",
  })
  const note = (timezone: string) => {
    const { container } = render(inZone(field, timezone))
    return container.querySelector("span")
  }

  it("є лише тоді, коли пояс браузера інший, і описує поле", () => {
    const shown = note("Europe/Kyiv")
    expect(shown?.textContent).toBe("Europe/Kyiv")
    expect(
      document.querySelector("input")!.getAttribute("aria-describedby")
    ).toBe(`why ${shown!.id}`)
    cleanup()
    expect(note("America/New_York")).toBeNull()
    expect(
      document.querySelector("input")!.getAttribute("aria-describedby")
    ).toBe("why")
  })

  /** A browser that cannot tell its own zone: the engine then rejects it. */
  function withBrowserZone(zone: string, run: () => void) {
    const { DateTimeFormat } = Intl
    class Unknown extends DateTimeFormat {
      readonly #own: boolean
      constructor(locale?: string, options?: Intl.DateTimeFormatOptions) {
        super(locale, options)
        this.#own = options?.timeZone === undefined
      }
      override resolvedOptions() {
        const options = super.resolvedOptions()
        return this.#own ? { ...options, timeZone: zone } : options
      }
    }
    Intl.DateTimeFormat = Unknown as unknown as typeof DateTimeFormat
    try {
      run()
    } finally {
      Intl.DateTimeFormat = DateTimeFormat
    }
  }

  it("браузер не знає свого поясу — назву поясу проєкту видно", () => {
    withBrowserZone("Etc/Unknown", () =>
      expect(note("Europe/Kyiv")?.textContent).toBe("Europe/Kyiv")
    )
  })

  it("пояс проєкту, невідомий рушію, лишається помилкою", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const empty = createElement(FieldEditor, {
      attribute: AT,
      value: null,
      onChange: () => {},
    })
    expect(() => render(inZone(empty, "Mars/Olympus"))).toThrow(RangeError)
    spy.mockRestore()
  })

  it("немає, коли різниться лише написання", () => {
    // Історичне ім'я того самого поясу.
    expect(note("US/Eastern")).toBeNull()
    cleanup()
    // Рушій, що лишає імена як є (WebKit 27): рівність знає лише `Temporal`.
    const { DateTimeFormat } = Intl
    class KeptNames extends DateTimeFormat {
      readonly #zone: string | undefined
      constructor(locale?: string, options?: Intl.DateTimeFormatOptions) {
        super(locale, options)
        this.#zone = options?.timeZone
      }
      override resolvedOptions() {
        const options = super.resolvedOptions()
        return { ...options, timeZone: this.#zone ?? options.timeZone }
      }
    }
    class ZonedDateTime {
      constructor(
        _at: bigint,
        readonly zone: string
      ) {}
      equals(other: ZonedDateTime) {
        return this.zone === "America/New_York" && other.zone === "US/Eastern"
      }
    }
    Intl.DateTimeFormat = KeptNames as unknown as typeof DateTimeFormat
    vi.stubGlobal("Temporal", { ZonedDateTime })
    try {
      expect(note("US/Eastern")).toBeNull()
      cleanup()
      expect(note("Europe/Kyiv")?.textContent).toBe("Europe/Kyiv")
    } finally {
      vi.unstubAllGlobals()
      Intl.DateTimeFormat = DateTimeFormat
    }
  })

  it.each([
    ["en", "2026-12-31 23:3075,000.00"],
    ["uk", "31.12.2026 23:3075\u00a0000,00"],
  ])(
    "HTML сервера дорівнює кадру гідратації (%s); назва з'являється після неї",
    async (locale, shown) => {
      const page = inZone(
        createElement(
          MessagesProvider,
          { locale },
          field,
          createElement(FieldView, {
            attribute: AT,
            value: "2026-12-31T21:30:00Z",
          }),
          createElement(FieldView, {
            attribute: catalogEntryAttribute({ type: "Numeric", scale: 2 }),
            value: "75000.00",
          })
        )
      )
      process.env.TZ = "Asia/Tokyo"
      const container = document.createElement("div")
      container.innerHTML = renderToString(page)
      process.env.TZ = "America/New_York"
      expect(container.textContent).toBe(shown)
      expect(container.querySelector("input")!.value).toBe("2026-12-31T23:30")
      const errors: unknown[] = []
      const spy = vi
        .spyOn(console, "error")
        .mockImplementation((...error) => void errors.push(error))
      const root = await act(async () =>
        hydrateRoot(container, page, {
          onRecoverableError: (error) => void errors.push(error),
        })
      )
      expect(errors).toEqual([])
      expect(container.textContent).toBe(`Europe/Kyiv${shown}`)
      await act(async () => root.unmount())
      spy.mockRestore()
    }
  )
})
