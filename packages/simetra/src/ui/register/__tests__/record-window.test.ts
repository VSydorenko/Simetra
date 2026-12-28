// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CommandError } from "simetra/model"
import { en, uk } from "simetra/ui/model"
import { S, key } from "../../../data/store/__tests__/core-support"
import { T } from "../../../data/store/__tests__/rights-support"
import {
  answer,
  askedQuestion,
  newPress,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { RecordWindow, type RecordWindowProps } from "../record-window"
import {
  PRICES,
  flush,
  openedOver,
  priceRow,
  pricesOf,
  type ScreenOptions,
} from "./record.support"

/*
 * Вікно запису регістра над справжнім ядром. Чиє значення лишається і що саме
 * послано, доводить `record-form.test.ts`; тут — чи доходить це до людини.
 * Власник вікна не прибирає: разовість сповіщень — справа самого вікна.
 */

const DAY = "2026-12-22"
const STORED = priceRow(1, DAY, "41.50", { note: "bank" })
const KEY = { goods: key(1), period: STORED.period }

beforeEach(() => newPress())

async function opened(
  props: Partial<RecordWindowProps> = {},
  options: ScreenOptions = {}
) {
  const calls = {
    onWritten: vi.fn(),
    onDeleted: vi.fn(),
    onOpen: vi.fn(),
    onClose: vi.fn(),
  }
  let given = props
  const o = await openedOver(
    () =>
      createElement(RecordWindow, {
        ...{ register: PRICES, record: { key: KEY } },
        ...calls,
        ...given,
      }),
    { rows: [STORED], ...options }
  )
  await settleFocus()
  return {
    ...o,
    ...calls,
    give: async (next: Partial<RecordWindowProps>) => {
      given = { ...given, ...next }
      await o.show()
    },
  }
}
const added = (
  initial: Extract<
    RecordWindowProps["record"],
    { initial: unknown }
  >["initial"] = {
    goods: key(2),
    period: "2026-12-27T00:00:00Z",
  },
  options: ScreenOptions = {}
) => opened({ record: { initial } }, options)

const save = async (o: Awaited<ReturnType<typeof opened>>) => {
  o.press(en["action.save"])
  await flush()
}
const at = (day: string) => `${day}T00:00:00Z`

describe("новий запис", () => {
  it("пише введене, каже ключ і закривається — по разу", async () => {
    const o = await added(undefined, { strict: true })
    o.type("price", "7.25")
    await save(o)
    expect(o.stored()).toContainEqual(
      expect.objectContaining({
        goods: key(2),
        period: at("2026-12-27"),
        price: "7.25",
      })
    )
    await o.show()
    expect(o.onWritten.mock.calls).toEqual([
      [{ goods: key(2), period: at("2026-12-27") }],
    ])
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.onDeleted).not.toHaveBeenCalled()
  })

  it("період — поточний день проєкту, а типове значення вже в полі", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Date.parse("2026-12-27T22:30:00Z"),
    })
    const o = await added(
      { goods: key(2) },
      {
        timezone: "Europe/Kyiv",
        register: pricesOf({ price: { defaultValue: 5 } }),
      }
    )
    expect(o.input("period")!.value).toBe("2026-12-28")
    expect(o.input("price")!.value).toBe("5.00")
    await save(o)
    // Північ Києва.
    expect(o.stored()).toContainEqual(
      expect.objectContaining({ period: "2026-12-27T22:00:00Z", price: "5" })
    )
  })

  it("введений день стає початком періоду, а підказка каже, за який місяць", async () => {
    const o = await added(undefined, {
      register: pricesOf({ periodicity: "Month" }),
    })
    expect(o.slot("period").textContent).toContain(
      "Will be saved for December 2026"
    )
    o.type("period", "2026-11-17")
    expect(o.input("period")!.value).toBe("2026-11-17")
    expect(o.slot("period").textContent).toContain(
      "Will be saved for November 2026"
    )
    await save(o)
    expect(o.stored().at(-1)).toMatchObject({ period: at("2026-11-01") })
  })

  it("введений день — день поясу проєкту, хоч де він іде попереду", async () => {
    const o = await added(undefined, { timezone: "Pacific/Kiritimati" })
    o.type("period", "2026-11-17")
    await save(o)
    expect(o.stored().at(-1)).toMatchObject({ period: "2026-11-16T10:00:00Z" })
  })

  it("за днем підказки немає", async () => {
    const o = await added()
    expect(o.slot("period").textContent).not.toContain("Will be saved")
  })

  it("без товару не шле нічого: причина біля поля, і фокус у ньому", async () => {
    const o = await added({})
    o.type("price", "7")
    await save(o)
    expect(o.port.runs).toBe(0)
    const input = o.input("goods")!
    const reason = document.getElementById(
      input.getAttribute("aria-describedby")!.split(" ")[0]!
    )!
    expect(reason.textContent).toBe(en["outcome.fillIn"])
    expect(document.activeElement).toBe(input)
  })

  it("позначене порожнє — не введене: вихід не питає, а заповнене зберігається", async () => {
    const o = await added({ period: at("2026-12-27") })
    await save(o)
    expect(o.slot("goods").textContent).toContain(en["outcome.fillIn"])
    act(() => o.form()!.focus())
    act(pressEscape)
    expect(askedQuestion()).toBeNull()
    expect(o.onClose).toHaveBeenCalledTimes(1)
  })

  it("незакінчена дата не йде на сервер, а стерта каже, що її треба", async () => {
    const o = await added()
    o.type("period", "2026-12-")
    expect(o.slot("period").textContent).toContain(en["value.dateUnfinished"])
    await save(o)
    o.type("period", "")
    expect(o.slot("period").textContent).toContain(en["outcome.fillIn"])
    await save(o)
    expect(o.port.runs).toBe(0)
    expect(o.input("period")!.value).toBe("")
  })
})

