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
  saved: string | null = null
) {
  seen.length = 0
  const given: [unknown, CommandError?][] = []
  function Host() {
    const [value, setValue] = useState<unknown>(saved)
    return createElement(FieldEditor, {
      attribute: catalogEntryAttribute({ name: "at", column: "at", type }),
      value,
      onChange: (...answer: [unknown, CommandError?]) => {
        given.push(answer)
        setValue(answer[0])
      },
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
        createElement(Host)
      )
    )
  )
  const input = container.querySelector("input")!
  const button = () =>
    container.querySelector<HTMLButtonElement>("[data-action=calendar]")
  const day = () => document.querySelector<HTMLElement>("[data-day]")
  return {
    given,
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
    expect(o.given).toEqual([["2027-01-05"]])
    expect(o.input.value).toBe("05.01.2027")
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
    expect(o.input.value).toBe("25.12.2026 14:30:07.120456")
    await o.press()
    await o.pick()
    expect(o.given).toEqual([["2027-01-05T12:30:07.120456Z"]])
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
