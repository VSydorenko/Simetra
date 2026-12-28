// @vitest-environment jsdom
import { act, fireEvent } from "@testing-library/react"
import { createElement } from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import { S, key } from "../../../data/store/__tests__/core-support"
import {
  answer,
  askedQuestion,
  newPress,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import {
  PartRegister,
  RegisterHost,
  type RegisterHostProps,
} from "../register-host"
import {
  PRICES,
  flush,
  openedOver,
  priceRow,
  pricesOf,
  stubLayout,
  type ScreenOptions,
} from "./record.support"

/*
 * Екран регістра з формою запису: «Додати», натиск на рядок, куди повертається
 * фокус і що сказано про щойно записане. Сама форма — у `record-window.test.ts`.
 */

const TODAY = "2026-12-28"
const FIRST = priceRow(1, "2026-12-22", "41.50")
const SECOND = priceRow(2, "2026-12-20", "9.00")
const at = (day: string) => `${day}T00:00:00Z`

const PINNED = { attribute: "goods", op: "eq", value: key(1) } as const

beforeAll(stubLayout)
beforeEach(() => {
  newPress()
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(`${TODAY}T10:00:00Z`) })
})

async function opened(
  props: Partial<RegisterHostProps> = {},
  options: ScreenOptions = {},
  /** Частина картки товару 1, а не сторінка. */
  inCard = false
) {
  let given = props
  const o = await openedOver(
    () =>
      inCard
        ? createElement(PartRegister, {
            ...{ register: PRICES, search: {}, onSearch: () => {} },
            part: { pinned: PINNED, titled: false },
          })
        : createElement(RegisterHost, {
            ...{ register: PRICES, today: TODAY },
            ...given,
          }),
    { rows: [FIRST, SECOND], ...options }
  )
  const rows = () => [
    ...o.container.querySelectorAll<HTMLElement>('[data-row-key] [role="row"]'),
  ]
  const settleAll = async () => {
    await flush()
    await settleFocus()
    await flush()
  }
  return {
    ...{ ...o, rows, settleAll },
    row: (text: string) => {
      const row = rows().find((one) => one.textContent.includes(text))
      if (row === undefined) throw new Error(`no row says «${text}»`)
      return row
    },
    add: () =>
      o.container.querySelector<HTMLButtonElement>('[data-action="add"]'),
    note: () => o.container.querySelector('[data-hint="created"]')?.textContent,
    /** Натиск миші чи клавіші: фокус спершу стає на елемент. */
    tap: async (element: HTMLElement) => {
      act(() => element.focus())
      fireEvent.click(element)
      await settleAll()
    },
    save: async () => {
      o.press(en["action.save"])
      await settleAll()
    },
    give: async (next: Partial<RegisterHostProps>) => {
      given = { ...given, ...next }
      await o.show()
    },
  }
}
const searched = (search: RegisterHostProps["search"]) => ({
  search,
  onSearch: vi.fn(),
})