describe("скоуп", () => {
  const scoped = { register: pricesOf({ scoped: true }), rows: [] }

  it("новий запис іде у вибраний", async () => {
    const o = await added(undefined, { ...scoped, scope: { org: S } })
    await save(o)
    expect(o.stored()[0]).toMatchObject({ org: S, goods: key(2) })
  })

  it("не вибрано — форми немає, сказано, що вибрати", async () => {
    const o = await added(undefined, scoped)
    expect(o.status()).toContain(en["state.chooseScope"])
    expect(o.button(en["action.save"])).toBeUndefined()
  })

  it("незаймана форма йде за вибором, а набране лишається у своєму", async () => {
    const o = await added(undefined, { ...scoped, scope: { org: T } })
    await o.select({ org: S })
    o.type("price", "7")
    await o.select({ org: T })
    expect(o.input("price")!.value).toBe("7.00")
    await save(o)
    expect(o.stored()).toEqual([
      expect.objectContaining({ org: S, price: "7" }),
    ])
  })
})

describe("наявний запис", () => {
  it("показує поля в порядку регістра й пише лише змінене", async () => {
    const o = await opened()
    expect(
      [...o.form()!.querySelectorAll<HTMLElement>("[data-field-slot]")].map(
        (slot) => slot.dataset.fieldSlot
      )
    ).toEqual(["period", "goods", "price", "note"])
    expect(o.input("price")!.value).toBe("41.50")
    // Колега тим часом змінив інше поле.
    o.type("price", "42")
    o.setRows([{ ...STORED, note: "cash" }])
    await save(o)
    expect(o.stored()).toEqual([{ ...STORED, price: "42", note: "cash" }])
    expect(o.onWritten).toHaveBeenCalledTimes(1)
  })

  it("Esc із набраним питає; «Лишитися» береже набране, «Вийти» закриває", async () => {
    const o = await opened()
    o.type("price", "42")
    act(() => o.input("price")!.focus())
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
    expect(o.onClose).not.toHaveBeenCalled()
    answer(en["exit.stay"])
    expect(o.input("price")!.value).toBe("42.00")
    await settleFocus()
    act(pressEscape)
    answer(en["exit.leave"])
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.port.runs).toBe(0)
  })

  it("без набраного закривається одразу", async () => {
    const o = await opened()
    act(pressEscape)
    expect(askedQuestion()).toBeNull()
    expect(o.onClose).toHaveBeenCalledTimes(1)
  })

  it("подвійне натискання — один запис; Esc під час нього чекає", async () => {
    const o = await opened()
    o.type("price", "42")
    o.port.held = []
    o.press(en["action.save"])
    fireEvent.click(o.button(en["action.save"])!)
    await flush()
    expect(o.port.runs).toBe(1)
    act(pressEscape)
    expect(askedQuestion()).toBeNull()
    expect(o.onClose).not.toHaveBeenCalled()
    await o.release()
    expect(o.onWritten).toHaveBeenCalledTimes(1)
    expect(o.onClose).toHaveBeenCalledTimes(1)
  })

  it("закриття, що чекало видалення, вікна без видалення не прибирає", async () => {
    const o = await opened()
    o.press(en["action.delete"])
    o.port.held = []
    answer(en["remove.confirm"])
    await flush()
    act(() => o.form()!.focus())
    act(pressEscape)
    o.setRows([{ ...STORED, price: "50.00" }])
    await o.release()
    expect(o.onClose).not.toHaveBeenCalled()
    expect(o.status()).toContain(en["record.foreign"])
  })

  it("інший запис на тому самому місці — інша форма", async () => {
    const other = priceRow(2, DAY, "9.00")
    const o = await opened({}, { rows: [STORED, other] })
    o.type("price", "42")
    await o.give({ record: { key: { goods: key(2), period: other.period } } })
    expect(o.input("price")!.value).toBe("9.00")
    await settleFocus()
    // Диктор каже про новий вміст, лише коли вікно взяло фокус знову.
    expect(document.activeElement).toBe(
      document.querySelector('[data-view="panel"]')
    )
  })

  it("закріплений вимір — значення, а не поле", async () => {
    const pinned = { goods: key(1) }
    const o = await opened({ pinned })
    expect(o.input("goods")).toBeNull()
    expect(o.slot("goods").textContent).toContain("Nail 1")
    await o.give({ record: { initial: { period: at("2026-12-27") } } })
    expect(o.input("goods")).toBeNull()
    o.type("price", "3")
    await save(o)
    expect(o.stored()).toContainEqual(
      expect.objectContaining({
        goods: key(1),
        period: at("2026-12-27"),
        price: "3",
      })
    )
  })

  it("збій читання каже причину, а «Повторити» читає знову", async () => {
    const o = await opened({ record: { initial: {} } })
    o.fake.hold = ({ register }) => register !== undefined
    await o.give({ record: { key: KEY } })
    await act(() => o.fake.take().fail("command.unavailable"))
    await flush()
    expect(o.alert()).toContain(en["outcome.tryAgain"])
    o.fake.hold = undefined
    o.press(en["action.retry"])
    await flush()
    expect(o.input("price")!.value).toBe("41.50")
  })
})

