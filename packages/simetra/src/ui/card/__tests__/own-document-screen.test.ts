// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { cardReader, type DataRuntime } from "simetra/data"
import type { CatalogEntry } from "simetra/model"
import { en, type MessageKey } from "simetra/ui/model"
import {
  OBJECTS,
  ROOT_OBJECTS,
  S,
  TASK,
  isCard,
  isSection,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  NEW_OBJECTS,
  OLD_OBJECTS,
  knownTask,
} from "../../../data/store/__tests__/unknown-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { documentServer } from "../../model/__tests__/document-server"
import { OwnDocumentScreen } from "./own-document-screen"

// Власний екран нового документа з рядками (спека чернетки ТЧ §5.2, §5.3) над
// справжнім ядром. Оракул — рядки фейкового сервера й те, що видно людині.

const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.restoreAllMocks()
})

const flush = () => act(async () => void (await settle()))
/** Назва не дорівнює імені: екран має показати її, а не логічне ім'я. */
const LINES_TITLE = "Goods"
const titled = (entry: CatalogEntry): CatalogEntry => ({
  ...entry,
  tabularSections: entry.tabularSections.map((section) => ({
    ...section,
    title: { en: LINES_TITLE },
  })),
})
const rights = (entry: CatalogEntry) => ({ ...entry, rights: catalogRights() })

async function opened({
  objects = OBJECTS.map(rights),
  known = objects,
  object = TASK,
}: {
  /** Каталог сервера. */
  objects?: readonly CatalogEntry[]
  /** Каталог, який завантажив клієнт. */
  known?: readonly CatalogEntry[]
  object?: string
} = {}) {
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  if (known === objects) seed(fake, 1, 1)
  else fake.insert(TASK, knownTask(1))
  const made = createTestRuntime({ fake, catalog: testCatalog(known) })
  runtimes.push(made.runtime)
  // Людина прийшла зі списку: епоху версій сесія вже знає.
  releases.push(
    cardReader(made.runtime, { object: TASK, id: key(1) }).subscribe(() => {})
  )
  await settle()
  const server = documentServer(made, object)
  const { container } = render(
    createElement(OwnDocumentScreen, {
      runtime: made.runtime,
      entry: titled(known.find((o) => `${o.kind}.${o.name}` === object)!),
      ...(object === TASK ? { scope: S } : {}),
    })
  )
  const find = (selector: string) =>
    container.querySelector<HTMLElement>(selector)
  const at = (selector: string) => {
    const found = find(selector)
    if (found === null) throw new Error(`no ${selector}`)
    return found
  }
  const ids = (selector: string, name: string) =>
    [...container.querySelectorAll<HTMLElement>(selector)].map((line) =>
      line.getAttribute(name)
    )
  const input = (selector: string, value: string) =>
    act(() => void fireEvent.change(at(selector), { target: { value } }))
  const cell = (line: string, name: string) =>
    `[data-line="${line}"] [data-cell="${name}"]`
  const press = async (name: string, within = "form") => {
    const button = at(`${within} [data-do="${name}"]`)
    expect(button, name).toHaveProperty("disabled", false)
    act(() => void fireEvent.click(button))
    await flush()
  }
  const lineIds = () => ids("[data-line]", "data-line") as string[]
  return {
    fake,
    server,
    wire: made.wire,
    events: serverEvents(made.runtime),
    find,
    text: (selector: string) => find(selector)?.textContent,
    stage: () => [at("form").dataset.stage, at("form").dataset.state],
    title: (value: string) => input('[data-field="title"]', value),
    value: (field: string) =>
      (at(`[data-field="${field}"]`) as HTMLInputElement).value,
    press,
    /** Дія є на екрані, і її можна натиснути. */
    offers: (name: string) =>
      find(`[data-do="${name}"]`)?.hasAttribute("disabled") === false,
    lineIds,
    /** Рядки, як їх видно: ключ і значення реквізиту. */
    shown: (name = "qty") =>
      lineIds().map((id) => [
        id,
        (at(cell(id, name)) as HTMLInputElement).value,
      ]),
    serverLines: () => ids("[data-server-line]", "data-server-line"),
    enter: (line: string, name: string, value: string) =>
      input(cell(line, name), value),
    /** Додає рядок, вводить клітинку й повертає ключ рядка. */
    async add(value: string, name = "qty") {
      await press("addLine")
      const id = lineIds().at(-1)!
      input(cell(id, name), value)
      return id
    },
    /** Жодного рядка не можна ні змінити, ні додати, ні видалити. */
    locked: () =>
      [
        ...container.querySelectorAll(
          '[data-cell], [data-do="addLine"], [data-do="removeLine"]'
        ),
      ].every((control) => control.hasAttribute("disabled")),
    /** Екран каже, що рядки ще не збережено. */
    unsaved: () => find("[data-section-edited]") !== null,
    /** Кожне читання рядків, яке почала дія, падає; далі сервер відповідає. */
    async failLines(run: () => Promise<void>) {
      fake.hold = isSection
      await run()
      let failed = 0
      while (fake.pending.length > 0) {
        fake.take(isSection).fail("command.unavailable")
        failed++
        await flush()
      }
      expect(failed).toBeGreaterThan(0)
      fake.hold = undefined
    },
    /** Відповідає на читання, які тримав сервер. */
    async release() {
      fake.hold = undefined
      while (fake.pending.length > 0) {
        fake.deliverAll()
        await flush()
      }
    },
  }
}
type Opened = Awaited<ReturnType<typeof opened>>

