// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createDataRuntime,
  type DataLogEntry,
  type DataRuntime,
} from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogForm,
  CatalogFormElement,
  ClientCatalog,
} from "simetra/model"
import { en, uk, type ObjectForm, type ObjectForms } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  TASK,
  key,
  settle,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { confirmDiscard } from "../../__tests__/dialog.support"
import { installStyles } from "../../__tests__/stylesheet"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { CardHost } from "../card-host"
import {
  click,
  opened as openedNew,
  save,
  type as typeNew,
} from "./new-card.support"

/*
 * Код форми в справжній картці збереженого запису над справжнім ядром: людина
 * вводить через DOM, оракул — те, що видно, і те, що дійшло до сервера. Правила
 * самого виконавця доводить `ui/model/__tests__/form-handler.test.ts`.
 */

const K = key(1)
const LINES = [key(501), key(502)] as const

const elementId = (n: number) =>
  `00000000-0000-4000-8000-${String(700 + n).padStart(12, "0")}`
let elements = 0
const plain = (name: string, type: "Integer" | "Boolean" | "String") =>
  catalogEntryAttribute({
    ...{ name, column: name, type, required: false, maxLength: undefined },
    id: elementId(++elements),
  })
const DOCUMENT = catalogEntry({
  attributes: [
    ...task.attributes,
    plain("total", "Integer"),
    plain("note", "String"),
    plain("urgent", "Boolean"),
  ],
  tabularSections: [
    catalogEntrySection({
      attributes: [
        plain("qty", "Integer"),
        plain("price", "Integer"),
        plain("amount", "Integer"),
        plain("gift", "Boolean"),
      ],
    }),
  ],
})

const own = { movable: true }
/** Форма з усіма полями й колонками, де обидві суми — лише для читання. */
const CLOSED: CatalogFormElement[] = [
  ...DOCUMENT.attributes.flatMap(({ id, name }) =>
    id === undefined
      ? []
      : [
          {
            ...{ type: "field" as const, attribute: id, ...own },
            readOnly: name === "total",
          },
        ]
  ),
  ...DOCUMENT.tabularSections.map(({ id, attributes }) => ({
    ...{ type: "table" as const, section: id, ...own },
    children: attributes.map((one) => ({
      ...{ type: "column" as const, attribute: one.id!, ...own },
      readOnly: one.name === "amount",
    })),
  })),
]

type Args = Parameters<ObjectForm["change"]>[0]
/** Сума зміненого рядка й підсумок з усіх рядків. */
function count({ change, draft }: Args) {
  const lines = draft.lines("lines")
  for (const line of lines)
    if ("rowId" in change && change.rowId === line.id)
      line.set("amount", Number(line.get("qty")) * Number(line.get("price")))
  draft.set(
    "total",
    lines.reduce((sum, line) => sum + Number(line.get("amount")), 0)
  )
}
const loads = (change: (args: Args) => void) => () =>
  Promise.resolve({ default: { change } as ObjectForm })

/** Картка бере з розділу лише форму. */
const withForm = (catalog: ClientCatalog, elements: CatalogForm["elements"]) =>
  ({
    ...catalog,
    interface: {
      objects: [
        {
          id: DOCUMENT.id,
          form: {
            ...{ arrangement: "stream", threshold: 4, customizable: true },
            elements,
          },
        },
      ],
    },
  }) as unknown as ClientCatalog

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