describe("«Додати»", () => {
  it("запис із форми стає в переліку, і фокус — на ньому", async () => {
    const o = await opened(searched({ filter: { goods: { in: [key(1)] } } }))
    await o.tap(o.add()!)
    expect(o.input("period")!.value).toBe(TODAY)
    o.type("price", "43")
    await o.save()
    expect(o.form()).toBeNull()
    expect(o.stored()).toContainEqual(
      expect.objectContaining({ goods: key(1), period: at(TODAY), price: "43" })
    )
    expect(o.note()).toBe(en["list.created"])
    expect(document.activeElement).toBe(o.row("43.00"))
  })

  it.each([
    ["одне значення переліку", { goods: { in: [key(1)] } }, "Nail 1"],
    ["два значення — жодного", { goods: { in: [key(1), key(2)] } }, ""],
    ["«крім» — жодного", { goods: { except: [key(1)] } }, ""],
    ["умова на ресурс — не вимір", { price: { eq: "41.5" } }, ""],
  ])("вимір з відбору: %s", async (_, filter, value) => {
    const o = await opened(searched({ filter }))
    await o.tap(o.add()!)
    expect(o.input("goods")!.value).toBe(value)
    expect(o.input("price")!.value).toBe("")
  })

  it("«Чинні на дату» дає цю дату, а «сьогодні» — поточну", async () => {
    const o = await opened(searched({ at: "2026-12-10" }))
    await o.tap(o.add()!)
    expect(o.input("period")!.value).toBe("2026-12-10")
    act(pressEscape)
    await o.settleAll()
    await o.give(searched({ at: "today" }))
    await o.tap(o.add()!)
    expect(o.input("period")!.value).toBe(TODAY)
  })

  it("запис поза відбором: сказано, що збережено, а фокус — на «Додати»", async () => {
    const o = await opened(searched({ filter: { price: { from: "9000" } } }))
    await o.tap(o.add()!)
    // Вимір обирає людина; тут його дає власник вікна.
    expect(o.note()).toBeUndefined()
    act(pressEscape)
    await o.settleAll()
    await o.give({ record: undefined })
    const place = {
      opened: { initial: { goods: key(1) } },
      ...{ onOpen: vi.fn(), onClose: vi.fn() },
    }
    await o.give({ record: place })
    o.type("price", "43")
    // Рядки ще читаються: про «немає серед показаних» казати рано.
    o.fake.hold = ({ register }) => register !== undefined
    await o.save()
    expect(place.onClose).toHaveBeenCalledTimes(1)
    await o.give({ record: { ...place, opened: undefined } })
    await o.settleAll()
    expect(o.note()).toBeUndefined()
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) act(() => o.fake.take().answer())
    await o.settleAll()
    expect(o.note()).toBe(en["list.createdNotShown"])
    expect(document.activeElement).toBe(o.add())
  })

  it("рядки перечитано пізніше за закриття: фокус переходить із «Додати» на запис", async () => {
    const o = await opened(searched({ filter: { goods: { in: [key(1)] } } }))
    await o.tap(o.add()!)
    o.type("price", "43")
    o.fake.hold = ({ register }) => register !== undefined
    await o.save()
    expect(document.activeElement).toBe(o.add())
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) act(() => o.fake.take().answer())
    await o.settleAll()
    expect(document.activeElement).toBe(o.row("43.00"))
  })

  it.each([
    ["лише читання", ["read"]],
    ["лише `append`", ["read", "append"]],
  ])(
    "%s: кнопки немає, а запис відкривається для читання",
    async (_, actions) => {
      const o = await opened({}, { actions })
      expect(o.add()).toBeNull()
      await o.tap(o.row("41.50"))
      expect(o.slot("price").textContent).toContain("41.50")
      expect(o.button(en["action.save"])).toBeUndefined()
    }
  )

  it("скоуп не вибрано: вимкнена з причиною; вибрано — діє", async () => {
    const o = await opened(
      {},
      {
        register: pricesOf({ scoped: true }),
        rows: [{ ...FIRST, org: S }],
      }
    )
    const button = o.add()!
    expect(button.getAttribute("aria-disabled")).toBe("true")
    expect(
      document.getElementById(button.getAttribute("aria-describedby")!)!
        .textContent
    ).toContain(en["state.chooseScope"])
    await o.tap(button)
    expect(o.form()).toBeNull()
    await o.select({ org: S })
    await o.tap(o.add()!)
    expect(o.form()).not.toBeNull()
    // Наявний запис відкривається й без вибраного скоупу: його знає рядок.
    act(pressEscape)
    await o.settleAll()
    await o.select({})
    await o.tap(o.row("41.50"))
    expect(o.input("price")!.value).toBe("41.50")
  })
})