it("регістр за секундою: час із секундами; та сама секунда — той самий запис", async () => {
  const stored = { ...STORED, period: "2026-12-22T09:08:07.000000Z" }
  const bySecond = () =>
    opened(
      { record: { key: { ...KEY, period: stored.period } } },
      { register: pricesOf({ periodicity: "Second" }), rows: [stored] }
    )
  const o = await bySecond()
  const shown = o.input("period")!.value
  expect(shown).toContain("09:08:07")
  o.type("period", shown.replace("09:08:07", "10:00:01"))
  o.type("period", shown)
  o.type("price", "42")
  await save(o)
  expect(o.stored()).toEqual([{ ...stored, price: "42" }])
  cleanup()

  const moved = await bySecond()
  moved.type("period", shown.replace("09:08:07", "10:00:01"))
  await save(moved)
  expect(moved.stored()).toEqual([
    { ...stored, period: "2026-12-22T10:00:01Z" },
  ])
})

it("порожній вимір — теж запис: відкривається, міняється й зветься словом", async () => {
  const stored = { ...STORED, goods: null }
  const o = await opened(
    { record: { key: { ...KEY, goods: null } } },
    {
      register: pricesOf({ goods: { required: false, notNull: undefined } }),
      rows: [STORED, stored],
    }
  )
  o.type("price", "42")
  await save(o)
  expect(o.stored()).toEqual([STORED, { ...stored, price: "42" }])
})

