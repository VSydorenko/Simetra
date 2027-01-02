// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import { en } from "../../model/messages"
import {
  field,
  opened,
  OWNER,
  SECOND_OWNER,
} from "../../table-settings/__tests__/filter.support"

/** Поля відбору над таблицею: набране, вікно, заходи й рядок. */

type Opened = Awaited<ReturnType<typeof opened>>

beforeEach(
  // Фокус вікон іде кадрами, тож кадри справжні.
  () => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
)
const runtimes: Opened["runtime"][] = []
afterEach(() => {
  cleanup()
  for (const one of runtimes.splice(0)) one.dispose()
  vi.useRealTimers()
})

async function start(options?: Parameters<typeof opened>[0]) {
  const o = await opened(options)
  runtimes.push(o.runtime)
  return o
}

const NAME = field("name", "contains")
const AMOUNT = field("amount", "range")
const DUE = field("due", "range")
const STATUS = field("status", "in")
const DONE = field("done", "eq")
const OWNERS = field("owner", "in")

const focused = () => document.activeElement as HTMLElement
const esc = async () => {
  act(pressEscape)
  await settleFocus()
}
/** Поля введення з набраним: прихованих Base UI тут немає. */
const inputsIn = (root: ParentNode) => [
  ...root.querySelectorAll<HTMLInputElement>("input:not([aria-hidden=true])"),
]
const typeIn = async (input: HTMLInputElement, value: string) => {
  await act(async () => input.focus())
  await act(async () => void fireEvent.change(input, { target: { value } }))
}
/** Рядки відкритого переліку позначок; `*` — позначений. */
const options = (o: Opened) =>
  [...o.popup()!.querySelectorAll("[role=option]")].map(
    (one) =>
      (one.getAttribute("aria-selected") === "true" ? "*" : "") +
      one.textContent
  )
const option = (o: Opened, label: string) =>
  [...o.popup()!.querySelectorAll("[role=option]")].find(
    (one) => one.textContent === label
  )!
const key = (name: string) =>
  act(async () => void fireEvent.keyDown(focused(), { key: name }))
/** Натиск миші, як у браузері: подія натиску йде раніше за перехід фокуса. */
const pressOn = (element: HTMLElement) =>
  act(async () => {
    fireEvent.pointerDown(element, { pointerType: "mouse" })
    if (element.tabIndex >= 0) element.focus()
    else focused().blur()
    element.click()
  })
