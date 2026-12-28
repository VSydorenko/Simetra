// @vitest-environment jsdom
import { act, fireEvent } from "@testing-library/react"
import {
  CommandFailure,
  type CatalogEntry,
  type WireFillRequest,
} from "simetra/model"
import { en } from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import {
  SECTION_ID,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { S, task } from "../../../data/store/__tests__/core-support"
import {
  click,
  flush,
  opened as openedNew,
  save,
  type,
  type Opened,
} from "./new-card.support"

/*
 * Значення, які заповнює сервер, очима людини: закриті поля, слова, кнопка в
 * роботі. Протокол доводить `ui/model/__tests__/form-fill.test.ts`; тут —
 * справжні картка, ядро й писар, відповідає лише сервер.
 */

const plain = (name: string, type: "Integer" | "String") =>
  catalogEntryAttribute({
    ...{ name, column: name, type, required: false, maxLength: undefined },
  })
const ENTRY: Partial<CatalogEntry> = {
  attributes: [
    ...task.attributes,
    plain("client", "String"),
    plain("total", "Integer"),
  ],
  tabularSections: [
    catalogEntrySection({ attributes: [plain("price", "Integer")] }),
  ],
  filling: { whenChanged: [{ attribute: "client" }] },
}

async function opened() {
  const asks: {
    request: WireFillRequest
    answer(value: unknown): Promise<void>
    refuse(): Promise<void>
  }[] = []
  const o = await openedNew({
    entry: ENTRY,
    fill: (request) =>
      new Promise((resolve, reject) => {
        asks.push({
          request,
          answer(value) {
            resolve(value)
            return flush()
          },
          refuse() {
            reject(new CommandFailure({ code: "command.busy" }))
            return flush()
          },
        })
      }),
  })
  const notice = () => o.c.querySelector<HTMLElement>("[data-form-fill]")
  return { ...o, asks, notice }
}
/** Форму заповнено, назву введено: зберегти можна. */
async function filled() {
  const o = await opened()
  await o.asks[0]!.answer({ values: { total: 5 } })
  type(o, "title", "new")
  return o
}
/** Людина ввела клієнта й вийшла з поля. */
const choose = async (o: Opened, client: string) => {
  act(() => o.input("client")!.focus())
  type(o, "client", client)
  act(() => o.input("title")!.focus())
  await flush()
}
const isBusy = (o: Opened) =>
  o.button("action.save")!.getAttribute("aria-busy") === "true"
const editors = (o: Opened) =>
  o.c.querySelectorAll('[data-field-slot] input:not([aria-hidden="true"])')
    .length

describe("новий запис", () => {
  it("доки сервер заповнює: слова, поля без введення, «Зберегти» неактивне; далі — звичайна форма", async () => {
    const o = await opened()
    expect(o.asks).toHaveLength(1)
    expect(o.asks[0]!.request).toMatchObject({
      target: { new: true, scope: S },
      cause: { type: "new" },
    })
    expect(o.status()).toBe(en["state.filling"])
    expect(editors(o)).toBe(0)
    expect(o.enabled("action.save")).toBe(false)
    expect(o.c.querySelector('[data-blocked="filling"]')?.textContent).toBe(
      en["lines.filling"]
    )
    await o.asks[0]!.answer({
      values: { client: "c1", total: 5 },
      tabularSections: {
        [SECTION_ID]: [
          { id: "00000000-0000-4000-8000-0000000000f1", price: 7 },
        ],
      },
    })
    expect(o.status()).toBe("")
    expect(o.input("client")!.value).toBe("c1")
    expect(
      o.c.querySelector<HTMLInputElement>('tr input[data-field="price"]')!.value
    ).toBe("7")
    expect(o.enabled("action.save")).toBe(true)
  })

  it("збій: причина словами, поля закриті, «Повторити» відкриває форму", async () => {
    const o = await opened()
    await o.asks[0]!.refuse()
    expect(o.notice()!.textContent).toContain(en["form.openingFailed"])
    expect(editors(o)).toBe(0)
    expect(o.enabled("action.save")).toBe(false)
    click(o, "action.retry")
    await flush()
    expect(o.notice()).toBeNull()
    expect(o.status()).toBe(en["state.filling"])
    await o.asks[1]!.answer({ values: { total: 5 } })
    expect(o.input("total")!.value).toBe("5")
  })
})

describe("зміна", () => {
  it("«Зберегти» в дорозі: кнопка в роботі й слова, пише сама відповідь", async () => {
    const o = await filled()
    await choose(o, "c1")
    // Доки людина нічого не чекає, форма мовчить і лишається відкритою.
    expect(o.status()).toBe("")
    expect(o.input("client")).not.toBeNull()
    await save(o)
    expect(isBusy(o)).toBe(true)
    expect(o.status()).toBe(en["state.filling"])
    expect(o.enabled("action.cancel")).toBe(true)
    expect(o.runs()).toEqual([])
    await o.asks[1]!.answer({ values: { total: 9 } })
    expect(o.runs()).toHaveLength(1)
    expect(o.runs()[0]!.values).toMatchObject({ client: "c1", total: 9 })
  })

  it("збій: попередження, форма працює, наступне «Зберегти» пише", async () => {
    const o = await filled()
    await choose(o, "c1")
    await o.asks[1]!.refuse()
    expect(o.notice()!.textContent).toContain(en["form.fillFailed"])
    act(
      () => void fireEvent.change(o.input("total")!, { target: { value: "8" } })
    )
    expect(o.input("total")!.value).toBe("8")
    await save(o)
    // Нова правка питає ще раз, і «Зберегти» чекає вже цієї відповіді.
    expect(o.notice()).toBeNull()
    await o.asks[2]!.refuse()
    expect(isBusy(o)).toBe(false)
    expect(o.runs()).toEqual([])
    expect(o.notice()!.textContent).toContain(en["state.notSaved"])
    click(o, "action.retry")
    await flush()
    expect(o.status()).toBe(en["state.filling"])
    await o.asks[3]!.refuse()
    expect(o.status()).toBe("")
    await save(o)
    expect(o.runs()).toHaveLength(1)
    expect(o.runs()[0]!.values).toMatchObject({ client: "c1", total: 8 })
  })

  it("правка замість чекання: стан каже, що нічого не збережено, до нового натиску", async () => {
    const o = await filled()
    await choose(o, "c1")
    await save(o)
    type(o, "title", "newer")
    expect(isBusy(o)).toBe(false)
    expect(o.status()).toBe(en["state.notSaved"])
    act(() => o.input("client")!.focus())
    await flush()
    await o.asks[1]!.answer({ values: { total: 7 } })
    await o.asks[2]!.answer({ values: { total: 9 } })
    expect(o.input("total")!.value).toBe("9")
    expect(o.status()).toBe(en["state.notSaved"])
    expect(o.runs()).toEqual([])
    await save(o)
    expect(o.runs()).toHaveLength(1)
    expect(o.status()).not.toBe(en["state.notSaved"])
  })

  it("збережений запис питає вже за своїм ключем", async () => {
    const o = await filled()
    await save(o)
    await choose(o, "c1")
    const { id } = o.runs()[0]!
    expect(o.asks[1]!.request).toMatchObject({
      target: { id },
      cause: { type: "change", changed: [{ attribute: "client" }] },
    })
  })
})