async function open(
  load: ObjectForms[string] | undefined,
  locale: "en" | "uk" = "en",
  form?: CatalogForm["elements"]
) {
  const objects = [DOCUMENT, ...OBJECTS.slice(1)]
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(TASK, taskValues(1, { total: 30 }))
  fake.setLines(TASK, K, "lines", [
    { ref: LINES[0], lineNumber: 1, qty: 1, price: 10, amount: 10 },
    { ref: LINES[1], lineNumber: 2, qty: 2, price: 10, amount: 20 },
  ])
  const catalog = testCatalog(objects)
  const log: DataLogEntry[] = []
  const { runtime } = createTestRuntime({
    ...{ fake, catalog },
    create: (options) =>
      createDataRuntime({
        ...{ ...options, catalog },
        log: (entry) => void log.push(entry),
      }),
  })
  runtimes.push(runtime)
  render(
    createElement(
      MessagesProvider,
      { locale },
      createElement(
        CatalogProvider,
        {
          catalog: form === undefined ? catalog : withForm(catalog, form),
          forms: load === undefined ? {} : { [TASK]: load },
        },
        createElement(
          NavigationProvider,
          {
            adapter: {
              openCard: () => {},
              list: () => undefined,
              newCard: () => undefined,
              openReport: () => undefined,
              useExitGuard: () => {},
              leave: (proceed: () => void) => proceed(),
              useLeaving: () => false,
            },
          },
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(runtime) },
            createElement(CardHost, { object: TASK, id: K })
          )
        )
      )
    )
  )
  await flush()
  return {
    log,
    server: () => ({
      total: fake.row(TASK, K)!.values.total,
      amounts: fake.linesOf(TASK, K, "lines").map(({ amount }) => amount),
      qty: fake.linesOf(TASK, K, "lines").map(({ qty }) => qty),
    }),
  }
}

const cell = (line: number, name: string) =>
  [...document.querySelectorAll("tr[data-line-key]")]
    .at(line)!
    .querySelector<HTMLInputElement>(`input[data-field="${name}"]`)!
const field = (name: string) =>
  document.querySelector<HTMLInputElement>(
    `[data-field-slot="${name}"] input[data-field="${name}"]`
  )!
/** Людина стає в поле й набирає; фокус лишається в полі. */
const type = (input: HTMLInputElement, value: string) =>
  act(() => {
    input.focus()
    fireEvent.change(input, { target: { value } })
  })
const goTo = (input: HTMLElement) => act(() => input.focus())
const press = async (name: string) => {
  act(() => void fireEvent.click(screen.getByRole("button", { name })))
  await flush()
}
const shown = () => ({
  amounts: [...document.querySelectorAll("tr[data-line-key]")].map(
    (_, line) => cell(line, "amount").value
  ),
  total: field("total").value,
})
const notice = () => document.querySelector<HTMLElement>("[data-form-code]")

describe("правку завершено — залежні значення одразу нові", () => {
  it("вихід із клітинки: сума рядка й документа нові, сусідній рядок той самий", async () => {
    const o = await open(loads(count))
    type(cell(1, "qty"), "3")
    expect(shown()).toEqual({ amounts: ["10", "20"], total: "30" })
    // Фокус іде саме в клітинку, яку обробник пише: він там і лишається.
    goTo(cell(1, "amount"))
    expect(shown()).toEqual({ amounts: ["10", "30"], total: "40" })
    expect(document.activeElement).toBe(cell(1, "amount"))
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 40, amounts: [10, 30], qty: [1, 3] })
    expect(shown()).toEqual({ amounts: ["10", "30"], total: "40" })
  })

  it("Enter в останньому рядку: спершу пораховано, тоді додано рядок", async () => {
    const seen: unknown[] = []
    await open(
      loads((args) => {
        seen.push(args.change.type)
        count(args)
      })
    )
    type(cell(1, "qty"), "3")
    act(() => void fireEvent.keyDown(cell(1, "qty"), { key: "Enter" }))
    expect(seen).toEqual(["cell", "add"])
    expect(document.querySelectorAll("tr[data-line-key]")).toHaveLength(3)
    expect(cell(1, "amount").value).toBe("30")
  })

  it("вибір завершує сам, текст шапки — вихід: по одному виклику на правку", async () => {
    const seen: unknown[] = []
    await open(loads(({ change }) => void seen.push(change)))
    act(() => void fireEvent.click(cell(0, "gift")))
    expect(seen).toEqual([
      { type: "cell", section: "lines", rowId: LINES[0], attribute: "gift" },
    ])
    act(() => void fireEvent.click(field("urgent")))
    expect(seen.slice(1)).toEqual([{ type: "field", field: "urgent" }])
    type(field("note"), "x")
    expect(seen).toHaveLength(2)
    goTo(field("total"))
    expect(seen.slice(2)).toEqual([{ type: "field", field: "note" }])
  })

  it("«Зберегти» з фокусом у полі несе нову суму", async () => {
    const o = await open(loads(count))
    type(cell(0, "qty"), "5")
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 70, amounts: [50, 20], qty: [5, 2] })
  })

  it("об'єкт без коду форми: правка нічого більше не пише, смуги немає", async () => {
    const o = await open(undefined)
    type(cell(0, "qty"), "5")
    goTo(field("note"))
    expect(shown()).toEqual({ amounts: ["10", "20"], total: "30" })
    expect(notice()).toBeNull()
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 30, amounts: [10, 20], qty: [5, 2] })
  })
})