// Реквізит називає інший запис, ніж вимір: інакше назва вже прочитана.
it.each([
  ["goods", 1],
  ["note", 2],
])(
  "%s, що посилається на кілька об'єктів, зветься назвою запису",
  async (name, n) => {
    const task = { type: "Catalog.Task", id: key(n) }
    const pair = {
      typeColumn: `${name}_type`,
      targets: [
        { object: { kind: "Catalog" as const, name: "Task" }, label: "task" },
      ],
    }
    const register = pricesOf({
      [name]: { type: "UUID", ref: undefined, pair },
    })
    const stored = { ...STORED, [name]: task }
    const at = name === "goods" ? { ...KEY, goods: task } : KEY
    const o = await opened(
      { record: { key: at } },
      { register, rows: [stored] }
    )
    expect(o.slot(name).textContent).toBe(`${name}Nail ${n}`)
    if (name !== "goods") return
    await o.give({ pinned: { goods: task }, record: { initial: {} } })
    expect(o.slot("goods").textContent).toBe("goodsNail 1")
  }
)

describe("видалення", () => {
  it("питання називає товар, дату й значення; «Не видаляти» лишає запис", async () => {
    const o = await opened({}, { locale: "uk" })
    o.press(uk["action.delete"])
    expect(askedQuestion()!.textContent).toContain("Видалити запис?")
    expect(askedQuestion()!.textContent).toContain(
      "Nail 1, 22.12.2026, 41,50 Відновити його не можна."
    )
    answer(uk["remove.stay"])
    await flush()
    expect(o.port.runs).toBe(0)
    o.press(uk["action.delete"])
    answer(uk["remove.confirm"])
    await flush()
    expect(o.stored()).toEqual([])
    expect(o.onDeleted.mock.calls).toEqual([[KEY]])
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.onWritten).not.toHaveBeenCalled()
  })

  it("згода діє на показане в питанні: змінений запис питають удруге новим значенням", async () => {
    const o = await opened()
    o.press(en["action.delete"])
    // Запис змінився, і форма вже показує нове, а питання — старе.
    o.setRows([{ ...STORED, price: "50.00" }])
    await act(async () => {
      const { serverEvents } =
        await import("../../../data/store/testing/server-events")
      await serverEvents(o.runtime).rightsReissued()
    })
    await flush()
    expect(o.input("price")!.value).toBe("50.00")
    expect(askedQuestion()!.textContent).toContain("41.50")
    answer(en["remove.confirm"])
    await flush()
    expect(o.stored()).toHaveLength(1)
    expect(o.status()).toContain(en["record.foreign"])
    o.press(en["action.delete"])
    expect(askedQuestion()!.textContent).toContain("50.00")
    answer(en["remove.confirm"])
    await flush()
    expect(o.stored()).toEqual([])
  })

  it("новий запис видалити нічого", async () => {
    const o = await added()
    expect(o.button(en["action.delete"])).toBeUndefined()
  })
})

