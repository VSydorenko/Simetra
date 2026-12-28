// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react"
import { createElement } from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { ClientCatalog } from "simetra/model"
import { en } from "simetra/ui/model"
import {
  OBJECTS,
  S,
  TASK,
  key,
} from "../../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { serverEvents } from "../../../data/store/testing/server-events"
import { answer, newPress, settleFocus } from "../../__tests__/dialog.support"
import {
  flush,
  mayDo,
  openedOver,
  priceRow,
  pricesOf,
  stubLayout,
  type ScreenOptions,
} from "../../register/__tests__/record.support"
import { DeviceSettingsProvider } from "../../settings/device-settings"
import { CardHost } from "../card-host"

/*
 * Форма запису регістра з вкладки картки: вікно стоїть над карткою, а не у
 * вкладці. Саму форму й фокус на рядку доводять тести `register/`.
 */

const TODAY = "2026-12-28"
const FIRST = priceRow(1, "2026-12-22", "41.50")
const SECOND = priceRow(2, "2026-12-20", "9.00")
const uuid = (n: number) => `00000000-0000-4000-8000-000000000${n}`
const REGISTER = pricesOf()
const presentation = {
  objects: [
    {
      id: OBJECTS[0]!.id,
      form: {
        ...{ arrangement: "auto", threshold: 4, customizable: true },
        elements: [
          { type: "field", attribute: uuid(111), movable: true },
          {
            ...{ type: "relatedList", id: uuid(601), movable: true },
            object: REGISTER.id,
            attribute: REGISTER.fields.find(({ name }) => name === "goods")!.id,
          },
        ],
      },
    },
  ],
} as unknown as NonNullable<ClientCatalog["interface"]>

beforeAll(stubLayout)
beforeEach(() => {
  newPress()
  localStorage.clear()
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(`${TODAY}T10:00:00Z`) })
})

async function opened(options: ScreenOptions = {}) {
  const o = await openedOver(
    () =>
      createElement(
        DeviceSettingsProvider,
        null,
        createElement(CardHost, { object: TASK, id: key(1) })
      ),
    { rows: [FIRST, SECOND], presentation, ...options }
  )
  const tab = (name: string) => screen.getByRole("tab", { name })
  act(() => void fireEvent.click(tab("Prices")))
  await flush()
  const settleAll = async () => {
    await flush()
    await settleFocus()
    await flush()
  }
  const rows = () => [
    ...o.container.querySelectorAll<HTMLElement>('[data-row-key] [role="row"]'),
  ]
  return {
    ...{ ...o, rows, settleAll },
    add: () =>
      o.container.querySelector<HTMLButtonElement>('[data-action="add"]'),
    tap: async (element: HTMLElement) => {
      act(() => element.focus())
      fireEvent.click(element)
      await settleAll()
    },
    /** Вимір видно, а змінити його не можна. */
    expectPinned() {
      expect(o.input("goods")).toBeNull()
      expect(o.slot("goods").textContent).toContain("Nail 1")
    },
  }
}

it("новий запис — цього товару, і фокус стає на його рядок", async () => {
  const o = await opened()
  expect(o.rows()).toHaveLength(1)
  await o.tap(o.add()!)
  o.expectPinned()
  // Поруч із панеллю людина натиснула б іншу вкладку.
  expect(o.form()!.closest<HTMLElement>("[data-view]")!.dataset.view).toBe(
    "window"
  )
  o.type("price", "43")
  o.press(en["action.save"])
  await o.settleAll()
  expect(o.form()).toBeNull()
  expect(o.stored()).toContainEqual(
    expect.objectContaining({
      ...{ goods: key(1), period: `${TODAY}T00:00:00Z`, price: "43" },
    })
  )
  expect(document.activeElement?.textContent).toContain("43.00")
})

it("наявний запис іншому товару не віддати; після видалення фокус на «Додати»", async () => {
  const o = await opened()
  await o.tap(o.rows()[0]!)
  o.expectPinned()
  o.press(en["action.delete"])
  await o.settleAll()
  answer(en["remove.confirm"])
  await o.settleAll()
  expect(o.stored()).toEqual([SECOND])
  expect(document.activeElement).toBe(o.add())
})

describe("набране в новому записі", () => {
  it("переживає картку, схований рядок якої прочитано наново", async () => {
    const o = await opened()
    await o.tap(o.add()!)
    o.type("price", "43")
    // Змінились права на сам товар: рядок сховано, доки його не перечитано.
    o.fake.hold = () => true
    grant(
      o.fake,
      snapshotOf([
        readRow(S),
        readRow(S, { action: "update" }),
        readRow(S, { object: "organization" }),
        ...mayDo("read", "write"),
      ])
    )
    await act(() => serverEvents(o.runtime).rightsReissued())
    await flush()
    expect(o.rows()).toHaveLength(0)
    expect(o.input("price")!.value).toBe("43.00")
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) act(() => o.fake.take().answer())
    await o.settleAll()
    expect(o.input("price")!.value).toBe("43.00")
    o.press(en["action.save"])
    await o.settleAll()
    expect(o.stored()).toHaveLength(3)
    expect(o.rows()).toHaveLength(2)
  })
})

it("без права писати «Додати» немає, а запис лише видно", async () => {
  const o = await opened({ actions: ["read"] })
  expect(o.add()).toBeNull()
  await o.tap(o.rows()[0]!)
  expect(o.input("price")).toBeNull()
  expect(o.button(en["action.save"])).toBeUndefined()
})