describe("код ще не завантажено", () => {
  it("поля відкриті, а завершене до коду пораховано з його приходом", async () => {
    let arrive!: () => void
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    await open(() => arrived.then(loads(count)))
    type(cell(1, "qty"), "3")
    goTo(field("note"))
    expect(shown()).toEqual({ amounts: ["10", "20"], total: "30" })
    expect(notice()).toBeNull()
    arrive()
    await flush()
    expect(shown()).toEqual({ amounts: ["10", "30"], total: "40" })
  })

  it("збій: смуга, введене на місці, «Повторити» просить модуль знову й рахує", async () => {
    const load = vi
      .fn(loads(count))
      .mockImplementationOnce(() => Promise.reject(new Error("offline")))
      .mockImplementationOnce(() => Promise.reject(new Error("offline")))
    await open(load)
    expect(notice()?.dataset.formCode).toBe("load")
    expect(notice()?.textContent).toContain(
      "The code of this form did not load. The dependent values may not have been recomputed. Check them."
    )
    type(cell(1, "qty"), "3")
    goTo(field("note"))
    await press(en["action.retry"])
    expect(load).toHaveBeenCalledTimes(2)
    expect(notice()).not.toBeNull()
    expect(cell(1, "qty").value).toBe("3")
    await press(en["action.retry"])
    expect(load).toHaveBeenCalledTimes(3)
    expect(notice()).toBeNull()
    expect(shown()).toEqual({ amounts: ["10", "30"], total: "40" })
  })

  it("збій збереження не спиняє: на сервер іде введене; журнал несе сам виняток", async () => {
    const error = new Error("offline")
    const o = await open(() => Promise.reject(error))
    expect(o.log).toEqual([
      { kind: "form-handler-failed", object: TASK, phase: "load", error },
    ])
    expect(o.log[0]).toHaveProperty("error", error)
    type(cell(1, "qty"), "3")
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 30, amounts: [10, 20], qty: [1, 3] })
  })

  it.each([
    ["порожній default", { default: {} }],
    ["без default", {}],
  ])(
    "модуль без `change` (%s) — збій зі своїм кодом, помилку несе й журнал",
    async (_, module) => {
      const write = vi.fn(() => Promise.resolve())
      vi.stubGlobal("navigator", {
        ...navigator,
        clipboard: { writeText: write },
      })
      try {
        const { log } = await open((() =>
          Promise.resolve(module)) as ObjectForms[string])
        expect(log).toEqual([
          {
            ...{ kind: "form-handler-failed", object: TASK, phase: "load" },
            error: expect.objectContaining({
              code: "ui.object-form-no-change",
            }) as Error,
          },
        ])
        expect(notice()?.dataset.formCode).toBe("load")
        await press(en["action.copyCode"])
        expect(write).toHaveBeenCalledWith("ui.object-form-no-change")
      } finally {
        vi.unstubAllGlobals()
      }
    }
  )
})