describe("видалення над набраним", () => {
  /** Набрано, видалення зустріло чужу зміну ціни. */
  const refusedOver = async (name: string, value: string) => {
    const o = await opened()
    o.type(name, value)
    o.press(en["action.delete"])
    o.setRows([{ ...STORED, price: "50.00" }])
    answer(en["remove.confirm"])
    await flush()
    expect(o.status()).toContain(en["record.foreign"])
    return o
  }

  it("«Не видаляти» лишає набране, і воно зберігається над чужою зміною", async () => {
    const o = await refusedOver("note", "mine")
    expect(o.button(en["action.takeTheirs"])).toBeUndefined()
    o.press(en["remove.stay"])
    await flush()
    expect(o.input("note")!.value).toBe("mine")
    expect(o.input("price")!.value).toBe("50.00")
    expect(o.port.runs).toBe(1)
    await save(o)
    expect(o.stored()).toEqual([{ ...STORED, price: "50.00", note: "mine" }])
  })

  it("набране того самого поля лишається, а вихід про нього питає", async () => {
    const o = await refusedOver("price", "42")
    o.press(en["remove.stay"])
    await flush()
    expect(o.input("price")!.value).toBe("42.00")
    act(() => o.form()!.focus())
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
  })
})

describe("чужа зміна", () => {
  const conflicted = async () => {
    const o = await opened()
    o.type("price", "42")
    o.setRows([{ ...STORED, price: "50.00" }])
    await save(o)
    return o
  }

  it("обидва значення видно, і нічого не записано, доки людина не вибрала", async () => {
    const o = await conflicted()
    expect(o.status()).toContain(en["record.foreign"])
    expect(o.input("price")!.value).toBe("42.00")
    expect(o.slot("price").querySelector("[data-server]")!.textContent).toBe(
      "50.00"
    )
    expect(o.slot("note").querySelector("[data-server]")).toBeNull()
    expect(o.stored()).toEqual([{ ...STORED, price: "50.00" }])
    expect(o.onWritten).not.toHaveBeenCalled()
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
  })

  it("«Лишити моє» пише набране", async () => {
    const o = await conflicted()
    o.press(en["action.keepMine"])
    await flush()
    expect(o.stored()).toEqual([{ ...STORED, price: "42" }])
    expect(o.onWritten).toHaveBeenCalledTimes(1)
  })

  it("«Взяти їхнє» показує чуже й нічого не пише", async () => {
    const o = await conflicted()
    o.press(en["action.takeTheirs"])
    await flush()
    expect(o.input("price")!.value).toBe("50.00")
    expect(o.port.runs).toBe(1)
    expect(document.activeElement).toBe(o.form())
  })

  it("запис видалено: «Створити знову» пише весь", async () => {
    const o = await opened()
    o.type("price", "42")
    o.setRows([])
    await save(o)
    expect(o.status()).toContain(en["record.gone"])
    o.press(en["action.createAgain"])
    await flush()
    expect(o.stored()).toEqual([
      { goods: key(1), period: at(DAY), price: "42", note: "bank" },
    ])
  })
})

describe("відповідь загубилась", () => {
  it.each([
    ["дійшло", "lost", true],
    ["не дійшло", undefined, false],
  ] as const)(
    "%s: спершу перевіряє, тоді каже правду",
    async (_, after, came) => {
      const o = await opened()
      o.type("price", "42")
      o.fake.afterWrite = after
      o.fake.breaksBeforeRun = after === undefined
      o.fake.hold = ({ register }) => register !== undefined
      await save(o)
      expect(o.status()).toBe(en["record.checking"])
      o.fake.hold = undefined
      while (o.fake.pending.length > 0) act(() => o.fake.take().answer())
      await flush()
      expect(o.onWritten).toHaveBeenCalledTimes(came ? 1 : 0)
      if (came) return
      expect(o.status()).toContain(en["record.notWritten"])
      expect(o.input("price")!.value).toBe("42.00")
      o.fake.breaksBeforeRun = false
      await save(o)
      expect(o.stored()).toEqual([{ ...STORED, price: "42" }])
    }
  )

  it("перевірити не вдалось: «Перевірити ще раз» читає, а писати доти не можна", async () => {
    const o = await opened()
    o.type("price", "42")
    o.fake.afterWrite = "lost"
    o.fake.hold = ({ register }) => register !== undefined
    await save(o)
    for (
      let i = 0;
      i < 6 && o.button(en["action.checkAgain"]) === undefined;
      i++
    ) {
      if (o.fake.pending.length > 0)
        act(() => o.fake.take().fail("command.unavailable"))
      await flush()
    }
    expect(o.status()).toContain(en["record.unknown"])
    fireEvent.click(o.button(en["action.save"])!)
    await flush()
    expect(o.port.runs).toBe(1)
    o.fake.hold = undefined
    o.press(en["action.checkAgain"])
    await flush()
    expect(o.onWritten).toHaveBeenCalledTimes(1)
  })
})

