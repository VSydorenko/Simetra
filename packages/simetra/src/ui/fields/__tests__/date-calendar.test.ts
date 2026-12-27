// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CommandError } from "simetra/model"
import { clientCatalog } from "../../../data/__tests__/support"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import type { CalendarProps, CalendarSource } from "../../calendar-source"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { FieldEditor } from "../field"

// Стани кнопки календаря й вибір дня. Справжній календар, фокус і `Esc` —
// в e2e: тут замість нього пробний модуль.

afterEach(cleanup)

const seen: CalendarProps[] = []
function Calendar(props: CalendarProps) {
  seen.push(props)
  return createElement(
    "button",
    { "data-day": "", onClick: () => props.onPick("2027-01-05") },
    "day"
  )
}
const loaded = { Calendar }
const flush = () => act(async () => void (await Promise.resolve()))

function mounted(
  source: CalendarSource | undefined,
  type: "Date" | "DateTime" = "Date",
  saved: string | null = null,
  onKeyDown?: (event: { key: string }) => void,
  over: Partial<Parameters<typeof catalogEntryAttribute>[0]> = {}
) {
  seen.length = 0
  const given: [unknown, CommandError?, boolean?][] = []
  /** Завершення правки: день календаря чи `onCommit`. */
  const completed: string[] = []
  function Host() {
    const [value, setValue] = useState<unknown>(saved)
    return createElement(FieldEditor, {
      attribute: catalogEntryAttribute({
        name: "at",
        column: "at",
        type,
        ...over,
      }),
      value,
      onChange: (...answer: [unknown, CommandError?, boolean?]) => {
        given.push(answer)
        if (answer[2] === true) completed.push("done")
        setValue(answer[0])
      },
      onCommit: () => void completed.push("commit"),
    })
  }
  const { container } = render(
    createElement(
      MessagesProvider,
      { locale: "uk" },
      createElement(
        CatalogProvider,
        {
          catalog: { ...clientCatalog(), timezone: "Europe/Kyiv" },
          calendar: source,
        },
        createElement("div", { onKeyDown }, createElement(Host))
      )
    )
  )
  const input = container.querySelector("input")!
  const button = () =>
    container.querySelector<HTMLButtonElement>("[data-action=calendar]")
  const day = () => document.querySelector<HTMLElement>("[data-day]")
  return {
    given,
    completed,
    input,
    button,
    day,
    status: () => container.querySelector("[role=status]")?.textContent,
    type: (text: string) =>
      act(() => void fireEvent.change(input, { target: { value: text } })),
    press: async () => {
      act(() => void fireEvent.click(button()!))
      await flush()
    },
    pick: async () => {
      act(() => void fireEvent.click(day()!))
      await flush()
    },
  }
}

describe("кнопка календаря", () => {
  it("без календаря застосунку її немає, а Alt+↓ лишається браузерові", () => {
    const o = mounted(undefined)
    expect(o.button()).toBeNull()
    expect(fireEvent.keyDown(o.input, { key: "ArrowDown", altKey: true })).toBe(
      true
    )
    o.type("25.12.2026")
    expect(o.given).toEqual([["2026-12-25"]])
  })

  it("вантажить з першим натиском і раз; поза Tab, з назвою", async () => {
    const source = vi.fn(() => Promise.resolve(loaded))
    const o = mounted(source, "Date", "2026-12-25")
    expect(source).not.toHaveBeenCalled()
    expect(o.button()!.tabIndex).toBe(-1)
    expect(o.button()!.getAttribute("aria-label")).toBe("Відкрити календар")
    await o.press()
    expect(seen[0]).toMatchObject({
      value: "2026-12-25",
      locale: "uk",
      timezone: "Europe/Kyiv",
    })
    await o.pick()
    expect(o.day()).toBeNull()
    expect(o.given).toEqual([["2027-01-05", undefined, true]])
    expect(o.input.value).toBe("05.01.2027")
    // Фокус вертається в поле: вихід із нього вдруге не завершує.
    act(() => void fireEvent.blur(o.input))
    expect(o.completed).toEqual(["done"])
    await o.press()
    expect(o.day()).not.toBeNull()
    expect(source).toHaveBeenCalledTimes(1)
  })

  it.each<[string, (o: ReturnType<typeof mounted>) => void]>([
    ["набирає далі", (o) => o.type("25")],
    [
      "взялася за інше поле, а це мишею не фокусувала",
      () => act(() => void fireEvent.focusIn(document.body)),
    ],
    [
      "натиснула деінде",
      () => act(() => void fireEvent.pointerDown(document.body)),
    ],
  ])("людина %s — пізній календар не відкривається", async (_, goOn) => {
    let finish: (module: typeof loaded) => void = () => {}
    const o = mounted(() => new Promise((done) => (finish = done)))
    await o.press()
    expect(o.button()!.getAttribute("aria-busy")).toBe("true")
    goOn(o)
    expect(o.button()!.getAttribute("aria-busy")).toBeNull()
    await act(async () => finish(loaded))
    expect(o.day()).toBeNull()
  })

  it("другий натиск кнопки закриває календар", async () => {
    const o = mounted(() => Promise.resolve(loaded))
    await o.press()
    expect(o.day()).not.toBeNull()
    await o.press()
    expect(o.day()).toBeNull()
  })

  it("не завантажився — слова й повтор, а поле працює", async () => {
    const source = vi
      .fn<CalendarSource>()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue(loaded)
    const o = mounted(source)
    await o.press()
    expect(o.status()).toContain("Календар не завантажився.")
    expect(o.button()!.getAttribute("aria-label")).toContain("Повторити")
    o.type("25.12.2026")
    expect(o.given.at(-1)).toEqual(["2026-12-25"])
    await o.press()
    expect(o.day()).not.toBeNull()
    expect(o.status()).toBe("")
  })
})