/** Причина, чому рядків не можна правити: видно її текст, а контроли вимкнено. */
function expectBlocked(o: Opened, reason: "root" | "saving") {
  expect(o.find("[data-blocked]")?.dataset.blocked).toBe(reason)
  expect(o.text("[data-blocked]")).toBe(en[`lines.${reason}` as MessageKey])
  expect(o.offers("addLine")).toBe(false)
  expect(o.locked()).toBe(true)
}

/** Рядки прочитаного документа знову правляться. */
function expectOpen(o: Opened) {
  expect(o.find("[data-blocked]")).toBeNull()
  expect(o.offers("addLine")).toBe(true)
  expect(o.locked()).toBe(false)
}

/** Документ із рядками записано, відповідь утрачено, а рядок ще не прочитано. */
async function doubted(o: Opened) {
  o.server.loseAnswer()
  o.fake.hold = isCard
  await o.press("save")
  expect(o.stage()).toEqual(["checking", "unknown"])
}

describe("власний екран: новий документ із рядками", () => {
  it("два рядки записано разом із документом; далі видно те, що лишив beforeWrite", async () => {
    const o = await opened()
    o.title("first")
    const a = await o.add("1")
    const b = await o.add("2")
    await o.press("removeLine", `[data-line="${await o.add("3")}"]`)
    const hooked = key(77)
    o.server.hook((lines) => [
      ...lines.map((line) => ({ ...line, qty: Number(line.qty) * 10 })),
      { id: hooked, qty: 7 },
    ])
    await o.press("save")
    expect(o.stage()).toEqual(["existing", "idle"])
    expect(o.server.rows()).toMatchObject([{ values: { title: "first" } }])
    expect(o.server.lines()).toMatchObject([
      { ref: a, qty: 10 },
      { ref: b, qty: 20 },
      { ref: hooked, qty: 7 },
    ])
    expect(o.shown()).toEqual([
      [a, "10"],
      [b, "20"],
      [hooked, "7"],
    ])
    expectOpen(o)
  })

  it.each(["до запису", "після запису"])(
    "відповідь утрачено %s, повтор: один документ і ті самі два рядки",
    async (when) => {
      const o = await opened()
      o.title("first")
      const ids = [await o.add("1"), await o.add("2")]
      if (when === "до запису") {
        o.server.loseRequest()
        await o.press("save")
      } else {
        // Записано, але перше читання рядка ще не бачить.
        await doubted(o)
        const { id } = o.server.runs()[0]!
        const [row] = o.server.rows()
        const lines = o.server.lines()
        expect(lines).toHaveLength(2)
        o.fake.remove(TASK, id!)
        await o.release()
        o.fake.insert(TASK, { ...(row!.values as object), id })
        o.fake.setLines(TASK, id!, "lines", lines)
      }
      expect(o.stage()).toEqual(["new", "failed"])
      expect(o.text("[data-error]")).toBe(en["outcome.fateUnknown"])
      expect(o.shown()).toEqual([
        [ids[0], "1"],
        [ids[1], "2"],
      ])
      await o.press("save")
      const runs = o.server.runs()
      expect(runs).toHaveLength(2)
      expect(runs[1]!.id).toBe(runs[0]!.id)
      expect(o.server.rows()).toHaveLength(1)
      expect(o.server.lines()).toMatchObject([
        { ref: ids[0], qty: 1 },
        { ref: ids[1], qty: 2 },
      ])
      expect(o.stage()).toEqual(["existing", "idle"])
      expect(o.shown()).toEqual([
        [ids[0], "1"],
        [ids[1], "2"],
      ])
    }
  )

  it("рядок змінено після невідомої спроби: обидва набори й ціна вибору видно до натискання", async () => {
    const o = await opened()
    o.title("first")
    const kept = await o.add("1")
    const removed = await o.add("2")
    await doubted(o)
    o.enter(kept, "qty", "5")
    await o.press("removeLine", `[data-line="${removed}"]`)
    const added = await o.add("9")
    expect(o.find("[data-transfer-blocked]")).toBeNull()
    await o.release()

    expect(o.stage()).toEqual(["existing", "conflict"])
    expect(o.shown()).toEqual([
      [kept, "5"],
      [added, "9"],
    ])
    expect(o.serverLines()).toEqual([kept, removed])
    expect(o.text(`[data-changed="${kept}"] [data-differs="qty"]`)).toBe(
      "5 / 1"
    )
    expect(o.find(`[data-entered-only="${added}"]`)).not.toBeNull()
    expect(o.find(`[data-server-only="${removed}"]`)).not.toBeNull()
    expect(o.text("[data-transfer-blocked]")).toBe(
      `${en["lines.transferBlocked"]} ${LINES_TITLE}`
    )
    expect(o.offers("transfer")).toBe(false)
    expect(o.offers("save")).toBe(false)
    // Нічого ще не записано: на сервері рядки першої спроби.
    expect(o.server.runs()).toHaveLength(1)
    expect(o.server.lines()).toMatchObject([
      { ref: kept, qty: 1 },
      { ref: removed, qty: 2 },
    ])

    await o.press("cancel")
    expect(o.stage()).toEqual(["existing", "idle"])
    expect(o.find("[data-transfer-blocked]")).toBeNull()
    expect(o.shown()).toEqual([
      [kept, "1"],
      [removed, "2"],
    ])
  })
})