describe("ключ зайнято", () => {
  it("каже про дату й відкриває той запис, набране не чіпає", async () => {
    const o = await added({ goods: key(1), period: at(DAY) })
    o.type("price", "42")
    await save(o)
    expect(o.status()).toContain(en["record.keyTakenOnDate"])
    expect(o.stored()).toEqual([STORED])
    expect(o.input("price")!.value).toBe("42.00")
    o.press(en["action.openIt"])
    expect(o.onOpen.mock.calls).toEqual([
      [{ key: { goods: key(1), period: at(DAY) } }],
    ])
  })

  it("крок довший за день — «за цей період»", async () => {
    const month = { ...STORED, period: "2026-12-01T00:00:00.000000Z" }
    const o = await added(
      { goods: key(1), period: at("2026-12-01") },
      { register: pricesOf({ periodicity: "Month" }), rows: [month] }
    )
    o.type("price", "42")
    await save(o)
    expect(o.status()).toBe("There is already a record for this period")
  })

  it("регістр без періоду про дату не каже", async () => {
    const { period, ...row } = STORED
    void period
    const o = await added(
      { goods: key(1) },
      { register: pricesOf({ periodicity: "NonPeriodic" }), rows: [row] }
    )
    o.type("price", "42")
    await save(o)
    expect(o.status()).toContain(en["record.keyTaken"])
  })
})

describe("відмова", () => {
  const PRICES_REF = { kind: "InformationRegister", name: "Prices" } as const
  const refused = async (error: Partial<CommandError>) => {
    const o = await opened()
    o.type("price", "42")
    o.port.refusal = {
      ...{ code: "command.constraint", fate: "not_applied" },
      ...{ object: PRICES_REF, operationIndex: 0 },
      ...error,
    } as CommandError
    await save(o)
    return o
  }

  it("з місцем стоїть біля поля, і фокус там", async () => {
    const o = await refused({ path: "records.0.price", pathKind: "record" })
    const input = o.input("price")!
    expect(input.getAttribute("aria-invalid")).toBe("true")
    expect(
      document.getElementById(input.getAttribute("aria-describedby")!)!
        .textContent
    ).toBe(en["outcome.constraint"])
    expect(document.activeElement).toBe(input)
    expect(o.alert()).toBe("")
  })

  it.each([
    ["без місця", {}, "outcome.constraint"],
    [
      "запис змінився",
      { code: "command.forbidden", reason: "skipped" },
      "outcome.recordSkipped",
    ],
    [
      "чужий конфлікт",
      { code: "command.conflict", object: { kind: "Catalog", name: "Task" } },
      "outcome.relatedConflict",
    ],
  ] as const)("%s — над кнопками, набране на місці", async (_, error, text) => {
    const o = await refused(error as Partial<CommandError>)
    expect(o.alert()).toBe(en[text])
    expect(o.input("price")!.value).toBe("42.00")
    expect(o.onClose).not.toHaveBeenCalled()
  })
})

it("відмова не забирає фокус у того, хто вже пише поза панеллю", async () => {
  const outside = document.body.appendChild(document.createElement("input"))
  const o = await opened()
  o.type("price", "42")
  o.port.held = []
  o.port.refusal = {
    ...{ code: "command.constraint", fate: "not_applied", operationIndex: 0 },
    ...{ path: "records.0.price", pathKind: "record" },
    object: { kind: "InformationRegister", name: "Prices" },
  } as CommandError
  o.press(en["action.save"])
  await flush()
  act(() => outside.focus())
  await o.release()
  expect(o.input("price")!.getAttribute("aria-invalid")).toBe("true")
  expect(document.activeElement).toBe(outside)
  outside.remove()
})