describe("вибір дня в полі з часом", () => {
  it("лишає час", async () => {
    const o = mounted(
      () => Promise.resolve(loaded),
      "DateTime",
      "2026-12-25T12:30:07.120456Z"
    )
    expect(o.input.value).toBe("25.12.2026 14:30:07")
    await o.press()
    await o.pick()
    expect(o.given).toEqual([["2027-01-05T12:30:07.120456Z"]])
  })

  const clock = () =>
    document.querySelector<HTMLInputElement>('[aria-label="Час"]')
  const done = () =>
    [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Готово"
    )!
  const enter = async (text: string) =>
    act(() => void fireEvent.change(clock()!, { target: { value: text } }))

  it("день вікна не закриває; час із вікна йде в поле; «Готово» закриває", async () => {
    const o = mounted(() => Promise.resolve(loaded), "DateTime")
    await o.press()
    await o.pick()
    expect(o.day()).not.toBeNull()
    await enter("915")
    await enter("0915")
    expect(o.given.at(-1)).toEqual(["2027-01-05T07:15:00Z"])
    // День і час — одна правка: її завершує вікно, коли закривається.
    expect(o.completed).toEqual([])
    await act(async () => void fireEvent.click(done()))
    expect(o.day()).toBeNull()
    act(() => void fireEvent.blur(o.input))
    expect(o.completed).toEqual(["commit"])
    expect(o.input.value).toBe("05.01.2027 09:15")
  })

  it("відкрили й «Готово» без правки — запису немає", async () => {
    const o = mounted(
      () => Promise.resolve(loaded),
      "DateTime",
      "2026-12-25T12:30:07.120456Z"
    )
    await o.press()
    expect(clock()!.value).toBe("14:30:07")
    await act(async () => void fireEvent.click(done()))
    expect(o.given).toEqual([])
    expect(o.completed).toEqual([])
    await o.press()
    await enter("14:31")
    await enter("14:30:07")
    expect(o.given.at(-1)).toEqual(["2026-12-25T12:30:07.120456Z"])
  })

  const press = (element: HTMLElement) =>
    act(async () => void fireEvent.click(element))
  const AUTOTIME = { autotime: true, required: false } as const

  it.each([
    ["DateTime", {}],
    ["дата з autotime", AUTOTIME],
  ])(
    "%s: час без дня тримає поле, вікно бачить його знову, день доповнює",
    async (_, over) => {
      const o = mounted(
        () => Promise.resolve(loaded),
        "DateTime",
        null,
        undefined,
        over
      )
      await o.press()
      await enter("0915")
      expect(o.given.at(-1)![1]).toMatchObject({ reason: "date-unfinished" })
      await press(done())
      await o.press()
      expect(o.input.value).toBe("09:15")
      expect(clock()!.value).toBe("09:15")
      await o.pick()
      expect(o.given.at(-1)).toEqual(["2027-01-05T07:15:00Z"])
      // День без часу не пішов жодного разу: час людина вже набрала.
      expect(o.given.map(([value]) => value)).not.toContain("2027-01-05")
    }
  )

  it("час без дня змінюють у вікні, відкритому знову", async () => {
    const o = mounted(() => Promise.resolve(loaded), "DateTime")
    await o.press()
    await enter("9:15")
    await press(done())
    await o.press()
    expect(clock()!.value).toBe("9:15")
    await enter("10:20")
    await press(done())
    expect(o.input.value).toBe("10:20")
    await o.press()
    expect(clock()!.value).toBe("10:20")
  })

  it("час поруч із днем, якого немає, не губиться", async () => {
    const o = mounted(
      () => Promise.resolve(loaded),
      "DateTime",
      null,
      undefined,
      AUTOTIME
    )
    o.type("31.02.2026")
    await o.press()
    await enter("10:20")
    await press(done())
    expect(o.input.value).toBe("31.02.2026 10:20")
    expect(o.given.at(-1)![1]).toMatchObject({ reason: "date-nonexistent" })
    await o.press()
    expect(clock()!.value).toBe("10:20")
    await o.pick()
    expect(o.given.at(-1)).toEqual(["2027-01-05T08:20:00Z"])
  })

  it("набране у вікні лишається як є, а поле бере запис із двокрапкою", async () => {
    const o = mounted(() => Promise.resolve(loaded), "DateTime")
    await o.press()
    for (const [typed, written] of [
      ["0", "0:"],
      ["09", "09:"],
      ["091", "09:1"],
      ["0915", "09:15"],
      ["091530", "09:15:30"],
    ] as const) {
      await enter(typed)
      expect(clock()!.value).toBe(typed)
      expect(o.input.value).toBe(written)
    }
    for (const no of ["09.15", "9h", "9 15"]) {
      await enter(no)
      expect(clock()!.value).toBe("091530")
    }
    await enter("")
    expect(o.given.at(-1)).toEqual([null])
  })

  it.each([
    ["без дня: стерта цифра години", "", "9:15", ":15", ":15"],
    ["без дня: 0 перед недописаним", "", "91:5", "091:5", "091:5"],
    ["без дня: вставка з пропуском", "", "", "09:15 ", "09:15"],
    ["з днем: вставка з пропуском", "25.12.2026", "", " 09:15 ", "09:15"],
  ])("вікно бере правку, %s", async (_, day, before, typed, written) => {
    const o = mounted(() => Promise.resolve(loaded), "DateTime")
    if (day !== "") o.type(day)
    await o.press()
    if (before !== "") await enter(before)
    await enter(typed)
    expect(clock()!.value).toBe(typed)
    expect(o.input.value).toBe(day === "" ? written : `${day} ${written}`)
  })

  it.each(["", "25.12.2026"])(
    "три цифри, відкриті вікном знову, — цифри: 0 спереду дописує час (день «%s»)",
    async (day) => {
      const o = mounted(() => Promise.resolve(loaded), "DateTime")
      if (day !== "") o.type(day)
      await o.press()
      await enter("915")
      await press(done())
      await o.press()
      expect(clock()!.value).toBe("915")
      await enter(`0${clock()!.value}`)
      expect(o.input.value).toBe(day === "" ? "09:15" : `${day} 09:15`)
    }
  )

  it("недописаний у вікні час без дня не стає голим днем", async () => {
    const o = mounted(
      () => Promise.resolve(loaded),
      "DateTime",
      null,
      undefined,
      AUTOTIME
    )
    await o.press()
    await enter("09")
    await press(done())
    await o.press()
    await o.pick()
    expect(o.input.value).toBe("05.01.2027 09:")
    expect(o.given.at(-1)![1]).toMatchObject({ reason: "date-unfinished" })
  })

  it.each(["0512", "25", "091530"])(
    "самі цифри %s, набрані в полі, — не час: вибраний день їх замінює",
    async (typed) => {
      const o = mounted(
        () => Promise.resolve(loaded),
        "DateTime",
        null,
        undefined,
        AUTOTIME
      )
      o.type(typed)
      await o.press()
      expect(clock()!.value).toBe("")
      await o.pick()
      expect(o.given.at(-1)).toEqual(["2027-01-05"])
      expect(o.input.value).toBe("05.01.2027")
    }
  )

  it("клавіші поля часу не доходять до предків, крім сполучень; Enter і Esc закривають лише вікно", async () => {
    const heard: string[] = []
    const o = mounted(
      () => Promise.resolve(loaded),
      "DateTime",
      null,
      (e) => heard.push(e.key)
    )
    await o.press()
    act(() => void fireEvent.keyDown(clock()!, { key: "ArrowDown" }))
    act(() => void fireEvent.keyDown(clock()!, { key: "s", ctrlKey: true }))
    expect(heard).toEqual(["s"])
    await act(async () => void fireEvent.keyDown(clock()!, { key: "Enter" }))
    expect(clock()).toBeNull()
    await o.press()
    await act(async () => void fireEvent.keyDown(clock()!, { key: "Escape" }))
    expect(clock()).toBeNull()
    expect(heard).toEqual(["s"])
  })

  it("поле Date часу й «Готово» не має", async () => {
    const o = mounted(() => Promise.resolve(loaded), "Date")
    await o.press()
    expect(clock()).toBeNull()
    await o.pick()
    expect(o.day()).toBeNull()
  })

  it("без часу — дата й місце для часу, з відмовою «не дописано»", async () => {
    const o = mounted(() => Promise.resolve(loaded), "DateTime")
    await o.press()
    await o.pick()
    expect(o.input.value).toBe("05.01.2027 ")
    expect(o.given.at(-1)![1]).toMatchObject({ reason: "date-unfinished" })
    o.type("05.01.2027 0915")
    expect(o.given.at(-1)).toEqual(["2027-01-05T07:15:00Z"])
  })
})