describe("код форми кинув", () => {
  const failing = () => {
    let broken = true
    return {
      mend: () => void (broken = false),
      load: loads((args) => {
        count(args)
        if (broken) throw new Error("broken")
      }),
    }
  }

  it("смуга до наступного успіху, правка лишається, «Зберегти» пише", async () => {
    const code = failing()
    const o = await open(code.load, "uk")
    type(cell(1, "qty"), "3")
    goTo(field("note"))
    expect(shown()).toEqual({ amounts: ["10", "20"], total: "30" })
    expect(notice()?.textContent).toBe(
      "Код форми не спрацював. Залежні значення могли не перерахуватись. Перевірте їх."
    )
    expect(o.log).toEqual([
      {
        ...{ kind: "form-handler-failed", object: TASK, phase: "change" },
        error: new Error("broken"),
      },
    ])
    await press(uk["action.save"])
    expect(o.server()).toEqual({ total: 30, amounts: [10, 20], qty: [1, 3] })
    // Чи порахував залежне сервер, платформа не знає
    expect(notice()).not.toBeNull()
    code.mend()
    type(cell(1, "qty"), "4")
    goTo(field("note"))
    expect(notice()).toBeNull()
    expect(shown()).toEqual({ amounts: ["10", "40"], total: "50" })
  })

  // Правку завершує вихід, а вихід дає сам натиск: смуга, що стала б одразу,
  // зсунула б кнопку з-під вказівника, і натиск пропав би.
  it("доки вказівник натиснуто, нова смуга місця не займає", async () => {
    const remove = installStyles("simetra-card\\[data-pressing\\]")
    try {
      await open(failing().load)
      type(cell(1, "qty"), "3")
      fireEvent.pointerDown(field("note"))
      goTo(field("note"))
      expect(getComputedStyle(notice()!).position).toBe("absolute")
      fireEvent.pointerUp(field("note"))
      await flush()
      const place = () => getComputedStyle(notice()!).position
      await vi.waitFor(() => expect(place()).not.toBe("absolute"))
      // Та, що вже стоїть, місце тримає: форма вгору не стрибне.
      fireEvent.pointerDown(field("note"))
      expect(place()).not.toBe("absolute")
    } finally {
      remove()
    }
  })
})

/** Показане місце суми: шапка чи клітинка рядка; контрола в ньому немає. */
const views = () => {
  const text = (place: Element) => {
    expect(place.querySelector("input")).toBeNull()
    return place.querySelector("[data-field]")!.textContent
  }
  return {
    amounts: [...document.querySelectorAll("tr[data-line-key]")].map((row) =>
      text(row.querySelector('td:has(> * [data-field="amount"])')!)
    ),
    total: text(document.querySelector('[data-field-slot="total"]')!),
  }
}
const saveButton = () => screen.getByRole("button", { name: en["action.save"] })

describe("суми лише для читання", () => {
  it("код пише й далі, контрола немає, збереження несе суми", async () => {
    const o = await open(loads(count), "en", CLOSED)
    expect(views()).toEqual({ amounts: ["10", "20"], total: "30" })
    type(cell(1, "qty"), "3")
    goTo(field("note"))
    expect(views()).toEqual({ amounts: ["10", "30"], total: "40" })
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 40, amounts: [10, 30], qty: [1, 3] })
    expect(views()).toEqual({ amounts: ["10", "30"], total: "40" })
  })

  it("відкинуте в іншій клітинці не губить ні сум, ні решти введеного", async () => {
    const o = await open(
      loads((args) => {
        const typed = args.draft.lines("lines").map((line) => line.get("qty"))
        if (!typed.includes(undefined)) count(args)
      }),
      "en",
      CLOSED
    )
    type(field("note"), "kept")
    type(cell(0, "qty"), "5")
    goTo(field("note"))
    type(cell(1, "qty"), "-")
    goTo(field("note"))
    expect(cell(1, "qty").getAttribute("aria-invalid")).toBe("true")
    expect(cell(1, "qty").value).toBe("-")
    expect(field("note").value).toBe("kept")
    expect(cell(0, "qty").value).toBe("5")
    expect(views()).toEqual({ amounts: ["50", "20"], total: "70" })
    type(cell(1, "qty"), "3")
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 80, amounts: [50, 30], qty: [5, 3] })
  })

  // Людина суми не виправить, тож без причини «Зберегти» мовчки стояло б.
  it("записане кодом поле не бере: причину видно, виправлена ціна пускає запис", async () => {
    const o = await open(loads(count), "en", CLOSED)
    const refusals = () => [...document.querySelectorAll("[data-field-error]")]
    type(cell(0, "price"), "2147483647")
    type(cell(0, "qty"), "2")
    goTo(field("note"))
    expect(refusals()).toHaveLength(2)
    expect(
      document.querySelector('[data-field-slot="total"] [data-field-error]')
        ?.textContent
    ).toBeTruthy()
    expect(saveButton().getAttribute("aria-disabled")).toBe("true")
    type(cell(0, "price"), "10")
    goTo(field("note"))
    expect(refusals()).toHaveLength(0)
    await press(en["action.save"])
    expect(o.server()).toEqual({ total: 40, amounts: [20, 20], qty: [2, 2] })
  })
})

