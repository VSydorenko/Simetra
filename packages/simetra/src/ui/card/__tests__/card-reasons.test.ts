// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { describe, expect, it } from "vitest"
import { writerOf } from "simetra/data"
import type { CatalogFormElement } from "simetra/model"
import { en } from "simetra/ui/model"
import {
  S,
  TASK,
  key,
  postedTask,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import {
  SECTION_ID,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { settleFocus } from "../../__tests__/dialog.support"
import { CardHost } from "../card-host"
import { NewCardWindow } from "../new-card-window"
import { click, flush, opened, save, type } from "./new-card.support"

/*
 * Відмова з причинами на екрані справжньої картки: кожна відкрита причина стоїть
 * рівно раз — на своєму місці або у смузі. Форма: «Main» (title, notes лише для
 * читання), «More» (rank), вкладка таблиці з qty, amount і лише для читання
 * comment. `status` у форму не входить.
 */
const K = key(1)
const uuid = (n: number) => `00000000-0000-4000-8000-000000000${n}`
const own = { movable: true }
const field = (attribute: string, readOnly = false): CatalogFormElement => ({
  type: "field",
  attribute,
  ...(readOnly ? { readOnly } : {}),
  ...own,
})
const plain = { required: false, maxLength: undefined }
const integer = (n: number, name: string) =>
  catalogEntryAttribute({
    ...{ id: uuid(n), name, column: name, ...plain },
    type: "Integer",
  })
const [section] = task.tabularSections
const entry = {
  attributes: [...task.attributes, integer(321, "rank")],
  tabularSections: [
    {
      ...section!,
      attributes: [
        ...section!.attributes,
        { ...integer(322, "amount"), total: true as const },
      ],
    },
  ],
}
const FORM: CatalogFormElement[] = [
  field(uuid(111)),
  field(uuid(114), true),
  {
    type: "tabs",
    id: uuid(401),
    children: [
      {
        type: "tab",
        id: uuid(402),
        title: { en: "More" },
        children: [field(uuid(321))],
        ...own,
      },
    ],
    ...own,
  },
  {
    type: "table",
    section: SECTION_ID,
    children: [
      { type: "column", attribute: uuid(115), ...own },
      { type: "column", attribute: uuid(322), ...own },
      { type: "column", attribute: uuid(116), readOnly: true, ...own },
    ],
    ...own,
  },
]

const LINES = [1, 2, 3].map((n) => ({
  ref: key(10 + n),
  lineNumber: n,
  ...{ qty: n, amount: n * 10, comment: null },
}))

type Given = string | undefined | readonly [string | undefined, string]
/** Кожна причина має слова застосунку, з місцем чи без. */
const refusal = (given: readonly Given[]) => ({
  code: "command.rejected" as const,
  reason: "r0",
  fate: "not_applied" as const,
  problems: given.map((one, i) => {
    const [path, words] = typeof one === "object" ? one : [one, `R${i}`]
    return {
      code: `r${i}`,
      message: { en: words },
      ...(path === undefined ? {} : { path }),
    }
  }),
})

async function open(options: Parameters<typeof opened>[0] = {}) {
  const o = await opened({
    entry,
    form: FORM,
    seed: (fake) => fake.setLines(TASK, K, "lines", LINES),
    host: ({ object }) => createElement(CardHost, { object, id: K }),
    ...options,
  })
  return { ...o, ...reading(o.c) }
}

/** Що бачить людина на картці. */
function reading(c: HTMLElement) {
  const texts = (selector: string, within: Element | null = c) =>
    [...(within?.querySelectorAll(selector) ?? [])].map((e) => e.textContent)
  const rows = () => [
    ...c.querySelectorAll<HTMLElement>(
      '[data-section="lines"] tr[data-line-key]'
    ),
  ]
  const at = (row: number, name: string) =>
    rows()[row]!.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!
  const live = (kind: "assertive" | "polite", status: string) =>
    c.querySelector(`[aria-live="${kind}"][data-status="${status}"]`)
  return {
    ...{ texts, rows, at },
    /** Речення смуги; `undefined` — лічильника немає. */
    sentence: () => c.querySelector("[data-reasons]")?.textContent,
    /** Причини у смузі. */
    listed: () => texts("[data-refusal-reason]"),
    inField: (name: string) =>
      texts(`[data-field-slot="${name}"] [data-field-error]`),
    inCell: (row: number, name: string) =>
      texts("[data-field-error]", at(row, name).closest("td")),
    overTable: () => texts("[data-section-error]"),
    arrived: () => live("assertive", "security")?.textContent,
    later: () => live("polite", "reasons")?.textContent,
    openTab: () =>
      c.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?.textContent,
    tab: (name: string) =>
      screen.getByRole("tab", { name: new RegExp(`^${name}`) }),
    go: (name: string) =>
      act(
        () =>
          void fireEvent.click(
            screen.getByRole("tab", { name: new RegExp(`^${name}`) })
          )
      ),
    next: () => screen.queryByRole("button", { name: "Go to the next reason" }),
    /** Натиск миші забирає фокус із поля на кнопку. */
    async pressNext() {
      const button = c.querySelector<HTMLElement>(
        '[data-action="next-reason"]'
      )!
      act(() => button.focus())
      act(() => void fireEvent.click(button))
      await flush()
    },
    focused: () => {
      const active = document.activeElement as HTMLElement | null
      const row = active?.closest<HTMLElement>("tr[data-line-key]")
      const { field } = active?.dataset ?? {}
      return row == null ? field : `${rows().indexOf(row)}.${field}`
    },
    enter: (row: number, name: string, value: string) =>
      act(() => void fireEvent.change(at(row, name), { target: { value } })),
    described: (element: Element) =>
      (element.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent),
  }
}
type Card = Awaited<ReturnType<typeof open>>

/** Людина править назву, тисне «Зберегти» й дістає відмову. */
async function refused(
  given: readonly Given[],
  over: Record<string, unknown> = {},
  options?: Parameters<typeof opened>[0]
) {
  const o = await open(options)
  type(o, "title", "mine")
  o.server.refuse({ ...refusal(given), ...over })
  await pressSave(o)
  return o
}
/** Кнопка дістає фокус, як від миші чи клавіатури. */
async function pressSave(o: Card) {
  act(() => o.button("action.save")!.focus())
  await save(o)
}
/** Сама відмова журналу лишається: картка закривається й відкривається знову. */
async function openDocument(posted = false) {
  let turn = 0
  const o = await open({
    host: ({ object }) => createElement(CardHost, { key: turn, object, id: K }),
    entry: {
      ...postedTask,
      ...entry,
      attributes: [...entry.attributes, ...postedTask.attributes.slice(-2)],
    },
    seed: (fake) => {
      fake.setLines(TASK, K, "lines", LINES)
      fake.edit(TASK, K, { posted, deletionMark: false })
    },
  })
  const reopen = async () => {
    turn++
    o.rerender()
    await flush()
  }
  return { ...o, reopen }
}
/** Проведення без правок. */
async function refusePosting(o: Card, given: readonly Given[]) {
  o.server.refuse(refusal(given))
  act(() => o.button("action.post")!.focus())
  click(o, "action.post")
  await flush()
}
/** Причини навмисно не в порядку форми. */
const MANY = [
  undefined,
  "rank",
  "lines.2.amount",
  "status",
  "lines.0.qty",
  "title",
]

describe("кожна причина — рівно раз: на своєму місці або у смузі", () => {
  it("поле, клітинки, закрита вкладка; сховане поле й причина без місця — у смузі", async () => {
    const o = await refused(MANY)
    expect(o.sentence()).toBe("Not saved. Reasons: 6")
    expect(o.inField("title")).toEqual(["R5"])
    expect(o.inField("rank")).toEqual(["R1"])
    expect(o.inCell(0, "qty")).toEqual(["R4"])
    expect(o.inCell(2, "amount")).toEqual(["R2"])
    // Без місця — остання, хоч прийшла першою.
    expect(o.listed()).toEqual(["status: R3", "R0"])
    for (let i = 0; i < MANY.length; i++)
      expect(o.c.textContent!.split(`R${i}`)).toHaveLength(2)
    expect(o.button("action.copyCode")).toBeUndefined()
  })

  it("поле й колонка лише для читання — у смузі, з назвою і чинним номером рядка", async () => {
    const o = await refused(["notes", "lines.1.comment", "title"])
    expect(o.inField("notes")).toEqual([])
    expect(o.listed()).toEqual(["notes: R0", "lines, line 2, comment: R1"])
    o.go("lines")
    act(
      () =>
        void fireEvent.click(
          o.rows()[0]!.querySelector('[data-action="more"]')!
        )
    )
    const remove = await waitFor(() =>
      screen.getByRole("menuitem", { name: en["action.removeLine"] })
    )
    act(() => void fireEvent.click(remove))
    await flush()
    expect(o.listed()).toEqual(["notes: R0", "lines, line 1, comment: R1"])
  })

  it("рядок прибрав хтось інший: його причини переходять у смугу без чужого номера", async () => {
    const o = await openDocument()
    await refusePosting(o, ["title", "lines.1.qty", "lines.1"])
    expect(o.inCell(1, "qty")).toEqual(["R2", "R1"])
    o.fake.setLines(TASK, K, "lines", [LINES[0]!, LINES[2]!])
    await act(() => o.events.foreignChange(TASK, K, { rank: 1 }))
    await flush()
    expect(o.rows()).toHaveLength(2)
    expect(o.at(1, "qty").value).toBe("3")
    expect(o.sentence()).toBe("Not posted. Reasons: 3")
    expect(o.listed()).toEqual(["lines: R2", "lines, qty: R1"])
  })

  it("дві причини одного місця видно обидві, і обидві описують поле", async () => {
    const o = await refused(["title", "title", "lines.0.qty", "lines.0.qty"])
    expect(o.inField("title")).toEqual(["R0", "R1"])
    expect(o.inCell(0, "qty")).toEqual(["R2", "R3"])
    expect(o.described(o.input("title")!)).toContain("R0R1")
    expect(o.described(o.at(0, "qty"))).toContain("R2R3")
    expect(o.input("title")!.getAttribute("aria-invalid")).toBe("true")
    expect(o.at(0, "qty").getAttribute("aria-invalid")).toBe("true")
    expect(o.at(1, "qty").getAttribute("aria-invalid")).toBeNull()
  })

  it("причина всієї таблиці — під її заголовком, рядка без поля — у рядку", async () => {
    const o = await refused(["lines", "lines.1"])
    expect(o.overTable()).toEqual(["R0"])
    const region = o.c.querySelector('[role="region"]:has([data-section])')!
    expect(o.described(region)).toEqual(["R0"])
    expect(o.inCell(1, "qty")).toEqual(["R1"])
    expect(o.described(o.at(1, "qty"))).toContain("R1")
    // Винне не саме поле, а весь рядок.
    expect(o.at(1, "qty").getAttribute("aria-invalid")).toBeNull()
    expect(o.listed()).toEqual([])
    o.enter(1, "amount", "7")
    expect(o.overTable()).toEqual([])
    expect(o.sentence()).toBeUndefined()
  })

  it("причина рядка описує перше поле, у яке можна стати, хоч стоїть у першій колонці", async () => {
    const [comment, qty] = [uuid(116), uuid(115)]
    const o = await refused(
      ["lines.0"],
      {},
      {
        form: [
          field(uuid(111)),
          {
            type: "table",
            section: SECTION_ID,
            children: [
              { type: "column", attribute: comment, readOnly: true, ...own },
              { type: "column", attribute: qty, ...own },
            ],
            ...own,
          },
        ],
      }
    )
    expect(o.described(o.at(0, "qty"))).toContain("R0")
    expect(o.inCell(0, "qty")).toEqual([])
    expect(o.focused()).toBe("0.qty")
  })

  it("підсумки рахують далі: причина не робить значення невідомим", async () => {
    const o = await open()
    o.go("lines")
    const foot = () => o.c.querySelector(".simetra-card__totals")!.textContent
    const before = foot()
    expect(before).toContain("60")
    type(o, "title", "mine")
    o.server.refuse(refusal(["lines.0.amount", "lines"]))
    await pressSave(o)
    expect(o.inCell(0, "amount")).toEqual(["R0"])
    expect(foot()).toBe(before)
  })
})

describe("смуга", () => {
  it("нову відмову каже наполегливий регіон, число після виправлення — ввічливий; перелік не живий", async () => {
    const o = await open()
    expect([o.arrived(), o.later()]).toEqual(["", ""])
    type(o, "title", "mine")
    o.server.refuse(refusal(["title", "status", undefined]))
    await pressSave(o)
    expect([o.arrived(), o.later()]).toEqual(["Not saved. Reasons: 3", ""])
    for (const one of o.c.querySelectorAll(
      "[data-refusal-reason], [data-field-error]"
    ))
      expect(one.closest("[aria-live]")).toBeNull()
    const list = screen.getByRole("region", { name: "Other reasons" })
    expect(list.tabIndex).toBe(0)
    type(o, "title", "better")
    expect([o.arrived(), o.later()]).toEqual(["", "Not saved. Reasons: 2"])
    // Друга відмова з тим самим числом — знову нова.
    o.server.refuse(refusal(["title", undefined]))
    await pressSave(o)
    expect([o.arrived(), o.later()]).toEqual(["Not saved. Reasons: 2", ""])
  })

  it("обрізаний перелік каже, скільки показано, а не скільки всього", async () => {
    const o = await refused(["title", "lines.0.qty", undefined], {
      problemsTruncated: true,
    })
    expect(o.sentence()).toBe("Not saved. Over 100 reasons, 3 shown")
    // Кожна причина в картці — сама: «ще» каже лише текст поза нею.
    expect(o.c.textContent).not.toContain("More reasons")
    type(o, "title", "better")
    expect(o.sentence()).toBe("Not saved. Over 100 reasons, 2 shown")
  })

  it("усе виправлено — смуги немає", async () => {
    const o = await refused(["title", "lines.0.qty"])
    o.enter(0, "qty", "9")
    type(o, "title", "better")
    expect(o.sentence()).toBeUndefined()
    expect(o.c.querySelector("[data-save-error]")).toBeNull()
  })

  it.each([
    ["без місця", undefined, "R0"],
    ["про сховане поле", "status", "status: R0"],
  ])("єдина причина %s — її текст, без лічильника", async (_, path, words) => {
    const o = await refused([path])
    expect(o.arrived()).toBe(words)
    expect(o.sentence()).toBeUndefined()
    expect(o.listed()).toEqual([])
    expect(o.next()).toBeNull()
    expect(o.button("action.copyCode")).toBeDefined()
  })

  it("єдина причина з місцем — та сама смуга з одиницею", async () => {
    const o = await refused(["title"])
    expect(o.sentence()).toBe("Not saved. Reasons: 1")
    expect(o.inField("title")).toEqual(["R0"])
    expect(o.next()).not.toBeNull()
  })

  it("кілька причин без жодного місця: кнопки немає", async () => {
    const o = await refused([undefined, "status"])
    expect(o.sentence()).toBe("Not saved. Reasons: 2")
    expect(o.next()).toBeNull()
  })

  it("невдале проведення каже «не проведено»", async () => {
    const o = await openDocument()
    await refusePosting(o, ["title", undefined])
    expect(o.sentence()).toBe("Not posted. Reasons: 2")
    expect(o.focused()).toBe("title")
    // Відкрита наново картка бере дію з мутації рядка.
    await o.reopen()
    expect(o.sentence()).toBe("Not posted. Reasons: 2")
  })

  it("проведення, чию відмову каже саме поле: стан — словами рядка списку", async () => {
    const o = await openDocument()
    o.server.refuse({
      ...{ code: "command.invalid", fate: "not_applied" },
      ...{ path: "title", pathKind: "attribute" },
    })
    click(o, "action.post")
    await flush()
    expect(o.inField("title")).toHaveLength(1)
    expect(o.c.textContent).toContain(en["state.failedPost"])
    expect(o.c.textContent).not.toContain(en["state.failed"])
  })

  it("проведення з правками каже й про незбережене, також відкрите наново", async () => {
    const o = await openDocument()
    type(o, "title", "mine")
    o.server.refuse({
      ...refusal(["title", undefined]),
      operation: "post",
    })
    click(o, "action.saveAndPost")
    await flush()
    const words = "Not saved and not posted. Reasons: 2"
    expect(o.sentence()).toBe(words)
    expect(o.c.textContent).not.toContain(en["posting.notReposted"])
    await o.reopen()
    expect(o.input("title")!.value).toBe("t1")
    expect(o.sentence()).toBe(words)
  })

  it.each([
    ["post", "posting.notReposted"],
    ["unpost", "posting.notReopened"],
    [undefined, undefined],
  ] as const)(
    "збереження проведеного документа, відмовив крок %s: одна фраза, точніша",
    async (operation, lead) => {
      const o = await openDocument(true)
      type(o, "title", "mine")
      o.server.refuse({
        ...refusal(["title", undefined]),
        ...(operation === undefined ? {} : { operation }),
      })
      await pressSave(o)
      const words = `${lead === undefined ? "Not saved." : en[lead]} Reasons: 2`
      expect(o.sentence()).toBe(words)
      const said = o.c.textContent.split("Reasons: 2")[0]!
      expect(
        said.split(lead === undefined ? "Not saved" : en[lead])
      ).toHaveLength(2)
      if (lead !== undefined) expect(o.c.textContent).not.toContain("Not saved")
      await o.reopen()
      expect(o.sentence()).toBe(words)
    }
  )

  it("новіша відмова того самого рядка витіснила власну: слова — про ту, чиї причини показано", async () => {
    const o = await openDocument()
    await refusePosting(o, ["title", undefined])
    expect(o.sentence()).toBe("Not posted. Reasons: 2")
    o.server.refuse(refusal(["title", undefined, undefined]))
    await act(async () => {
      await writerOf(o.runtime).perform(
        TASK,
        "post",
        { key: K, expectedVersion: 2 },
        { values: { rank: 7 } }
      ).settled
    })
    await flush()
    const words = "Not saved and not posted. Reasons: 3"
    expect(o.sentence()).toBe(words)
    await o.reopen()
    expect(o.sentence()).toBe(words)
  })

  it("позначка, якій відмовило скасування проведення, — її речення з числом", async () => {
    const o = await openDocument(true)
    o.server.refuse({
      ...refusal(["title", undefined]),
      operation: "unpost",
    })
    await act(async () => {
      await writerOf(o.runtime).perform(
        TASK,
        "markDeletion",
        { key: K, expectedVersion: 2 },
        { mark: true }
      ).settled
    })
    await flush()
    expect(o.sentence()).toBe(`${en["posting.notMarked"]} Reasons: 2`)
  })
})

describe("фокус і «До наступної»", () => {
  it("перша — після запису; далі від місця фокуса, через вкладки, по колу", async () => {
    const o = await refused(MANY)
    const stops: unknown[] = [o.focused()]
    for (let i = 0; i < 4; i++) {
      await o.pressNext()
      stops.push([o.openTab()?.split(",")[0], o.focused()])
    }
    expect(stops).toEqual([
      "title",
      ["More", "rank"],
      ["lines", "0.qty"],
      ["lines", "2.amount"],
      ["Main", "title"],
    ])
  })

  it("відлік — від поля, у якому людина була сама, також без причини", async () => {
    const o = await refused(["title", "lines.0.qty", "lines.2.qty"])
    o.go("lines")
    act(() => o.at(1, "amount").focus())
    await o.pressNext()
    expect(o.focused()).toBe("2.qty")
  })

  it("дві причини одного місця — одна зупинка; таблиця й рядок теж місця", async () => {
    const o = await refused(["title", "title", "lines", "lines.1"])
    await o.pressNext()
    expect(document.activeElement?.getAttribute("role")).toBe("region")
    await o.pressNext()
    expect(o.focused()).toBe("1.qty")
    await o.pressNext()
    expect(o.focused()).toBe("title")
  })

  it("на вузькій картці розгорнуто лише перший рядок із причиною, далі — той, куди йде фокус; виправлений не згортається", async () => {
    const o = await refused(["lines.0.qty", "lines.2.qty", "lines.2.amount"])
    const open = () =>
      o.rows().flatMap((row, i) => (row.dataset.open === undefined ? [] : [i]))
    expect(o.openTab()).toBe("lines")
    expect(open()).toEqual([0])
    expect(o.texts("[data-line-reasons]")).toEqual(["Reasons: 1", "Reasons: 2"])
    await o.pressNext()
    expect(o.focused()).toBe("2.qty")
    expect(open()).toEqual([0, 2])
    o.enter(2, "qty", "9")
    expect(open()).toEqual([0, 2])
    expect(o.texts("[data-line-reasons]")).toEqual(["Reasons: 1", "Reasons: 1"])
  })

  it("людина вже пише деінде — ні фокус, ні вкладка не рухаються", async () => {
    const o = await open()
    type(o, "title", "mine")
    o.server.refuse(refusal(["rank", "lines.0.qty"]))
    o.wire.hold = true
    act(() => o.button("action.save")!.focus())
    click(o, "action.save")
    act(() => o.input("title")!.focus())
    act(() => o.wire.release())
    await flush()
    expect(o.sentence()).toBe("Not saved. Reasons: 2")
    expect(o.openTab()).toBe("Main")
    expect(o.focused()).toBe("title")
  })

  it("таблиця, що стала наново, фокуса давньої цілі не повторює", async () => {
    const o = await refused(
      ["lines.0.qty", "title"],
      {},
      {
        rights: snapshotOf(
          ["read", "create", "update"].map((action) => readRow(S, { action }))
        ),
      }
    )
    await o.pressNext()
    expect(o.focused()).toBe("0.qty")
    const cell = o.at(0, "qty")
    await act(() => o.events.rightsNarrowed({ hold: true }))
    expect(o.rows()).toEqual([])
    act(() => (document.activeElement as HTMLElement).blur())
    await act(() => o.events.release())
    await flush()
    expect(o.at(0, "qty")).not.toBe(cell)
    expect(o.focused()).toBeUndefined()
  })

  it("відмова запису поза карткою фокуса й вкладки не рухає", async () => {
    const o = await open()
    o.server.refuse(refusal(["rank", undefined]))
    act(
      () =>
        void writerOf(o.runtime).update(
          TASK,
          K,
          { rank: 7 },
          { expectedVersion: o.fake.row(TASK, K)!.version }
        )
    )
    await flush()
    expect(o.sentence()).toBe("Not saved. Reasons: 2")
    expect(o.openTab()).toBe("Main")
    expect(document.activeElement).toBe(document.body)
  })
})

it("закрита вкладка каже, скільки причин на ній, відкрита — ні", async () => {
  const o = await refused(["title", "lines.0.qty", "lines.2.qty", "status"])
  const mark = `, ${en["card.tabRefused"]}`
  expect(o.tab("lines").textContent).toBe(`lines${mark}, reasons: 2`)
  expect(o.tab("Main").textContent).toBe("Main")
  o.go("lines")
  expect(o.tab("lines").textContent).toBe("lines")
  expect(o.tab("Main").textContent).toBe(`Main${mark}, reasons: 1`)
})

it.each([
  ["на сторінці", undefined],
  [
    "у вікні",
    ({ object }: { object: string }) =>
      createElement(NewCardWindow, {
        object,
        onCreated: () => {},
        onClose: () => {},
      }),
  ],
])("новий запис %s: ті самі місця, смуга й фокус", async (_, host) => {
  const made = await opened({ entry, form: FORM, host })
  await settleFocus()
  const o = { ...made, ...reading(made.c) }
  type(o, "title", "mine")
  o.server.refuse(refusal(["title", "rank", "status", undefined]))
  act(() => o.button("action.save")!.focus())
  await save(o)
  expect(o.stage()).toBe("new")
  expect(o.sentence()).toBe("Not saved. Reasons: 4")
  expect(o.inField("title")).toEqual(["R0"])
  expect(o.listed()).toEqual(["status: R2", "R3"])
  expect(o.focused()).toBe("title")
  await o.pressNext()
  expect(o.focused()).toBe("rank")
})
