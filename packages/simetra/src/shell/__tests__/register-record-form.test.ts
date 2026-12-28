// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import type { RouterHistory } from "@tanstack/react-router"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import { S, settle } from "../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../data/store/__tests__/rights-support"
import {
  answer,
  askedQuestion,
  newPress,
  settleFocus,
} from "../../ui/__tests__/dialog.support"
import {
  PRICES,
  mayDo,
  priceRow,
  pricesOf,
  stubLayout,
} from "../../ui/register/__tests__/record.support"
import { registerRoute } from "../routes"
import { browserHistory, harness, memoryRouter, route } from "./support"

/*
 * Форма запису над справжнім маршрутом: про набране питає блокувальник роутера,
 * а не сам екран, тож випадки `register-records.test.ts` тут доведено окремо.
 */

const FIRST = priceRow(1, "2026-12-22", "41.50")
const SECOND = priceRow(2, "2026-12-20", "9.00")

beforeAll(stubLayout)
let history: RouterHistory | undefined
beforeEach(() => {
  newPress()
  vi.spyOn(window, "scrollTo").mockImplementation(() => {})
  // jsdom її не має.
  HTMLElement.prototype.scrollIntoView = () => {}
})
afterEach(async () => {
  cleanup()
  await settle()
  history?.destroy()
  vi.restoreAllMocks()
})

/** Перехід історії jsdom — таймер, відкіт — ще один. */
const drain = () =>
  act(async () => {
    for (let n = 0; n < 12; n++) {
      await new Promise<void>((done) => setTimeout(done, 0))
      await settle()
    }
  })

async function onRegister() {
  history = browserHistory("/start")
  const made = harness({ registers: [pricesOf()] })
  const { fake } = made
  fake.setRegisterRows(PRICES, "records", [FIRST, SECOND])
  grant(fake, snapshotOf([readRow(S), ...mayDo("read", "write")]))
  const { run } = fake.server
  const port = { held: undefined as (() => void)[] | undefined }
  fake.server.run = async (request) => {
    const { held } = port
    if (held !== undefined) await new Promise<void>((go) => held.push(go))
    return run(request)
  }
  const { router, element } = memoryRouter({
    ...{ app: made.app, data: made.holder, history, initial: "" },
    routes: (root) => [
      route(root, "/start", { component: () => null }),
      route(
        root,
        "/prices",
        registerRoute(
          made.app.register({ kind: "InformationRegister", name: "Prices" })
        )
      ),
    ],
  })
  const { container } = render(element)
  await drain()
  act(() => void router.navigate({ to: "/prices" } as never))
  await drain()
  const price = () =>
    document.querySelector<HTMLInputElement>(
      '[data-region="record"] [data-field-slot="price"] input'
    )
  const press = async (element: Element | null | undefined) => {
    if (element == null) throw new Error("nothing to press")
    fireEvent.click(element)
    await drain()
    await settleFocus()
  }
  return {
    ...{ port, price, press },
    row: (text: string) =>
      [...container.querySelectorAll('[data-row-key] [role="row"]')].find(
        (one) => one.textContent.includes(text)
      ),
    type(value: string) {
      const input = price()!
      act(() => input.focus())
      fireEvent.change(input, { target: { value } })
      act(() => input.blur())
    },
    action: (name: string) => document.querySelector(`[data-action="${name}"]`),
    stored: () => fake.registerRows(PRICES, "records"),
    index: () => (window.history.state as { __TSR_index: number }).__TSR_index,
    back: async () => {
      act(() => window.history.back())
      await drain()
    },
  }
}

it("інший рядок над набраним питає раз: «Лишитися» береже, «Вийти» відкриває його", async () => {
  const o = await onRegister()
  await o.press(o.row("41.50"))
  o.type("42")
  await o.press(o.row("9.00"))
  expect(askedQuestion()).not.toBeNull()
  answer(en["exit.stay"])
  await drain()
  expect(o.price()!.value).toBe("42.00")
  await o.press(o.row("9.00"))
  answer(en["exit.leave"])
  await drain()
  expect(askedQuestion()).toBeNull()
  expect(o.price()!.value).toBe("9.00")
  expect(o.stored()).toEqual([FIRST, SECOND])
})

it("рядок, натиснутий під час запису, відкривається після нього, і один «Назад» його закриває", async () => {
  const o = await onRegister()
  await o.press(o.row("41.50"))
  o.type("42")
  o.port.held = []
  await o.press(o.action("save"))
  await o.press(o.row("9.00"))
  expect(askedQuestion()).toBeNull()
  expect(o.price()!.value).toBe("42.00")
  const { held } = o.port
  o.port.held = undefined
  act(() => held!.forEach((go) => go()))
  await drain()
  expect(o.stored()).toContainEqual({ ...FIRST, price: "42" })
  expect(o.price()!.value).toBe("9.00")
  await o.back()
  expect(o.price()).toBeNull()
  expect(o.index()).toBe(1)
})

it("«Назад» закриває новий, а записаний закривається сам: адреса — регістр", async () => {
  const o = await onRegister()
  await o.press(o.action("add"))
  expect(o.price()).not.toBeNull()
  await o.back()
  expect(o.price()).toBeNull()
  await o.press(o.row("41.50"))
  o.type("42")
  await o.press(o.action("save"))
  expect(o.price()).toBeNull()
  expect(o.index()).toBe(1)
  expect(window.location.pathname).toBe("/prices")
})