describe("картка нового запису", () => {
  const { attributes, tabularSections } = DOCUMENT
  const create = (load: ObjectForms[string], form?: CatalogForm["elements"]) =>
    openedNew({
      entry: { attributes, tabularSections },
      form,
      forms: { [TASK]: load },
    })
  /** Рядок 2 × 10; фокус лишається в кількості. */
  const addLine = async () => {
    act(
      () => void fireEvent.click(document.querySelector('[data-do="addLine"]')!)
    )
    await flush()
    type(cell(-1, "price"), "10")
    type(cell(-1, "qty"), "2")
  }

  it("суми лише для читання: рахує код, запис їх несе", async () => {
    const o = await create(loads(count), CLOSED)
    typeNew(o, "title", "new")
    act(() => void fireEvent.click(screen.getByRole("tab", { name: "lines" })))
    await addLine()
    goTo(cell(0, "price"))
    expect(views()).toEqual({ amounts: ["20"], total: "20" })
    await save(o)
    const { id } = o.runs()[0]!
    expect(o.fake.row(TASK, id)!.values.total).toBe(20)
    expect(
      o.fake.linesOf(TASK, id, "lines").map(({ amount }) => amount)
    ).toEqual([20])
    expect(views()).toEqual({ amounts: ["20"], total: "20" })
  })

  it("ціну, введену пізніше за причину `fill`, лишено, а суми рядка й документа — за нею", async () => {
    const answers: ((value: unknown) => void)[] = []
    await openedNew({
      entry: {
        ...{ attributes, tabularSections },
        filling: { whenChanged: [{ attribute: "note" }] },
      },
      forms: { [TASK]: loads(count) },
      fill: () => new Promise((resolve) => void answers.push(resolve)),
    })
    const answer = async (value: unknown) => {
      answers.at(-1)!(value)
      await flush()
    }
    await answer({})
    await addLine()
    type(field("note"), "c2")
    goTo(cell(0, "price"))
    type(cell(0, "price"), "7")
    goTo(field("note"))
    await flush()
    const ref =
      document.querySelector<HTMLElement>("[data-line-key]")!.dataset.lineKey!
    const hook = {
      values: { total: 50 },
      tabularSections: {
        [tabularSections[0]!.id]: [{ id: ref, price: 25, amount: 50 }],
      },
    }
    await answer(hook)
    await answer(hook)
    expect(cell(0, "price").value).toBe("7")
    expect(shown()).toEqual({ amounts: ["14"], total: "14" })
    expect(answers).toHaveLength(3)
  })

  it("вихід рахує рядок і документ, сусідній той самий; «Зберегти» з фокусом у полі несе суму", async () => {
    const o = await create(loads(count))
    typeNew(o, "title", "new")
    await addLine()
    goTo(cell(0, "price"))
    expect(shown()).toEqual({ amounts: ["20"], total: "20" })
    await addLine()
    type(cell(1, "qty"), "3")
    goTo(field("note"))
    expect(shown()).toEqual({ amounts: ["20", "30"], total: "50" })
    type(cell(0, "qty"), "5")
    await save(o)
    const { id } = o.runs()[0]!
    expect(o.runs()).toHaveLength(1)
    expect(o.fake.row(TASK, id)!.values.total).toBe(80)
    expect(
      o.fake.linesOf(TASK, id, "lines").map(({ amount }) => amount)
    ).toEqual([50, 30])
    expect(shown()).toEqual({ amounts: ["50", "30"], total: "80" })
  })

  it("код прийшов згодом: завершене пораховано; «Скасувати» знімає смугу збою", async () => {
    let arrive!: () => void
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    let broken = false
    const o = await create(() =>
      arrived.then(
        loads((args) => {
          if (broken) throw new Error("broken")
          count(args)
        })
      )
    )
    await addLine()
    goTo(field("note"))
    expect(field("total").value).toBe("")
    arrive()
    await flush()
    expect(shown()).toEqual({ amounts: ["20"], total: "20" })
    broken = true
    type(cell(0, "qty"), "3")
    goTo(field("note"))
    expect(notice()?.dataset.formCode).toBe("change")
    click(o, "action.cancel")
    act(confirmDiscard)
    await flush()
    expect(notice()).toBeNull()
  })
})