describe("права", () => {
  it("новий незайманий: `write` зникло — сказано чому", async () => {
    const o = await added()
    await o.allow("read")
    expect(o.button(en["action.save"])).toBeUndefined()
    expect(o.status()).toContain(en["outcome.forbidden"])
  })

  it.each([
    ["чужа зміна", [{ ...STORED, price: "50.00" }], "record.foreign"],
    ["запису вже немає", [], "record.gone"],
  ] as const)("%s, а `write` зникло: сказано обидва", async (_, rows, text) => {
    const o = await opened()
    o.type("price", "42")
    o.setRows(rows)
    await save(o)
    await o.allow("read")
    expect(o.status()).toContain(en[text])
    expect(o.status()).toContain(en["outcome.forbidden"])
  })

  it("питання про видалення не оживає, коли право повернулось", async () => {
    const o = await opened()
    o.press(en["action.delete"])
    await o.allow()
    expect(askedQuestion()).toBeNull()
    await o.allow("read", "write")
    expect(o.input("price")!.value).toBe("41.50")
    expect(askedQuestion()).toBeNull()
  })

  it("без `write` — лише читання", async () => {
    const o = await opened({}, { actions: ["read"] })
    expect(o.slot("price").textContent).toContain("41.50")
    expect(o.form()!.querySelector("input")).toBeNull()
    expect(o.button(en["action.save"])).toBeUndefined()
    expect(o.button(en["action.delete"])).toBeUndefined()
    expect(o.alert()).toBe("")
  })

  it("`write` відкликано посеред правки: набране видно, кнопок немає, причина є", async () => {
    const o = await opened()
    o.type("price", "42")
    await o.allow("read")
    expect(o.slot("price").textContent).toContain("42")
    expect(o.button(en["action.save"])).toBeUndefined()
    expect(o.status()).toContain(en["outcome.forbidden"])
    act(() => o.form()!.focus())
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
  })

  it("`read` відкликано: не лишається ні значень, ні питання з ними", async () => {
    const o = await opened()
    o.type("note", "secret")
    o.press(en["action.delete"])
    expect(askedQuestion()!.textContent).toContain("41.50")
    await o.allow()
    expect(document.body.textContent).not.toContain("41.50")
    expect(document.body.innerHTML).not.toContain("secret")
    expect(o.status()).toContain(en["state.purged"])
    expect(askedQuestion()).toBeNull()
  })

  it("невідоме значення: видалити не можна, і сказано чому", async () => {
    const levels = (...names: string[]) =>
      pricesOf({
        price: {
          ...{ type: "Ref", scale: undefined },
          enumValues: names.map((name) => ({ name, label: name })),
        },
      })
    const o = await opened(
      {},
      {
        ...{ register: levels("Low"), server: levels("Low", "Strange") },
        rows: [{ ...STORED, price: "Strange" }],
      }
    )
    expect(o.slot("price").textContent).toContain(en["value.unknown"])
    const button = o.button(en["action.delete"])!
    expect(button.getAttribute("aria-disabled")).toBe("true")
    expect(
      document.getElementById(button.getAttribute("aria-describedby")!)!
        .textContent
    ).toBe(en["record.unknownValue"])
    fireEvent.click(button)
    expect(askedQuestion()).toBeNull()
  })
})

describe("інша людина в тій самій вкладці", () => {
  it.each([
    ["новий запис", () => added()],
    ["наявний запис", () => opened()],
  ])("%s: набраного попередньою форма не тримає", async (_, open) => {
    const o = await open()
    o.type("price", "7777")
    o.type("note", "secret")
    expect(o.input("note")!.value).toBe("secret")
    await o.swap()
    expect(o.input("note")!.value).not.toBe("secret")
    expect(document.body.innerHTML).not.toContain("7777")
    expect(o.stored()).not.toContainEqual(
      expect.objectContaining({ note: "secret" })
    )
  })
})