describe("рядок", () => {
  it("відкриває свій запис і виділений; після закриття фокус — на ньому", async () => {
    const o = await opened()
    await o.tap(o.row("9.00"))
    expect(o.input("price")!.value).toBe("9.00")
    expect(o.row("9.00").getAttribute("aria-selected")).toBe("true")
    expect(o.row("41.50").getAttribute("aria-selected")).toBeNull()
    act(pressEscape)
    await o.settleAll()
    expect(o.form()).toBeNull()
    expect(document.activeElement).toBe(o.row("9.00"))
    expect(o.note()).toBeUndefined()
  })

  it("натиснутий над набраним питає: «Лишитися» береже, «Вийти» відкриває інший", async () => {
    const o = await opened()
    await o.tap(o.row("41.50"))
    o.type("price", "42")
    fireEvent.click(o.row("9.00"))
    await flush()
    expect(askedQuestion()).not.toBeNull()
    answer(en["exit.stay"])
    await flush()
    expect(o.input("price")!.value).toBe("42.00")
    fireEvent.click(o.row("9.00"))
    await flush()
    answer(en["exit.leave"])
    await flush()
    expect(o.input("price")!.value).toBe("9.00")
    expect(o.stored()).toEqual([FIRST, SECOND])
  })

  it("натиснутий під час запису відкривається після нього", async () => {
    const o = await opened()
    await o.tap(o.row("41.50"))
    o.type("price", "42")
    o.port.held = []
    o.press(en["action.save"])
    await flush()
    fireEvent.click(o.row("9.00"))
    await flush()
    expect(o.input("price")!.value).toBe("42.00")
    await o.release()
    expect(o.stored()).toContainEqual({ ...FIRST, price: "42" })
    expect(o.input("price")!.value).toBe("9.00")
  })

  it("зайнятий ключ: «Відкрити його» питає про набране й відкриває той запис", async () => {
    const o = await opened(
      searched({ at: "2026-12-22", filter: { goods: { in: [key(1)] } } })
    )
    await o.tap(o.add()!)
    o.type("price", "42")
    await o.save()
    expect(o.status()).toContain(en["record.keyTakenOnDate"])
    o.press(en["action.openIt"])
    await flush()
    answer(en["exit.leave"])
    await flush()
    expect(o.input("price")!.value).toBe("41.50")
    expect(o.stored()).toEqual([FIRST, SECOND])
  })

  it("видалений зникає, а фокус лишається в екрані регістра", async () => {
    const o = await opened()
    await o.tap(o.row("41.50"))
    o.press(en["action.delete"])
    answer(en["remove.confirm"])
    await o.settleAll()
    expect(o.stored()).toEqual([SECOND])
    expect(o.rows()).toHaveLength(1)
    expect(o.note()).toBeUndefined()
    expect(o.container.contains(document.activeElement)).toBe(true)
  })
})

it("відкритий запис маршруту стоїть на екрані, а відкриття й закриття йдуть у нього", async () => {
  const place = {
    opened: { key: { goods: key(1), period: FIRST.period } },
    ...{ onOpen: vi.fn(), onClose: vi.fn() },
  }
  const o = await opened({ record: place })
  expect(o.input("price")!.value).toBe("41.50")
  fireEvent.click(o.row("9.00"))
  expect(place.onOpen.mock.calls).toEqual([
    [{ key: { goods: key(2), period: SECOND.period } }],
  ])
  act(() => o.form()!.focus())
  act(pressEscape)
  expect(place.onClose).toHaveBeenCalledTimes(1)
})

describe("у картці товару", () => {
  const card = (options: ScreenOptions = {}) => opened({}, options, true)
  /** Вимір видно, а змінити його не можна. */
  const expectPinned = (o: Awaited<ReturnType<typeof card>>) => {
    expect(o.input("goods")).toBeNull()
    expect(o.slot("goods").textContent).toContain("Nail 1")
  }

  it("новий запис — цього товару, і фокус стає на його рядок", async () => {
    const o = await card()
    expect(o.rows()).toHaveLength(1)
    await o.tap(o.add()!)
    expectPinned(o)
    // Над карткою, а не поруч: інша вкладка забрала б набране.
    expect(document.querySelector('[role="dialog"]')).toMatchObject({
      dataset: { view: "window" },
    })
    o.type("price", "43")
    await o.save()
    expect(o.stored()).toContainEqual(
      expect.objectContaining({ goods: key(1), period: at(TODAY), price: "43" })
    )
    expect(o.note()).toBe(en["list.created"])
    expect(document.activeElement).toBe(o.row("43.00"))
  })

  it("наявний запис іншому товару не віддати; після видалення фокус на «Додати»", async () => {
    const o = await card()
    await o.tap(o.row("41.50"))
    expectPinned(o)
    o.press(en["action.delete"])
    await o.settleAll()
    answer(en["remove.confirm"])
    await o.settleAll()
    expect(o.stored()).toEqual([SECOND])
    expect(document.activeElement).toBe(o.add())
  })

  it("набране переживає перечитані права", async () => {
    const o = await card()
    await o.tap(o.add()!)
    o.type("price", "43")
    await o.allow("read", "write")
    expect(o.input("price")!.value).toBe("43.00")
  })

  it("без права писати «Додати» немає, а запис лише видно", async () => {
    const o = await card({ actions: ["read"] })
    expect(o.add()).toBeNull()
    await o.tap(o.row("41.50"))
    expect(o.input("price")).toBeNull()
    expect(o.button(en["action.save"])).toBeUndefined()
  })
})