/** Чому набране в полі не діє: словами для диктора. */
const reasonOf = (o: Opened, name: string) => {
  const control = o
    .field(name)
    .querySelector<HTMLElement>("[aria-describedby]:not(.simetra-chip__remove)")
  return (control?.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join("")
}
const over = (o: Opened, name: string) =>
  o.table().querySelector(`[data-note="${name}"]`)?.textContent
/** Рядок під кнопками: поля, мітки й «Скинути відбір» у порядку `Tab`. */
const row = (o: Opened) =>
  [
    ...(o.table().querySelector('[data-region="conditions-row"]')?.children ??
      []),
  ].map(
    (one) =>
      (one as HTMLElement).dataset.screenField ??
      (one as HTMLElement).dataset.filter ??
      (one as HTMLElement).dataset.action
  )
const lastSection = (o: Opened) =>
  o.settings()!.querySelector('[role=tab][aria-selected="true"]')!.textContent

describe("what fits acts when the person goes on", () => {
  it.each<[string, (o: Opened) => unknown]>([
    ["the field is left", (o) => o.goAway()],
    [
      "Enter",
      () =>
        act(async () => void fireEvent.keyDown(focused(), { key: "Enter" })),
    ],
    ["the window is opened", (o) => o.open()],
  ])("%s: at once, and once", async (_, goOn) => {
    const o = await start({ fields: [NAME] })
    await o.typeOver("name", "bolt")
    expect(o.latest()).toEqual({})
    await goOn(o)
    expect(o.latest()).toEqual({ name: { contains: "bolt" } })
    await o.pause()
    expect(o.replaced).toEqual([false])
  })

  it("the card shows the same value, and what is typed there stands in the field", async () => {
    const o = await start({ fields: [NAME] })
    await o.typeOver("name", "bolt")
    await o.open()
    expect(o.lines()).toEqual(["name"])
    expect(o.input("name").value).toBe("bolt")
    await o.type("name", "nut")
    await esc()
    expect(o.field("name").querySelector("input")!.value).toBe("nut")
    expect(o.latest()).toEqual({ name: { contains: "nut" } })
  })

  it("typing waits for the pause; a choice from the list does not", async () => {
    const o = await start({ fields: [AMOUNT, STATUS] })
    await o.typeOver("amount", "5")
    expect(o.latest()).toEqual({})
    await o.pause()
    expect(o.latest()).toEqual({ amount: { from: "5" } })
    await o.press(o.value("status"))
    await o.press(option(o, "Open"))
    expect(o.latest()).toEqual({
      amount: { from: "5" },
      status: { in: ["Open"] },
    })
    expect(o.value("status").textContent).toBe("status: Open")
  })

  it("«is empty» is the press itself", async () => {
    const o = await start({ fields: [field("due", "empty")] })
    expect(o.replaced).toEqual([])
    expect(o.value("due").textContent).toBe(`due: ${en["filter.anyTime"]}`)
    await o.press(o.value("due"))
    expect(o.latest()).toEqual({ due: { empty: true } })
    await o.press(o.value("due"))
    expect(o.latest()).toEqual({})
  })
})

describe("what is not finished", () => {
  it("a value that does not fit says why over the table, and the last good one acts", async () => {
    const o = await start({
      fields: [AMOUNT],
      filter: { amount: { from: "10" } },
    })
    await o.typeOver("amount", "abc")
    await o.pause()
    expect(over(o, "amount")).toBeUndefined()
    await o.goAway()
    expect(o.latest()).toEqual({ amount: { from: "10" } })
    expect(over(o, "amount")).toBe(en["filter.refused"])
    expect(reasonOf(o, "amount")).toBe(en["filter.refused"])
    expect(o.field("amount").querySelectorAll('[role="status"]')).toHaveLength(
      1
    )
    await o.typeOver("amount", "20")
    expect(over(o, "amount")).toBeUndefined()
  })

  it("a day stands with its reason after `Esc`, other rows and «Back»; the window takes what is in force", async () => {
    const o = await start({ fields: [DUE, DONE] })
    await o.press(o.value("due"))
    await typeIn(inputsIn(o.popup()!)[0]!, "2026-1")
    await esc()
    expect(o.popup()).toBeUndefined()
    expect(focused()).toBe(o.value("due"))
    const stands = async () => {
      expect(reasonOf(o, "due")).toBe(en["value.dateUnfinished"])
      expect(over(o, "due")).toBe(en["value.dateUnfinished"])
      await o.press(o.value("due"))
      expect(inputsIn(o.popup()!)[0]!.value).toBe("2026-1")
      expect(over(o, "due")).toBeUndefined()
      await esc()
    }
    await stands()
    await o.visit({ done: { eq: true } })
    await stands()
    await o.back()
    await stands()

    await o.open()
    expect(over(o, "due")).toBeUndefined()
    expect(o.input("due").value).toBe("")
    expect(reasonOf(o, "due")).toBe("")
    await esc()
    expect(reasonOf(o, "due")).toBe("")
    await o.press(o.value("due"))
    await typeIn(inputsIn(o.popup()!)[0]!, "2026-12-05")
    await esc()
    expect(o.latest()).toEqual({ due: { from: "2026-12-05" } })
  })

  it("a text of the search in the card stands with its reason when the address takes another value", async () => {
    const o = await start({ filter: { owner: { in: [OWNER] } } })
    await o.open()
    const search = () => o.input("owner")
    await act(async () => search().focus())
    await act(
      async () =>
        void fireEvent.input(search(), {
          target: { value: "zz" },
          inputType: "insertText",
        })
    )
    await o.pause()
    await o.goAway()
    await settleFocus()
    const reason = () =>
      o.card("owner")!.querySelector(".simetra-field__error")!.textContent
    expect(reason()).toBe(en["ref.notChosen"])
    await o.visit({ owner: { in: [OWNER, SECOND_OWNER] } })
    expect(search().value).toBe("zz")
    expect(reason()).toBe(en["ref.notChosen"])
  })

  it("a day not finished in the card stays when another section and then the field is pressed", async () => {
    const o = await start({ fields: [DUE], hasChoice: true })
    await o.open()
    await o.type("due", "2026-1")
    await o.tab("columns")
    expect(o.field("due").querySelector("input")).toBeNull()
    await o.press(o.value("due"))
    expect(lastSection(o)).toBe("Filter")
    expect(o.card("due")!.contains(focused())).toBe(true)
    expect(o.input("due").value).toBe("2026-1")
    expect(o.popup()).toBeUndefined()
    await esc()
    // Вікно закрите: фокус вертається в поле, з якого його покликали.
    expect(focused()).toBe(o.value("due"))
  })

  it("clearing takes it away too, and the focus stays in the field", async () => {
    const o = await start({ fields: [DUE, NAME] })
    await o.press(o.value("due"))
    await typeIn(inputsIn(o.popup()!)[0]!, "2026-1")
    await esc()
    const clear = (name: string) =>
      o.press(o.field(name).querySelector(".simetra-chip__remove")!)
    await clear("due")
    expect(reasonOf(o, "due")).toBe("")
    expect(focused()).toBe(o.value("due"))
    await o.press(o.value("due"))
    expect(inputsIn(o.popup()!)[0]!.value).toBe("")
    await esc()
    await o.typeOver("name", "bolt")
    await o.pause()
    await clear("name")
    expect(o.latest()).toEqual({})
    expect(focused()).toBe(o.field("name").querySelector("input"))
    expect(o.field("name").querySelector(".simetra-chip__remove")).toBeNull()
  })

  // Своє поле питає «містить», а в адресі інший вид: після очищення це вже інші
  // редактори, і фокус мав би зникнути разом зі старими.
  it.each<[string, object, (o: Opened) => HTMLElement]>([
    [
      "«×», when it has the focus",
      { starts: "bo" },
      (o) => o.field("name").querySelector(".simetra-chip__remove")!,
    ],
    [
      "«×» of «is empty»",
      { empty: true },
      (o) => o.field("name").querySelector(".simetra-chip__remove")!,
    ],
    ["the press of «is empty»", { empty: true }, (o) => o.value("name")],
  ])(
    "%s clears a condition of another kind: the focus stays in the field",
    async (_, condition, control) => {
      const o = await start({
        fields: [NAME, DUE],
        filter: { name: condition },
      })
      await act(async () => control(o).focus())
      await o.press(control(o))
      const input = o.field("name").querySelector("input")!
      expect(input.placeholder).toBe(en["filter.contains"])
      expect(focused()).toBe(input)
      expect(o.latest()).toEqual({})
    }
  )

  it("«×» that the browser gives no focus to leads into the field all the same", async () => {
    const o = await start({
      fields: [NAME],
      filter: { name: { contains: "bo" } },
    })
    await o.press(o.field("name").querySelector(".simetra-chip__remove")!)
    expect(focused()).toBe(o.field("name").querySelector("input"))
  })

  it("an empty field of the excluded says so: «all» would promise the opposite", async () => {
    const o = await start({ fields: [field("status", "except"), OWNERS] })
    expect(o.value("status").textContent).toContain(en["filter.except"])
    expect(o.value("status").textContent).not.toContain(en["filter.any"])
    expect(o.value("owner").textContent).toContain(en["filter.any"])
  })

  it("the content is mounted by the first opening", async () => {
    const o = await start({ fields: [DUE, STATUS, DONE, OWNERS] })
    expect(document.querySelectorAll(".simetra-popover")).toHaveLength(0)
    await o.press(o.value("status"))
    expect(document.querySelectorAll(".simetra-popover")).toHaveLength(1)
  })
})

describe("the history: each visit is an entry of its own", () => {
  it("two fields one after another, and the same one again", async () => {
    const o = await start({ fields: [NAME, AMOUNT] })
    await o.typeOver("name", "bolt")
    await o.pause()
    await o.typeOver("name", "bolts")
    await o.pause()
    expect(o.replaced).toEqual([false, true])
    await o.typeOver("amount", "5")
    await o.typeOver("amount", "9", 1)
    await o.pause()
    expect(o.replaced).toEqual([false, true, false, true])
    await o.goAway()
    await o.typeOver("amount", "6")
    await o.pause()
    expect(o.filters()).toEqual([
      {},
      { name: { contains: "bolts" } },
      { name: { contains: "bolts" }, amount: { from: "5", to: "9" } },
      { name: { contains: "bolts" }, amount: { from: "6", to: "9" } },
    ])
  })

  it("the window opened twice", async () => {
    const o = await start({ fields: [NAME] })
    for (const typed of ["bolt", "nut"]) {
      await o.open()
      await o.type("name", typed)
      await esc()
    }
    expect(o.replaced).toEqual([false, false])
  })

  it("what the field opens is the field: its content, a list in it, and back", async () => {
    const o = await start({ fields: [DUE] })
    await act(async () => o.value("due").focus())
    await o.press(o.value("due"))
    const choose = async (label: string) => {
      await o.press(o.popup()!.querySelector("[role=combobox]")!)
      const option = [...document.querySelectorAll("[role=option]")].find(
        (one) => one.textContent === label
      )!
      await act(async () => (option as HTMLElement).focus())
      fireEvent.pointerDown(option, { pointerType: "mouse" })
      await o.press(option)
    }
    await choose(en["period.thisMonth"])
    await esc()
    expect(focused()).toBe(o.value("due"))
    await o.press(o.value("due"))
    await choose(en["period.today"])
    expect(o.replaced).toEqual([false, true])
  })

  it("«Reset filter» is an entry of its own, and so is what comes after it", async () => {
    const o = await start({ fields: [NAME] })
    await o.typeOver("name", "bolt")
    await o.pause()
    await o.press(o.table().querySelector('[data-action="reset-filter"]')!)
    expect(o.latest()).toEqual({})
    await o.typeOver("name", "nut")
    await o.pause()
    expect(o.replaced).toEqual([false, false, false])
  })
})

describe("a press of the mouse is no other than `Tab`", () => {
  const AMOUNT_TYPED = { amount: { from: "5" } }
  const over = (o: Opened, name: string) =>
    o.field(name).querySelector("input")!

  it("what is typed before the press belongs to the field it is typed in", async () => {
    const o = await start({ fields: [NAME, AMOUNT] })
    await o.typeOver("name", "bolt")
    await pressOn(over(o, "amount"))
    await o.typeOver("amount", "5")
    await o.pause()
    expect(o.filters()).toEqual([
      {},
      { name: { contains: "bolt" } },
      { name: { contains: "bolt" }, ...AMOUNT_TYPED },
    ])
  })

  it("the second text of a visit makes no entry, whatever is pressed next", async () => {
    const o = await start({ fields: [NAME, AMOUNT] })
    await o.typeOver("name", "bolt")
    await o.pause()
    await o.typeOver("name", "bolts")
    await pressOn(over(o, "amount"))
    expect(o.replaced).toEqual([false, true])
  })

  it("a date its field gives only when it is left", async () => {
    const o = await start({ fields: [DUE, NAME] })
    await pressOn(o.value("due"))
    await settleFocus()
    await typeIn(inputsIn(o.popup()!)[0]!, "2026-12-05")
    await pressOn(over(o, "name"))
    await o.typeOver("name", "x")
    await o.pause()
    const due = { due: { from: "2026-12-05" } }
    expect(o.filters()).toEqual([{}, due, { ...due, name: { contains: "x" } }])
  })

  it("the window opened by a press: what the field gives is the entry of the field", async () => {
    const o = await start({ fields: [NAME] })
    await o.typeOver("name", "bolt")
    await o.pause()
    await o.typeOver("name", "bolts")
    await o.open()
    await o.type("name", "nut")
    await o.pause()
    expect(o.replaced).toEqual([false, true, false])
  })

  it("an erased field asks for its own kind when something else is pressed at once", async () => {
    const o = await start({
      fields: [NAME],
      filter: { name: { starts: "bo" } },
    })
    await o.typeOver("name", "")
    await pressOn(o.table())
    expect(o.latest()).toEqual({})
    expect(over(o, "name").placeholder).toBe(en["filter.contains"])
  })

  it("«×» of a field beside the open window is an entry of its own, as that of a label", async () => {
    const o = await start({
      fields: [NAME],
      filter: { name: { contains: "bolt" } },
    })
    await o.open()
    await o.press(o.mark("amount")!)
    await o.type("amount", "5")
    await o.pause()
    await o.press(o.field("name").querySelector(".simetra-chip__remove")!)
    await o.type("amount", "6")
    await o.pause()
    expect(o.replaced).toEqual([false, false, false])
  })

  it("so is «Reset filter» over the table beside the open window", async () => {
    const o = await start({ fields: [NAME] })
    await o.open()
    await o.type("name", "bolt")
    await o.pause()
    await o.press(o.table().querySelector('[data-action="reset-filter"]')!)
    await o.type("name", "nut")
    await o.pause()
    expect(o.replaced).toEqual([false, false, false])
  })
})

describe("a list of marks", () => {
  it("the marked ones first; a mark acts at once, and the list stays with its rows in place", async () => {
    const o = await start({
      fields: [STATUS],
      filter: { status: { in: ["Open"] } },
    })
    await o.press(o.value("status"))
    expect(options(o)).toEqual(["*Open", "Closed"])
    expect(inputsIn(o.popup()!)).toEqual([])
    // Пошуку немає: фокус і стрілки — у самому переліку.
    expect(focused().getAttribute("role")).toBe("listbox")
    await key("ArrowDown")
    await key("ArrowDown")
    const active = () =>
      document.getElementById(
        focused().getAttribute("aria-activedescendant") ?? ""
      )?.textContent
    expect(active()).toBe("Closed")
    await key(" ")
    expect(o.latest()).toEqual({ status: { in: ["Open", "Closed"] } })
    await o.press(option(o, "Open"))
    expect(o.latest()).toEqual({ status: { in: ["Closed"] } })
    expect(options(o)).toEqual(["Open", "*Closed"])
    await esc()
    expect(o.popup()).toBeUndefined()
    expect(focused()).toBe(o.value("status"))
    await o.press(o.value("status"))
    expect(options(o)).toEqual(["*Closed", "Open"])
    await o.press(option(o, "Closed"))
    expect(o.latest()).toEqual({})
  })

  it("the rows of a reference: found by a text, marked by the keys from the search line", async () => {
    const o = await start({
      fields: [OWNERS],
      filter: { owner: { in: [SECOND_OWNER] } },
    })
    await o.press(o.value("owner"))
    await o.pause()
    expect(options(o)).toEqual(["*Bolt & Co", "Acme"])
    const search = focused() as HTMLInputElement
    expect(search.placeholder).toBe(en["filter.find"])
    await typeIn(search, "Ac")
    await o.pause()
    expect(options(o)).toEqual(["Acme"])
    // Без рядка під стрілкою пробіл — літера пошуку.
    await key(" ")
    expect(o.latest()).toEqual({ owner: { in: [SECOND_OWNER] } })
    await key("ArrowDown")
    await key("Enter")
    expect(o.latest()).toEqual({ owner: { in: [SECOND_OWNER, OWNER] } })
    expect(focused()).toBe(search)
    await typeIn(search, "zz")
    await o.pause()
    expect(options(o)).toEqual([])
    expect(o.popup()!.textContent).toContain(en["ref.noMatches"])
    expect(o.value("owner").textContent).toBe("owner: Bolt & Co, Acme")
    await esc()
    expect(focused()).toBe(o.value("owner"))
  })

  it("the rows are not read: «Retry» leaves the keys to the search line", async () => {
    const o = await start({ fields: [OWNERS] })
    o.fake.mode = "manual"
    await o.press(o.value("owner"))
    await o.pause()
    await act(async () => o.fake.take().fail("command.internal"))
    const retry = [...o.popup()!.querySelectorAll("button")].find(
      (one) => one.textContent === en["action.retry"]
    )!
    o.fake.mode = "auto"
    retry.focus()
    await o.press(retry)
    await o.pause()
    expect(options(o)).toEqual(["Acme", "Bolt & Co"])
    await key("ArrowDown")
    await key("Enter")
    expect(o.latest()).toEqual({ owner: { in: [OWNER] } })
  })

  it("the card of the window keeps its labels and «Add a value»", async () => {
    const o = await start({
      fields: [STATUS],
      filter: { status: { in: ["Open"] } },
    })
    await o.press(o.table().querySelector('[data-action="filter"]')!)
    expect(o.card("status")!.querySelector("[role=listbox]")).toBeNull()
    expect(o.card("status")!.textContent).toContain(en["filter.addValue"])
  })
})

describe("the row under the buttons", () => {
  it("the fields in their order, a label for a condition without a field, «Reset filter» the last", async () => {
    const o = await start({
      fields: [STATUS, NAME],
      filter: { amount: { from: "5" }, name: { contains: "bolt" } },
    })
    expect(row(o)).toEqual(["status", "name", "amount", "reset-filter"])
    await o.press(o.table().querySelector('[data-action="reset-filter"]')!)
    expect(row(o)).toEqual(["status", "name"])
    expect(o.latest()).toEqual({})
    expect(o.field("name").querySelector("input")!.value).toBe("")
  })

  it("«Reset filter» stands once a field is filled, and with two labels; with one it does not", async () => {
    const o = await start({
      fields: [NAME],
      filter: { amount: { from: "5" } },
    })
    expect(row(o)).toEqual(["name", "amount"])
    await o.visit({ name: { contains: "x" } })
    expect(row(o)).toEqual(["name", "reset-filter"])
    await o.visit({ amount: { from: "5" }, done: { eq: true } })
    expect(row(o)).toEqual(["name", "amount", "done", "reset-filter"])
  })

  it("is not there without fields and conditions, and while the choice is read", async () => {
    const filter = { name: { contains: "bolt" } }
    expect(row(await start())).toEqual([])
    cleanup()
    const o = await start({ fields: null, filter })
    expect(row(o)).toEqual([])
    await o.setFields([NAME])
    expect(row(o)).toEqual(["name", "reset-filter"])
    expect(o.field("name").querySelector("input")!.value).toBe("bolt")
    await o.setFields([])
    expect(row(o)).toEqual(["name"])
    expect(o.chip("name")).not.toBeNull()
  })

  it("a title of the person, a declared one, and the name of the column", async () => {
    const o = await start({
      fields: [
        field("due", "range", "Period"),
        field("status", "in", { en: "State" }),
        DONE,
      ],
    })
    expect(
      ["due", "status", "done"].map((name) => o.value(name).textContent)
    ).toEqual(["Period: any time", "State: any", "done: any"])
  })
})

describe("the kind of condition", () => {
  const FROM_ADDRESS = { name: { starts: "bo" } }

  it("the field shows the kind of the address while it is in force, then asks for its own", async () => {
    const o = await start({ fields: [NAME], filter: FROM_ADDRESS })
    const input = () => o.field("name").querySelector("input")!
    expect(input().labels![0]!.textContent).toBe("name starts with")
    await o.visit({})
    expect(input().labels![0]!.textContent).toBe("name")
    expect(input().placeholder).toBe(en["filter.contains"])
    await o.visit(FROM_ADDRESS)
    // Стерте рукою — так само, але не під рукою.
    await o.typeOver("name", "")
    await o.pause()
    expect(input().placeholder).toBe(en["filter.starts"])
    await o.goAway()
    expect(input().placeholder).toBe(en["filter.contains"])
  })

  it("another kind of the choice: an empty field follows it, a condition in force stays", async () => {
    const o = await start({
      fields: [NAME, AMOUNT],
      filter: { amount: { from: "5" } },
    })
    await o.setFields([field("name", "starts"), field("amount", "eq")])
    expect(o.field("name").querySelector("input")!.placeholder).toBe(
      en["filter.starts"]
    )
    expect(
      [...o.field("amount").querySelectorAll("input")].map((one) => one.value)
    ).toEqual(["5.00", ""])
    expect(o.replaced).toEqual([])
  })
})

it("the cards keep their places: the window opens, and «Back» empties one of a field", async () => {
  const o = await start({
    fields: [NAME, DONE],
    filter: { name: { contains: "bolt" }, done: { eq: true } },
  })
  await o.open()
  expect(o.lines()).toEqual(["name", "done"])
  await o.visit({ done: { eq: true } })
  expect(o.lines()).toEqual(["name", "done"])
  expect(o.input("name").value).toBe("")
})

it("the window closed: a card without a condition is gone, the one of a field stays", async () => {
  const o = await start({ fields: [NAME] })
  await o.open()
  await o.press(o.mark("amount")!)
  await o.type("amount", "abc")
  expect(o.lines()).toEqual(["name", "amount"])
  await esc()
  await o.open()
  expect(o.lines()).toEqual(["name"])
})
