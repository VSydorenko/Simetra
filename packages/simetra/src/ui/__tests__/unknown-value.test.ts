// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, type ReactElement } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { DataRuntimeProvider } from "simetra/data/react"
import { en, uk } from "simetra/ui/model"
import { createRuntimeHolder } from "../../data/runtime/holder"
import type { DataRuntime } from "../../data/runtime/runtime"
import { TASK, key, settle } from "../../data/store/__tests__/core-support"
import {
  NEW_OBJECTS,
  OLD_OBJECTS,
  UNKNOWN,
  knownTask,
} from "../../data/store/__tests__/unknown-support"
import { createFakeSource } from "../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../data/store/testing/test-runtime"
import { CardHost } from "../card/card-host"
import { CatalogProvider } from "../catalog"
import { ListHost } from "../list/list-host"
import { MessagesProvider } from "../messages"
import { NavigationProvider } from "../navigation"

// Картка й список над справжнім рантаймом, чий каталог старший за сервер
// (#1467): невідоме значення назване, а не порожнє й не старе.

const K = key(1)
const FIELDS = Object.keys(UNKNOWN)

// jsdom не має розкладки: без висоти віртуальний список не малює рядків.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 400,
  })
})

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

async function mount(
  host: ReactElement,
  locale = "en",
  values: Record<string, unknown> = UNKNOWN
) {
  const fake = createFakeSource({ objects: NEW_OBJECTS, epoch: "e".repeat(64) })
  fake.insert(TASK, { ...knownTask(1), ...values })
  fake.setLines(TASK, K, "lines", [
    { ref: key(901), status: "Fresh", lineNumber: 1 },
  ])
  const { runtime, catalog } = createTestRuntime({
    fake,
    catalog: testCatalog(OLD_OBJECTS),
  })
  runtimes.push(runtime)
  const providers = [
    (child: ReactElement) =>
      createElement(
        DataRuntimeProvider,
        { holder: createRuntimeHolder(runtime) },
        child
      ),
    (child: ReactElement) =>
      createElement(
        NavigationProvider,
        {
          adapter: {
            openCard: vi.fn(),
            list: vi.fn(),
            newCard: () => undefined,
            openReport: () => undefined,
            useExitGuard: () => {},
            leave: (proceed: () => void) => proceed(),
            useLeaving: () => false,
          },
        },
        child
      ),
    (child: ReactElement) => createElement(CatalogProvider, { catalog }, child),
    (child: ReactElement) => createElement(MessagesProvider, { locale }, child),
  ]
  const { container } = render(
    providers.reduce((child, wrap) => wrap(child), host)
  )
  await act(async () => void (await settle()))
  const at = (selector: string) => {
    const found = container.querySelector<HTMLElement>(selector)
    if (found === null) throw new Error(`no ${selector}`)
    return found
  }
  return { fake, at }
}

const card = () => createElement(CardHost, { object: TASK, id: K })

describe("показ значення, якого каталог клієнта не знає", () => {
  it.each([
    ["en", en["value.unknown"]],
    ["uk", uk["value.unknown"]],
  ])(
    "картка (%s): текст замість редактора, скелетона й порожнечі",
    async (locale, text) => {
      const { at } = await mount(card(), locale)
      for (const field of FIELDS) {
        const slot = at(`[data-field-slot="${field}"]`)
        expect(slot.querySelector(".simetra-card__value")!.textContent).toBe(
          text
        )
        expect(slot.querySelector("input, textarea, button")).toBeNull()
      }
      expect(at('[data-section="lines"] tbody td').textContent).toBe(text)
      // Сусіднє поле править, як і раніше.
      expect(at('[data-field-slot="title"] input')).toHaveProperty(
        "disabled",
        false
      )
    }
  )

  // Екран самого сценарію #1467: серверне значення конфлікту назване, а не
  // порожнє, і «Перенести» не натиснути.
  it("конфлікт: «Зараз на сервері» каже про невідоме", async () => {
    const { fake, at } = await mount(card(), "en", {})
    const trigger = at('[data-field-slot="status"] [role=combobox]')
    await act(async () => void fireEvent.click(trigger, { detail: 0 }))
    const closed = [...document.querySelectorAll("[role=option]")].find(
      (option) => option.textContent === "Closed"
    )!
    await act(async () => void fireEvent.keyDown(closed, { key: "Enter" }))
    fake.edit(TASK, K, { status: "Fresh" })
    const button = (key: "action.save" | "action.transfer") =>
      [...at('[data-region="card-actions"]').querySelectorAll("button")].find(
        (b) => b.textContent === en[key]
      )!
    await act(async () => {
      fireEvent.click(button("action.save"))
      await settle()
    })
    expect(at('[data-server="status"]').textContent).toBe(en["value.unknown"])
    expect(button("action.transfer").getAttribute("aria-disabled")).toBe("true")
    expect(fake.row(TASK, K)!.values).toMatchObject({ status: "Fresh" })
  })

  it("порожнє (`null`) лишається порожнім редактором", async () => {
    const { at } = await mount(card(), "en", { status: null })
    const slot = at('[data-field-slot="status"]')
    expect(slot.querySelector("button")).not.toBeNull()
    expect(slot.textContent).toContain(en["value.notSelected"])
    expect(slot.textContent).not.toContain(en["value.unknown"])
  })

  it("список: клітинка кожного невідомого поля каже те саме", async () => {
    const { at } = await mount(createElement(ListHost, { object: TASK }))
    for (const field of ["status", "subject", "labels"])
      expect(
        at(`[data-row-key="${K}"] [data-field="${field}"]`).textContent
      ).toBe(en["value.unknown"])
    expect(at(`[data-row-key="${K}"] [data-field="title"]`).textContent).toBe(
      "t1"
    )
  })
})