describe("власний екран: чому рядків не можна правити", () => {
  it("saving: у польоті й доти, доки збережені рядки не прочитано", async () => {
    const o = await opened()
    o.title("first")
    const id = await o.add("1")
    expect(o.find("[data-blocked]")).toBeNull()
    expect(o.locked()).toBe(false)
    o.wire.hold = true
    await o.press("save")
    expect(o.stage()).toEqual(["new", "saving"])
    expectBlocked(o, "saving")
    expect(o.shown()).toEqual([[id, "1"]])
    // Правка з кадру, який ще не знав про запис: її не взято, і це видно.
    o.enter(id, "qty", "9")
    expect(o.find("[data-lost]")?.dataset.lost).toBe("saving")
    expect(o.shown()).toEqual([[id, "1"]])

    o.fake.hold = isSection
    act(() => o.wire.release())
    await flush()
    expect(o.server.rows()).toHaveLength(1)
    expect(o.fake.pending.length).toBeGreaterThan(0)
    expectBlocked(o, "saving")
    expect(o.shown()).toEqual([[id, "1"]])

    await o.release()
    expectOpen(o)
    expect(o.server.lines()).toMatchObject([{ ref: id, qty: 1 }])
  })

  it("saving, коли рядки створеного документа не прочитались: послане на екрані, вихід — «Прочитати ще раз»", async () => {
    const o = await opened()
    o.title("first")
    const id = await o.add("1")
    expect(o.unsaved()).toBe(true)
    o.server.hook((lines) => lines.map((line) => ({ ...line, qty: 10 })))
    await o.failLines(() => o.press("save"))
    expect(o.server.lines()).toMatchObject([{ ref: id, qty: 10 }])
    expect(o.stage()).toEqual(["checking", "idle"])
    expectBlocked(o, "saving")
    // Послане — лише показ: незбереженим воно вже не є.
    expect(o.shown()).toEqual([[id, "1"]])
    expect(o.unsaved()).toBe(false)

    await o.press("reread")
    expect(o.stage()).toEqual(["existing", "idle"])
    expectOpen(o)
    expect(o.shown()).toEqual([[id, "10"]])
    expect(o.offers("reread")).toBe(false)
  })

  it("saving у прочитаному документі: запис шапки вдався, а рядки не прочитались — вихід той самий", async () => {
    const o = await opened()
    o.title("first")
    const id = await o.add("1")
    await o.press("save")
    expect(o.stage()).toEqual(["existing", "idle"])
    expect(o.offers("reread")).toBe(false)

    // Хук запису шапки змінив і рядки.
    o.server.hook(() => [{ id, qty: 10 }])
    o.title("second")
    await o.failLines(() => o.press("save"))
    expect(o.server.rows()).toMatchObject([{ values: { title: "second" } }])
    expect(o.server.lines()).toMatchObject([{ ref: id, qty: 10 }])
    expect(o.stage()).toEqual(["existing", "idle"])
    expectBlocked(o, "saving")
    expect(o.value("title")).toBe("second")
    expect(o.shown()).toEqual([[id, "1"]])

    await o.press("reread")
    expect(o.stage()).toEqual(["existing", "idle"])
    expectOpen(o)
    expect(o.shown()).toEqual([[id, "10"]])
    expect(o.offers("reread")).toBe(false)
  })

  it("root: новий корінь скоупу рядків не приймає", async () => {
    const organization = {
      ...ROOT_OBJECTS[1]!,
      tabularSections: task.tabularSections,
    }
    const o = await opened({
      objects: ROOT_OBJECTS.map((entry) =>
        entry.name === organization.name ? organization : rights(entry)
      ),
      object: "Catalog.Organization",
    })
    expect(o.stage()).toEqual(["new", "idle"])
    expectBlocked(o, "root")
  })
})

describe("власний екран: проблеми рядків", () => {
  it("відмова кодека стоїть біля своєї клітинки й не дає зберегти", async () => {
    const o = await opened()
    o.title("first")
    const good = await o.add("1")
    const bad = await o.add("2x")
    const errorOf = (id: string) =>
      o.text(`[data-line="${id}"] [data-cell-error="qty"]`)
    expect(errorOf(bad)).toBe(en["outcome.invalid"])
    expect(errorOf(good)).toBeUndefined()
    expect(o.shown()).toEqual([
      [good, "1"],
      [bad, "2x"],
    ])
    expect(o.offers("save")).toBe(false)
    o.enter(bad, "qty", "2")
    expect(errorOf(bad)).toBeUndefined()
    await o.press("save")
    expect(o.server.lines()).toMatchObject([
      { ref: good, qty: 1 },
      { ref: bad, qty: 2 },
    ])
  })

  it("відмова сервера про рядок стоїть над ТЧ: ні клітинки, ні номера", async () => {
    const o = await opened()
    o.title("first")
    const id = await o.add("1")
    o.server.refuse({
      code: "command.invalid",
      path: "lines.0.qty",
      pathKind: "attribute",
      fate: "not_applied",
    })
    await o.press("save")
    expect(o.stage()).toEqual(["new", "failed"])
    expect(o.server.rows()).toEqual([])
    expect(o.text('[data-section="lines"] [data-section-error]')).toBe(
      en["outcome.invalid"]
    )
    // І лише там: загальна відмова стану — та сама, двічі її не сказано.
    expect(
      o.find("[data-cell-error], [data-field-error], [data-error]")
    ).toBeNull()
    // Введене ціле, і його знову можна правити.
    expect(o.shown()).toEqual([[id, "1"]])
    expect(o.locked()).toBe(false)
  })
})

describe("власний екран: серверні рядки поруч із введеними", () => {
  it("рядки чужої зміни ще читаються: про них так і сказано, а не «однакові»", async () => {
    const o = await opened()
    o.title("first")
    const id = await o.add("1")
    await doubted(o)
    o.enter(id, "qty", "5")
    await o.release()
    expect(o.stage()).toEqual(["existing", "conflict"])
    expect(o.find("[data-server-lines]")?.dataset.serverLines).toBe("read")

    const document = o.server.runs()[0]!.id!
    o.fake.setLines(TASK, document, "lines", [{ ref: id, qty: 3 }])
    // Шапка вже нова, а читання рядків упало, і його повтор ще триває.
    o.fake.hold = isSection
    await act(() => o.events.foreignChange(TASK, document, { title: "theirs" }))
    o.fake.take(isSection).fail("command.unavailable")
    await flush()
    expect(o.value("title")).toBe("theirs")
    expect(o.stage()).toEqual(["existing", "conflict"])
    expect(o.find("[data-server-lines]")?.dataset.serverLines).toBe("reading")
    expect(o.text("[data-server-lines]")).toBe(en["state.refreshing"])
    expect(o.find("[data-differences]")).toBeNull()
    expect(o.shown()).toEqual([[id, "5"]])
    // Ціна вибору від читання не залежить.
    expect(o.text("[data-transfer-blocked]")).toContain(LINES_TITLE)

    await o.release()
    expect(o.text(`[data-changed="${id}"] [data-differs="qty"]`)).toBe("5 / 3")
  })

  it("мітка, якої каталог клієнта не знає: названа невідомою, а не порожньою", async () => {
    const o = await opened({ objects: NEW_OBJECTS, known: OLD_OBJECTS })
    o.title("first")
    const unknown = await o.add("Open", "status")
    const differs = await o.add("Open", "status")
    o.server.hook((lines) =>
      lines.map((line) => ({
        ...line,
        status: line.id === unknown ? "fresh" : "closed",
      }))
    )
    await doubted(o)
    // Правка після спроби: без неї знайдений рядок був би власним.
    await o.press(
      "removeLine",
      `[data-line="${await o.add("Open", "status")}"]`
    )
    await o.release()
    expect(o.stage()).toEqual(["existing", "conflict"])
    const difference = (id: string) =>
      o.text(`[data-changed="${id}"] [data-differs="status"]`)
    expect(difference(unknown)).toBe(`Open / ${en["value.unknown"]}`)
    expect(difference(differs)).toBe("Open / Closed")
    expect(o.text(`[data-server-line="${unknown}"]`)).toBe(en["value.unknown"])
    await o.press("cancel")
    expect(o.shown("status")).toEqual([
      [unknown, en["value.unknown"]],
      [differs, "Closed"],
    ])
  })
})
