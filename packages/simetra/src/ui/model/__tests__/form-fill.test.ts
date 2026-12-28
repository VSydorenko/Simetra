import type { FillOutcome } from "simetra/data"
import {
  frozenValues,
  standardElementId,
  type CommandError,
} from "simetra/model"
import {
  createFormController,
  type FillAsk,
  type FormChange,
  type FormController,
  type ObjectForm,
} from "simetra/ui/model"
import { describe, expect, it } from "vitest"
import {
  OBJECT_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import {
  HIDDEN,
  KEY,
  PURGED,
  fakeReader,
  fakeWriter,
  live,
  section,
  snapshot,
} from "./form-ports"
import { LOST, SCOPE, opened as openedNew } from "./new-record-ports"

/*
 * Запит `fill` (модель інтерфейсу §5.11): таблиця спеки рядок за рядком над
 * фейковим портом. Оракул — те, що пішло на сервер, і те, що бачить людина.
 */

type Args = Parameters<ObjectForm["change"]>[0]

const A = "00000000-0000-4000-8000-0000000000a1"
const B = "00000000-0000-4000-8000-0000000000a2"
const C = "00000000-0000-4000-8000-0000000000a3"
const DAY = "2026-12-28"
const REFUSED: CommandError = {
  code: "command.invalid",
  path: "x",
  pathKind: "attribute",
}
const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }

const text = (name: string, more = {}) =>
  catalogEntryAttribute({ name, column: name, required: false, ...more })
const whole = (name: string) => text(name, { type: "Integer" })
const FILLING = {
  filling: {
    whenChanged: [
      { attribute: "client" },
      { section: "lines", attribute: "product" },
    ],
  },
}
const LINES = catalogEntrySection({
  attributes: [text("product"), whole("qty"), whole("price"), whole("amount")],
})
const org = catalogEntry().attributes.find(({ name }) => name === "org")!
const entryOf = (more = {}) =>
  catalogEntry({
    attributes: [
      org,
      text("title"),
      text("client"),
      text("code", { update: false }),
      text("date", { type: "DateTime", autotime: true }),
      whole("total"),
      {
        ...text("folder", { type: "Boolean" }),
        id: standardElementId(OBJECT_ID, { logicalName: "isFolder" }),
      },
    ],
    tabularSections: [LINES],
    ...FILLING,
    ...more,
  })
const ENTRY = entryOf()

const line = (key: string, lineNumber: number, more = {}) => ({
  key,
  values: frozenValues({
    ...{ ref: key, lineNumber, product: "p1", qty: 1, price: 10, amount: 10 },
    ...more,
  }),
})
const HEADER = {
  ...{ org: SCOPE, title: "t", client: "c1", code: "x", total: 20 },
  ...{ date: "2026-12-25T08:00:00.000000Z", folder: false },
}
const card = (
  version = 1,
  { values = {}, lines = [line(A, 1), line(B, 2)] } = {}
) =>
  snapshot(live(version, { ...HEADER, ...values }), {
    tabularSections: { lines: section(lines) },
  })

const field = (name: string, value: unknown, error?: CommandError) =>
  ({ field: name, value, ...(error === undefined ? {} : { error }) }) as const
const cell = (
  attribute: string,
  value: unknown,
  rowId = A,
  error?: CommandError
) =>
  ({
    ...({ section: "lines", type: "cell" } as const),
    ...{ rowId, attribute, value },
    ...(error === undefined ? {} : { error }),
  }) satisfies FormChange
const inLine = (attribute: string, rowId = A) => ({
  ...{ section: "lines", rowId, attribute },
})

/** Порт `fill`, на який відповідає тест. */
function server() {
  const asks: FillAsk[] = []
  const answers: ((answer: FillOutcome) => void)[] = []
  const signals: AbortSignal[] = []
  return {
    asks,
    signals,
    fill(ask: FillAsk, { signal }: { signal: AbortSignal }) {
      asks.push(ask)
      signals.push(signal)
      return new Promise<FillOutcome>((resolve, reject) => {
        answers.push(resolve)
        signal.addEventListener("abort", () =>
          reject(signal.reason as unknown as Error)
        )
      })
    },
    async answer(answer: FillOutcome, of = answers.length - 1) {
      answers[of]!(answer)
      await settle()
    },
  }
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const changesOf = ({ cause }: FillAsk) =>
  cause.type === "change" ? cause.changed : []

const common = (form: FormController, fake: ReturnType<typeof server>) => {
  const state = () => form.getState()
  return {
    ...fake,
    state,
    enter: (one: FormChange, commit?: boolean) =>
      expect(state().change([one], commit)).toEqual(["ok"]),
    /** Місця змін; точку відліку доводить свій блок. */
    changed: (of = fake.asks.length - 1) =>
      changesOf(fake.asks[of]!).map(({ section, rowId, attribute }) => ({
        ...(section === undefined ? {} : { section, rowId }),
        attribute,
      })),
    column: (name: string) =>
      state().sections.lines!.lines.map(({ values }) => values[name]),
    /** Ціна першого рядка разом із сумами, як її віддає `filling`. */
    price: (price: number, of?: number) =>
      fake.answer(
        {
          status: "filled",
          values: { total: price + 10 },
          tabularSections: {
            lines: [{ ref: A, price, amount: price }, { ref: B }],
          },
        },
        of
      ),
  }
}

function opened({
  body,
  loaded = true,
  entry = ENTRY,
  first = card(),
}: {
  body?: (args: Args) => void
  loaded?: boolean
  entry?: typeof ENTRY
  first?: ReturnType<typeof card>
} = {}) {
  const reader = fakeReader()
  reader.set(first)
  const writer = fakeWriter()
  const fake = server()
  const calls: Args["change"][] = []
  const change: ObjectForm["change"] = (args) => {
    calls.push(args.change)
    body?.(args)
  }
  let code = loaded ? change : undefined
  const form = createFormController({
    ...{ entry, reader, fill: fake.fill },
    writer: {
      update: writer.update,
      posting: {
        posted: "posted",
        post: (content, base) => writer.update(content ?? { values: {} }, base),
        unpost: (base) => writer.update({ values: {} }, base),
      },
    },
    ...(body === undefined ? {} : { handler: () => code }),
  })
  let heard = 0
  const subscribe = () => form.subscribe(() => void heard++)
  const release = subscribe()
  return {
    ...common(form, fake),
    ...{ form, reader, writer, calls, release, subscribe },
    heard: () => heard,
    load: () => {
      code = change
      form.handlerReady()
    },
  }
}

/** Обробник, який на новий товар стирає ціну. */
const wipes = ({ change, draft }: Args) => {
  if (change.type !== "cell" || change.attribute !== "product") return
  draft
    .lines("lines")
    .find(({ id }) => id === change.rowId)!
    .set("price", null)
}

describe("запит", () => {
  it("іде із завершенням правки: усі робочі значення й перелік за порядком", () => {
    const o = opened()
    o.enter(field("title", "new"))
    o.enter(cell("product", "p2", B))
    expect(o.asks).toEqual([])
    o.form.commit()
    expect(o.asks).toHaveLength(1)
    expect(o.changed()).toEqual([{ attribute: "title" }, inLine("product", B)])
    expect(o.asks[0]).toMatchObject({ key: KEY })
    // Поля лише створення й номера рядка вхід зміни не бере.
    expect(o.asks[0]!.content).toEqual({
      values: {
        ...{ title: "new", client: "c1", total: 20, folder: false },
        date: HEADER.date,
      },
      tabularSections: {
        lines: [
          { ref: A, product: "p1", qty: 1, price: 10, amount: 10 },
          { ref: B, product: "p2", qty: 1, price: 10, amount: 10 },
        ],
      },
    })
    expect(o.state().fill).toMatchObject({ status: "asking", opening: false })
  })

  it("не йде, коли серед змін немає поля з `whenChanged`", () => {
    const o = opened()
    o.enter(field("title", "new"), true)
    o.enter(cell("qty", 3), true)
    expect(o.asks).toEqual([])
    expect(o.state().fill.status).toBe("idle")
  })

  it("стерте — `null`; порожньої дати й відкинутого кодеком немає", () => {
    const o = opened()
    o.enter(field("date", null))
    o.enter(cell("qty", "abc", B, REFUSED))
    o.enter(field("title", null))
    o.enter(field("client", null), true)
    const { values, tabularSections } = o.asks[0]!.content
    expect(values).toMatchObject({ client: null, title: null })
    expect(values).not.toHaveProperty("date")
    expect(tabularSections!.lines![1]).not.toHaveProperty("qty")
    // Недописана клітинка запиту не тримає, але й у переліку її немає.
    expect(o.changed()).toEqual([
      { attribute: "date" },
      { attribute: "title" },
      { attribute: "client" },
    ])
  })

  it("повторна зміна стає останньою; видалений рядок виводить свої, доданий дає свої", () => {
    const o = opened()
    o.enter(cell("price", 5))
    o.enter(cell("product", "p2"))
    o.enter(cell("price", 7))
    o.enter(cell("product", "p3", B))
    o.enter({ section: "lines", type: "remove", rowId: B })
    expect(o.changed()).toEqual([inLine("product"), inLine("price")])

    const added = opened()
    added.enter({
      ...{ section: "lines", type: "add" },
      values: { product: "p2", qty: 2 },
    })
    const { key } = added.state().sections.lines!.lines.at(-1)!
    expect(added.changed()).toEqual([
      inLine("product", key),
      inLine("qty", key),
    ])
  })

  it("записане обробником теж у переліку й може просити саме", () => {
    const o = opened({
      body: ({ change, draft }) => {
        if (change.type === "field" && change.field === "title")
          draft.set("client", "of title")
      },
    })
    o.enter(field("title", "new"), true)
    expect(o.changed()).toEqual([
      { attribute: "title" },
      { attribute: "client" },
    ])
    expect(o.asks[0]!.content.values.client).toBe("of title")
  })

  it("відкочене після збою коду форми в перелік не йде", () => {
    const o = opened({
      body: (args) => {
        wipes(args)
        throw new Error("broken")
      },
    })
    o.enter(cell("product", "p2"), true)
    expect(o.column("price")).toEqual([10, 10])
    expect(o.changed()).toEqual([inLine("product")])
  })

  it("група не просить", () => {
    const o = opened({ first: card(1, { values: { folder: true } }) })
    o.enter(field("client", "c2"), true)
    expect(o.asks).toEqual([])
    expect(o.state().fill.status).toBe("idle")
  })

  it("без порту форми об'єкта з `filling` немає", () => {
    expect(() =>
      createFormController({
        entry: ENTRY,
        reader: fakeReader(),
        writer: fakeWriter(),
      })
    ).toThrow(/ui\.form-fill-missing/)
  })
})

describe("відповідь", () => {
  it("лягає одним переходом; обробника не кличе; другого запиту немає", async () => {
    const o = opened({ body: () => undefined })
    o.enter(cell("product", "p2"), true)
    const { length } = o.calls
    const before = o.heard()
    await o.price(25)
    expect(o.heard()).toBe(before + 1)
    expect(o.column("price")).toEqual([25, 10])
    expect(o.column("amount")).toEqual([25, 10])
    expect(o.column("product")).toEqual(["p2", "p1"])
    expect(o.state().values.total).toBe(35)
    expect(o.calls).toHaveLength(length)
    expect(o.state().fill.status).toBe("idle")
    o.enter(field("title", "later"), true)
    expect(o.asks).toHaveLength(1)
  })

  it("ціна від сервера знімає причину ціни, а сусідні клітинки свої лишають", async () => {
    const o = opened()
    o.enter(cell("qty", 2))
    o.form.save()
    const problems = ["price", "qty", "amount"].map((name) => ({
      ...{ code: "fill.required", path: `lines.0.${name}` },
    }))
    await o.writer.attempts[0]!.refuse("failed", {
      ...{ code: "command.rejected", fate: "not_applied", problems },
    })
    const fields = () =>
      o.state().reasons.map(({ place }) => place?.section && place.field)
    expect(fields()).toEqual(["price", "qty", "amount"])
    o.enter(cell("product", "p2"), true)
    await o.answer({
      status: "filled",
      tabularSections: {
        lines: [{ ref: A, price: 25, amount: 10, qty: 2 }, { ref: B }],
      },
    })
    expect(o.column("price")).toEqual([25, 10])
    expect(fields()).toEqual(["qty", "amount"])
  })

  it("порожня чи рівна показаному правки не робить", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    await o.answer({
      status: "filled",
      values: { total: 20 },
      tabularSections: { lines: [{ ref: A, price: 10 }, { ref: B }] },
    })
    expect([...o.state().edited]).toEqual(["client"])
    expect(o.state().sections.lines!.edited).toBe(false)
  })

  it("`null` стирає, рядка немає в масиві — прибрано, новий має ключ сервера", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    await o.answer({
      status: "filled",
      tabularSections: {
        lines: [
          { ref: C, product: "gift", price: 0 },
          { ref: A, price: null },
        ],
      },
    })
    const { lines } = o.state().sections.lines!
    expect(lines.map(({ key }) => key)).toEqual([C, A])
    expect(o.column("price")).toEqual([0, null])
    expect(o.column("qty")).toEqual([undefined, 1])
  })

  it("сервер відповідає ключами малими літерами: рядок форми той самий", async () => {
    const mine = A.toUpperCase()
    const o = opened({ first: card(1, { lines: [line(mine, 1)] }) })
    o.enter(cell("product", "p2", mine), true)
    await o.answer({
      status: "filled",
      tabularSections: { lines: [{ ref: A, price: 7 }] },
    })
    const { lines } = o.state().sections.lines!
    expect(lines.map(({ key }) => key)).toEqual([mine])
    expect(lines[0]!.values).toMatchObject({ ref: mine, qty: 1, price: 7 })
  })

  it("набране з відмовою лишається разом із відмовою", async () => {
    const o = opened()
    o.enter(cell("price", "1x", A, REFUSED))
    o.enter(field("total", "2y", REFUSED))
    o.enter(cell("product", "p2"), true)
    await o.price(25)
    expect(o.column("price")).toEqual(["1x", 10])
    expect(o.column("amount")).toEqual([25, 10])
    expect(o.state().sections.lines!.lineErrors[A]?.price).toBeDefined()
    expect(o.state().values.total).toBe("2y")
    expect(o.state().canSave).toBe(false)
  })

  it("пізніша правка перемагає: відповідь відкинуто, запит іде знову із завершенням", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    o.enter(cell("price", 99))
    await o.price(25, 0)
    expect(o.column("price")).toEqual([99, 10])
    expect(o.asks).toHaveLength(1)
    // Скасований виклик тримав би місце на сервері.
    expect(o.signals[0]!.aborted).toBe(false)
    o.form.commit()
    expect(o.asks).toHaveLength(2)
    expect(o.changed()).toEqual([inLine("product"), inLine("price")])
  })

  it("у дорозі один запит: друга правка чекає першої відповіді", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    o.enter(cell("product", "p3"), true)
    expect(o.asks).toHaveLength(1)
    await o.price(25, 0)
    expect(o.column("price")).toEqual([10, 10])
    expect(o.asks).toHaveLength(2)
    await o.price(35, 1)
    expect(o.column("price")).toEqual([35, 10])
  })

  it("повернене після відповіді старе значення знову рахує обробник", async () => {
    const o = opened({ body: () => undefined })
    o.enter(field("client", "c2"), true)
    // Відкриту правку обробник тут уже не чіпає: він своє порахував.
    o.enter(field("title", "bad", REFUSED), true)
    const { length } = o.calls
    await o.answer({ status: "filled", values: { total: 1 } })
    await o.answer({ status: "filled", values: { total: 1 } })
    expect(o.state().values.total).toBe(1)
    o.enter(field("title", "t"), true)
    expect(o.calls).toHaveLength(length + 1)
  })

  it("`stale` — без сліду, запит іде знову", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    await o.answer({ status: "stale" })
    expect(o.asks).toHaveLength(2)
    expect(o.state().fill).toMatchObject({ status: "asking", error: undefined })
  })
})

/** Код форми застосунку: сума рядка й документа за введеною ціною. */
const sums = ({ change, draft }: Args) => {
  if (change.type !== "cell" || change.attribute === "product") return
  const lines = draft.lines("lines")
  const own = lines.find(({ id }) => id === change.rowId)!
  own.set("amount", (own.get("qty") as number) * (own.get("price") as number))
  draft.set(
    "total",
    lines.reduce((sum, one) => sum + (one.get("amount") as number), 0)
  )
}
/** Відповідь хука, який рахує всі рядки наново. */
const repriced = (...prices: number[]): FillOutcome => ({
  status: "filled",
  values: { total: prices.reduce((sum, one) => sum + one, 0) },
  tabularSections: {
    lines: prices.map((price, i) => ({
      ref: [A, B][i]!,
      price,
      amount: price,
    })),
  },
})

describe("введене пізніше за причину лишається людині", () => {
  it("ціна після товару: лишається вона, а суми рахує код форми, одним переходом", async () => {
    const o = opened({ body: sums })
    o.enter(cell("product", "p2"), true)
    o.enter(cell("price", 7), true)
    await o.price(25, 0)
    const before = o.heard()
    await o.price(25, 1)
    expect(o.heard()).toBe(before + 1)
    expect(o.column("price")).toEqual([7, 10])
    expect(o.column("amount")).toEqual([7, 10])
    expect(o.state().values.total).toBe(17)
    // Ціна серед змін є, а заповнення вона не просить
    expect(o.asks).toHaveLength(2)
    expect(o.state().fill.status).toBe("idle")
  })

  it("стерта після товару лишається порожньою", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    o.enter(cell("price", null), true)
    await o.price(25, 0)
    await o.price(25, 1)
    expect(o.column("price")).toEqual([null, 10])
  })

  it("ціна до товару поступається; зміна шапки пізніша за ціну кожного рядка", async () => {
    const o = opened()
    o.enter(cell("price", 7), true)
    o.enter(cell("product", "p2"), true)
    await o.price(25)
    expect(o.column("price")).toEqual([25, 10])
    o.enter(cell("price", 8, B), true)
    o.enter(field("client", "c2"), true)
    await o.answer(repriced(30, 31))
    expect(o.column("price")).toEqual([30, 31])
  })

  it("товар іншого рядка — не причина, і після другої відповіді теж", async () => {
    const o = opened({ body: sums })
    o.enter(cell("price", 7), true)
    o.enter(cell("product", "p2", B), true)
    await o.answer(repriced(25, 26))
    expect(o.column("price")).toEqual([7, 26])
    o.enter(cell("product", "p3", B), true)
    await o.answer(repriced(35, 36))
    expect(o.column("price")).toEqual([7, 36])
    expect(o.column("amount")).toEqual([7, 36])
    expect(o.state().values.total).toBe(43)
    // Новий товар того самого рядка — уже причина
    o.enter(cell("product", "p4"), true)
    await o.answer(repriced(45, 36))
    expect(o.column("price")).toEqual([45, 36])
  })

  it("збережене вже не тримається", async () => {
    const o = opened()
    o.enter(cell("price", 7), true)
    o.form.save()
    await o.writer.attempts[0]!.succeed(2)
    o.reader.show(card(2, { lines: [line(A, 1, { price: 7 }), line(B, 2)] }))
    o.enter(cell("product", "p2", B), true)
    await o.answer(repriced(25, 26))
    expect(o.column("price")).toEqual([25, 26])
  })

  it("суму, яку після товару записав код форми, відповідь замінює", async () => {
    const o = opened({ body: sums })
    o.enter(cell("product", "p2"), true)
    o.enter(cell("qty", 3), true)
    expect(o.column("amount")).toEqual([30, 10])
    await o.price(25, 0)
    await o.price(25, 1)
    expect(o.column("amount")).toEqual([25, 10])
    expect(o.column("qty")).toEqual([3, 1])
  })

  it("введене, яке код форми округлив, — далі людини", async () => {
    const o = opened({
      body: ({ change, draft }) => {
        if (change.type === "cell" && change.attribute === "price")
          draft.lines("lines")[0]!.set("price", 7)
      },
    })
    o.enter(cell("product", "p2"), true)
    o.enter(cell("price", 8), true)
    await o.price(25, 0)
    await o.price(25, 1)
    expect(o.column("price")).toEqual([7, 10])
  })

  it("значення доданого рядка з'явились разом: ціну дає відповідь", async () => {
    const o = opened()
    o.enter(
      {
        ...{ type: "add", section: "lines" },
        values: { product: "p2", price: 0 },
      },
      true
    )
    const { key } = o.state().sections.lines!.lines.at(-1)!
    await o.answer({
      status: "filled",
      tabularSections: {
        lines: [{ ref: A }, { ref: B }, { ref: key, price: 25 }],
      },
    })
    expect(o.column("price")).toEqual([10, 10, 25])
  })

  it("збій коду форми: відповідь і введене лишаються, про збій сказано", async () => {
    let fails = false
    const o = opened({
      body: () => {
        if (fails) throw new Error("code")
      },
    })
    o.enter(cell("product", "p2"), true)
    o.enter(cell("price", 7), true)
    await o.price(25, 0)
    fails = true
    await o.price(25, 1)
    expect(o.column("price")).toEqual([7, 10])
    expect(o.column("amount")).toEqual([25, 10])
    expect(o.state().handlerFailed).toBe(true)
  })

  describe("причину записав код форми", () => {
    /** За кількістю ставить товар рядка, за назвою — клієнта. */
    const sets = ({ change, draft }: Args) => {
      if (change.type === "cell" && change.attribute === "qty")
        draft
          .lines("lines")
          .find(({ id }) => id === change.rowId)!
          .set("product", "of-qty")
      if (change.type === "field" && change.field === "title")
        draft.set("client", "of-title")
    }

    it("за іншою правкою рядка: ціна того товару, хоч стара вже пережила відповідь", async () => {
      const o = opened({ body: sets })
      o.enter(cell("product", "p2"), true)
      o.enter(cell("price", 7), true)
      await o.answer(repriced(25, 10), 0)
      await o.answer(repriced(25, 10), 1)
      expect(o.column("price")).toEqual([7, 10])
      o.enter(cell("qty", 3), true)
      expect(o.column("product")).toEqual(["of-qty", "p1"])
      await o.answer(repriced(35, 10))
      expect(o.column("price")).toEqual([35, 10])
    })

    it("за правкою шапки: ціни всіх рядків", async () => {
      const o = opened({ body: sets })
      o.enter(cell("price", 7), true)
      o.enter(field("title", "new"), true)
      await o.answer(repriced(35, 36))
      expect(o.column("price")).toEqual([35, 36])
    })

    it("наслідок самої правки її не скасовує", async () => {
      const o = opened({ body: sets })
      o.enter(field("title", "mine"), true)
      await o.answer({ status: "filled", values: { title: "hook" } })
      expect(o.state().values.title).toBe("mine")
    })
  })

  it("доданий рядок — причина для підсумку, введеного раніше", async () => {
    const o = opened()
    o.enter(field("total", 99), true)
    o.enter({ type: "add", section: "lines", values: { product: "p2" } }, true)
    const { key } = o.state().sections.lines!.lines.at(-1)!
    await o.answer({
      status: "filled",
      values: { total: 45 },
      tabularSections: {
        lines: [{ ref: A }, { ref: B }, { ref: key, price: 25 }],
      },
    })
    expect(o.state().values.total).toBe(45)
  })

  describe("місце, яке саме просить заповнення", () => {
    const both = entryOf({
      filling: {
        whenChanged: [{ attribute: "client" }, { attribute: "title" }],
      },
    })
    const own = {
      status: "filled",
      values: { title: "hook", total: 5 },
    } as const

    it.each([
      ["із кодом форми", () => undefined],
      ["без коду форми", undefined],
    ])(
      "%s: лишається людині й питає ще раз саме про себе, без кінця — ні",
      async (_, body) => {
        const o = opened({ entry: both, ...(body && { body }) })
        o.enter(field("client", "c2"), true)
        o.enter(field("title", "mine"), true)
        o.form.save()
        await o.answer(own, 0)
        await o.answer(own, 1)
        expect(o.state().values.title).toBe("mine")
        expect(o.asks).toHaveLength(3)
        expect(o.changed()).toEqual([{ attribute: "title" }])
        await o.answer(own, 2)
        expect(o.asks).toHaveLength(3)
        expect(o.state().values.title).toBe("mine")
      }
    )

    it("дві клітинки різних рядків одна одній не причина: «Зберегти» відходить", async () => {
      const o = opened({
        entry: entryOf({
          filling: { whenChanged: [{ section: "lines", attribute: "qty" }] },
        }),
      })
      o.enter(cell("qty", 5), true)
      o.enter(cell("qty", 7, B), true)
      o.form.save()
      // Хук завжди вертає своє: округлює до пачки
      const packs = {
        status: "filled",
        tabularSections: {
          lines: [
            { ref: A, qty: 12 },
            { ref: B, qty: 12 },
          ],
        },
      } as const
      await o.answer(packs, 0)
      await o.answer(packs, 1)
      expect(o.asks).toHaveLength(2)
      expect(o.column("qty")).toEqual([5, 7])
      expect(o.writer.attempts).toHaveLength(1)
    })

    // Кожна відповідь закриває свої причини, тож запитів скінченно
    it("хук щоразу вертає інше, а людина змінила шапку й три рядки: три запити, і «Зберегти» відходить", async () => {
      const o = opened({
        entry: entryOf({
          filling: {
            whenChanged: [
              { attribute: "client" },
              { section: "lines", attribute: "qty" },
            ],
          },
        }),
        first: card(1, { lines: [line(A, 1), line(B, 2), line(C, 3)] }),
      })
      o.enter(field("client", "c2"), true)
      for (const [i, row] of [A, B, C].entries())
        o.enter(cell("qty", i + 5, row), true)
      o.form.save()
      for (let of = 0; of < o.asks.length && of < 9; of++)
        await o.answer(
          {
            status: "filled",
            values: { client: `hook ${of}` },
            tabularSections: {
              lines: [A, B, C].map((ref) => ({ ref, qty: 100 + of })),
            },
          },
          of
        )
      expect(o.asks).toHaveLength(3)
      expect(o.changed()).toEqual([A, B, C].map((row) => inLine("qty", row)))
      expect(o.column("qty")).toEqual([5, 6, 7])
      expect(o.writer.attempts).toHaveLength(1)
    })

    it("код форми й хук сперечаються за поле з `whenChanged`: запитів скінченно", async () => {
      const o = opened({
        entry: both,
        body: ({ change, draft }) => {
          if (change.type === "field" && change.field === "title")
            draft.set("client", "code")
        },
      })
      o.enter(field("client", "c2"), true)
      o.enter(field("title", "mine"), true)
      o.form.save()
      for (let of = 0; of < o.asks.length && of < 9; of++)
        await o.answer(
          {
            status: "filled",
            values: { client: `hook ${of}`, title: `hook ${of}` },
          },
          of
        )
      expect(o.asks).toHaveLength(3)
      expect(o.state().values.title).toBe("mine")
      expect(o.writer.attempts).toHaveLength(1)
    })

    it.each([
      ["із кодом форми", () => undefined],
      ["без коду форми", undefined],
    ])(
      "%s: повторний запит про нього не робить давнішим того, що введено після",
      async (_, body) => {
        const o = opened({ entry: both, ...(body && { body }) })
        o.enter(field("client", "c2"), true)
        o.enter(field("title", "mine"), true)
        o.enter(field("total", 5), true)
        await o.answer(own, 0)
        await o.answer(own, 1)
        expect(from(o)).toEqual([["title", "mine"]])
        await o.answer({ status: "filled", values: { total: 99 } })
        expect(o.state().values.total).toBe(5)
      }
    )

    it("«Зберегти» чекає і другої відповіді", async () => {
      const o = opened({ entry: both })
      o.enter(field("client", "c2"), true)
      o.enter(field("title", "mine"), true)
      await o.answer(own, 0)
      o.form.save()
      await o.answer(own, 1)
      expect(o.writer.attempts).toEqual([])
      expect(o.state().fill).toMatchObject({ status: "asking", waits: "save" })
      await o.answer(own, 2)
      expect(o.writer.attempts).toHaveLength(1)
    })
  })
})

/** Перелік разом із точкою відліку: `[місце, previous]`; немає — `"—"`. */
const from = ({ asks }: { readonly asks: readonly FillAsk[] }) =>
  changesOf(asks.at(-1)!).map((change) => [
    change.attribute,
    Object.hasOwn(change, "previous") ? change.previous : "—",
  ])
const NOTHING = { status: "filled" } as const

describe("точка відліку", () => {
  it("база, а далі значення в мить застосованої відповіді", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    expect(from(o)).toEqual([["client", "c1"]])
    await o.answer(NOTHING)
    o.enter(field("client", "c3"), true)
    expect(from(o)).toEqual([["client", "c2"]])
  })

  it("стоїть, доки відповіді не застосовано: правка, `stale`, збій", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    o.enter(field("client", "c3"), true)
    await o.answer(NOTHING, 0)
    expect(from(o)).toEqual([["client", "c1"]])
    await o.answer({ status: "stale" })
    expect(from(o)).toEqual([["client", "c1"]])
    await o.answer({ status: "refused", error: BUSY })
    o.enter(field("client", "c4"), true)
    expect(from(o)).toEqual([["client", "c1"]])
  })

  it("збереження без відповіді її не рухає, «Скасувати» вертає до бази", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    await o.answer({ status: "refused", error: BUSY })
    o.form.save()
    await o.writer.attempts[0]!.succeed(2)
    await settle()
    o.reader.show(card(2, { values: { client: "c2" } }))
    o.enter(field("client", "c3"), true)
    expect(from(o)).toEqual([["client", "c1"]])
    o.state().cancel!()
    o.enter(field("client", "c4"), true)
    expect(from(o)).toEqual([["client", "c2"]])
  })

  it("збережене й застосоване: точка — збережене, а не те, що було до нього", async () => {
    const o = opened()
    o.enter(field("title", "saved"), true)
    o.form.save()
    await o.writer.attempts[0]!.succeed(2)
    o.reader.show(card(2, { values: { title: "saved" } }))
    o.enter(field("client", "c2"), true)
    await o.answer(NOTHING)
    o.enter(field("title", "next"))
    o.enter(field("client", "c3"), true)
    expect(from(o)).toEqual([
      ["title", "saved"],
      ["client", "c2"],
    ])
  })

  it("було порожньо — `null`; доданий рядок попереднього не має", async () => {
    const o = opened({ first: card(1, { values: { client: null } }) })
    o.enter(field("client", "c2"), true)
    expect(from(o)).toEqual([["client", null]])

    const added = opened()
    added.enter({
      ...{ section: "lines", type: "add" },
      values: { product: "p2" },
    })
    const { key } = added.state().sections.lines!.lines.at(-1)!
    added.enter(cell("product", "p3", key), true)
    // Перша відповідь — ще про попередній товар: її відкинуто.
    await added.answer(NOTHING)
    expect(from(added)).toEqual([["product", "—"]])
    // Після застосованої й у нього є що порівняти.
    await added.answer(NOTHING)
    added.enter(cell("product", "p4", key), true)
    expect(from(added)).toEqual([["product", "p3"]])
  })

  it("місце з відмовою кодека чекає свого запиту зі своєю точкою", async () => {
    const o = opened()
    o.enter(field("title", "bad", REFUSED))
    o.enter(field("client", "c2"), true)
    await o.answer(NOTHING)
    o.enter(field("title", "good"))
    o.enter(field("client", "c3"), true)
    expect(from(o)).toEqual([
      ["title", "t"],
      ["client", "c2"],
    ])
  })

  /*
   * Хук застосунку: ціна належить клієнтові; введену людиною він пізнає за тим,
   * що вона не та, яку дав би попередній клієнт.
   */
  describe("хук за нею відрізняє введену ціну від своєї", () => {
    const PRICES: Record<string, number> = { c1: 10, c2: 20, c3: 30 }
    const reply = async (o: ReturnType<typeof opened>) => {
      const { content } = o.asks.at(-1)!
      const { previous } = changesOf(o.asks.at(-1)!).find(
        ({ attribute }) => attribute === "client"
      )!
      await o.answer({
        status: "filled",
        tabularSections: {
          lines: content.tabularSections!.lines!.map(({ ref, price }) => ({
            ref,
            price:
              price === PRICES[String(previous)]
                ? PRICES[String(content.values.client)]
                : price,
          })),
        },
      })
    }
    it.each([
      ["введена руками ціла", 99, [99, 99]],
      ["поставлена хуком оновлюється", undefined, [20, 30]],
    ])("клієнта змінено двічі: %s", async (_case, typed, expected) => {
      const o = opened()
      if (typed !== undefined) o.enter(cell("price", typed), true)
      const seen: unknown[] = []
      for (const client of ["c2", "c3"]) {
        o.enter(field("client", client), true)
        await reply(o)
        seen.push(o.column("price")[0])
      }
      expect(seen).toEqual(expected)
      expect(o.column("price")[1]).toBe(30)
    })
  })
})

describe("збій", () => {
  it.each<[string, (o: ReturnType<typeof opened>) => Promise<void>]>([
    ["відмова", (o) => o.answer({ status: "refused", error: BUSY })],
  ])("%s: форма працює, «Повторити» питає знову", async (_, fail) => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    await fail(o)
    expect(o.state().fill).toMatchObject({ status: "failed", error: BUSY })
    expect(o.column("product")).toEqual(["p2", "p1"])
    expect(o.asks).toHaveLength(1)
    expect(o.state().fill.retry!()).toBe(true)
    expect(o.asks).toHaveLength(2)
    expect(o.changed()).toEqual([inLine("product")])
    expect(o.state().fill.status).toBe("asking")
  })

  it.each<[string, (o: ReturnType<typeof opened>) => unknown]>([
    ["«Зберегти»", (o) => o.form.save()],
    ["«Провести»", (o) => o.state().post!()],
    ["вихід із поля", (o) => o.form.commit()],
  ])(
    "%s у дорозі: після збою сам не питає, наступне «Зберегти» пише",
    async (_, press) => {
      const o = opened({ first: card(1, { values: { posted: false } }) })
      o.enter(cell("product", "p2"), true)
      press(o)
      await o.answer({ status: "refused", error: BUSY })
      expect(o.state().fill).toMatchObject({ status: "failed", error: BUSY })
      expect(o.asks).toHaveLength(1)
      expect(o.writer.attempts).toEqual([])
      expect(o.form.save()).toBe(true)
      expect(o.writer.attempts).toHaveLength(1)
    }
  )

  it("чужа версія в дорозі: без рядків не лягає й шапка", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    o.reader.show(card(2))
    await o.price(25)
    expect(o.state().values.total).toBe(20)
    expect(o.column("price")).toEqual([10, 10])
    expect(o.state().fill).toMatchObject({
      ...{ status: "failed", error: { code: "command.conflict" } },
    })
    expect(o.asks).toHaveLength(1)
  })

  it("наступне «Зберегти» пише одразу; нова правка питає", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    await o.answer({ status: "refused", error: BUSY })
    expect(o.form.save()).toBe(true)
    expect(o.writer.attempts).toHaveLength(1)
    expect(o.asks).toHaveLength(1)

    const other = opened()
    other.enter(cell("product", "p2"), true)
    await other.answer({ status: "refused", error: BUSY })
    other.enter(field("title", "new"), true)
    expect(other.changed(1)).toEqual([
      inLine("product"),
      { attribute: "title" },
    ])
  })
})

describe("«Зберегти» в дорозі", () => {
  it.each(["save", "post"] as const)(
    "«%s» запам'ятано, пише сама відповідь — уже із ціною",
    async (action) => {
      const o = opened({ first: card(1, { values: { posted: false } }) })
      o.enter(cell("product", "p2"))
      const press = () =>
        action === "save" ? o.form.save() : o.state().post!()
      expect(press()).toBe(true)
      expect(o.writer.attempts).toEqual([])
      expect(o.state().fill).toMatchObject({ status: "asking", waits: action })
      expect(o.state().cancel).toBeDefined()
      await o.price(25)
      expect(o.writer.attempts).toHaveLength(1)
      expect(o.writer.attempts[0]!.lines!.lines![0]).toMatchObject({
        product: "p2",
        price: 25,
      })
      expect(o.state().fill.waits).toBeUndefined()
    }
  )

  it("намір переживає `stale`", async () => {
    const o = opened()
    o.enter(cell("product", "p2"))
    o.form.save()
    await o.answer({ status: "stale" })
    expect(o.writer.attempts).toEqual([])
    await o.price(25)
    expect(o.writer.attempts).toHaveLength(1)
  })

  // `dropped`: людина натиснула, а нічого не записано — це треба сказати.
  it.each<
    [string, boolean, (o: ReturnType<typeof opened>) => void | Promise<void>]
  >([
    ["збій", true, (o) => o.answer({ status: "refused", error: BUSY })],
    ["нова правка", true, (o) => o.enter(field("title", "new"), true)],
    ["«Скасувати»", false, (o) => void o.state().cancel!()],
    ["`hidden`", true, (o) => void o.reader.show(snapshot(HIDDEN))],
    ["`purged`", false, (o) => void o.reader.show(PURGED)],
  ])("%s знімає намір", async (_, dropped, event) => {
    const o = opened()
    o.enter(cell("product", "p2"))
    o.form.save()
    await event(o)
    expect(o.state().fill).toMatchObject({ waits: undefined, dropped })
    await o.price(25)
    expect(o.writer.attempts).toEqual([])
  })

  it("знятий намір забуває наступний натиск", async () => {
    const o = opened()
    o.enter(cell("product", "p2"))
    o.form.save()
    o.enter(field("title", "new"), true)
    expect(o.state().fill.dropped).toBe(true)
    await o.price(25)
    // Відповідь прийшла, а запису немає й далі
    expect(o.state().fill.dropped).toBe(true)
    expect(o.form.save()).toBe(true)
    expect(o.state().fill.dropped).toBe(false)

    const other = opened()
    other.enter(cell("product", "p2"))
    other.form.save()
    other.enter(field("title", "new"), true)
    other.state().cancel!()
    expect(other.state().fill.dropped).toBe(false)
  })

  it("у роботі — лише повторене людиною, а не запит нової правки", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    await o.answer({ status: "refused", error: BUSY })
    o.state().fill.retry!()
    expect(o.state().fill).toMatchObject({ status: "asking", retrying: true })
    await o.price(25)
    expect(o.state().fill.retrying).toBe(false)
    o.enter(cell("product", "p1"), true)
    expect(o.state().fill).toMatchObject({ status: "asking", retrying: false })
  })
})

describe("запис і межі чернетки", () => {
  it("доки запис летить, запит чекає; після нього не просить про записане", async () => {
    const o = opened()
    o.enter(field("title", "new"))
    o.form.save()
    o.enter(field("client", "c2"), true)
    expect(o.asks).toEqual([])
    await o.writer.attempts[0]!.succeed(2)
    await settle()
    expect(o.asks).toEqual([])
    o.reader.show(card(2, { values: { title: "new" } }))
    expect(o.changed()).toEqual([{ attribute: "client" }])
  })

  it("«Скасувати» відкидає відповідь і перелік", async () => {
    const o = opened()
    o.enter(cell("product", "p2"), true)
    o.state().cancel!()
    expect(o.signals[0]!.aborted).toBe(true)
    await o.price(25)
    expect(o.column("price")).toEqual([10, 10])
    o.enter(field("title", "new"), true)
    expect(o.asks).toHaveLength(1)
  })

  it("`hidden` скасовує й нічого не показує; відкрито знову — запит іде", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    o.reader.show(snapshot(HIDDEN))
    expect(o.signals[0]!.aborted).toBe(true)
    await o.price(25)
    expect(o.state().values).toEqual({})
    o.reader.show(card())
    expect(o.state().values.total).toBe(20)
    expect(o.asks).toHaveLength(2)
  })

  it("`purged` стирає перелік назавжди", async () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    o.reader.show(PURGED)
    await o.price(25)
    o.reader.show(card())
    expect(o.state().values).toMatchObject({ client: "c1", total: 20 })
    expect(o.asks).toHaveLength(1)
  })

  it("відписка скасовує запит, нова підписка питає знову", () => {
    const o = opened()
    o.enter(field("client", "c2"), true)
    o.release()
    expect(o.signals[0]!.aborted).toBe(true)
    o.subscribe()
    expect(o.asks).toHaveLength(2)
  })
})

describe("код форми, що спізнився", () => {
  it("до відповіді: її відкинуто, другий запит бачить записане кодом", async () => {
    const o = opened({ body: wipes, loaded: false })
    o.enter(cell("product", "p2"), true)
    o.load()
    await o.price(25, 0)
    expect(o.asks).toHaveLength(2)
    expect(o.asks[1]!.content.tabularSections!.lines![0]).toMatchObject({
      price: null,
    })
    await o.price(25, 1)
    expect(o.column("price")).toEqual([25, 10])
  })

  it("після відповіді: просить ще раз", async () => {
    const o = opened({ body: wipes, loaded: false })
    o.enter(cell("product", "p2"), true)
    await o.price(25)
    o.load()
    expect(o.column("price")).toEqual([null, 10])
    expect(o.changed(1)).toEqual([inLine("product"), inLine("price")])
    await o.price(25)
    expect(o.column("price")).toEqual([25, 10])
  })

  it("після збереження: не просить", async () => {
    const o = opened({ body: wipes, loaded: false })
    o.enter(cell("product", "p2"), true)
    await o.price(25)
    o.form.save()
    await o.writer.attempts[0]!.succeed(2)
    await settle()
    o.reader.show(
      card(2, { lines: [line(A, 1, { product: "p2" }), line(B, 2)] })
    )
    o.load()
    expect(o.calls).toHaveLength(1)
    expect(o.asks).toHaveLength(1)
  })
})

describe("новий запис", () => {
  const openedAt = ({ entry = ENTRY, defaults = {} } = {}) => {
    const fake = server()
    const o = openedNew(
      entry,
      { date: DAY, title: "default", ...defaults },
      { fill: fake.fill }
    )
    return { ...common(o.form, fake), ...o }
  }
  const FILLED = {
    status: "filled",
    values: { client: "c9", title: null },
    tabularSections: {
      lines: [
        { ref: A, product: "p1", qty: 1, price: 10, amount: 10 },
        { ref: B, product: "p2", qty: 2, price: 20, amount: 40 },
      ],
    },
  } as const

  it("заповнюється з відкриттям: доти введення, «Зберегти» і «Провести» немає", async () => {
    const o = openedAt()
    expect(o.asks).toEqual([
      {
        cause: { type: "new" },
        content: { values: { org: SCOPE, date: DAY, title: "default" } },
      },
    ])
    expect(o.state().fill).toMatchObject({ status: "asking", opening: true })
    expect(o.state().canSave).toBe(false)
    expect(o.state().post).toBeUndefined()
    expect(o.form.save()).toBe(false)
    expect(o.state().change([field("client", "mine")])).toEqual(["filling"])
    expect(o.state().change([{ section: "lines", type: "add" }])).toEqual([
      "filling",
    ])

    await o.answer(FILLED)
    expect(o.state().values).toMatchObject({ client: "c9", title: null })
    expect(o.column("price")).toEqual([10, 20])
    expect(o.state().fill).toMatchObject({ status: "idle", opening: false })
    // Початковий стан, а не правки.
    expect(o.state().unsent).toBe(false)
    expect(o.state().canSave).toBe(true)
  })

  it("збій: поля закриті, доки «Повторити» не дасть відповіді", async () => {
    const o = openedAt()
    await o.answer({ status: "refused", error: BUSY })
    expect(o.state().fill).toMatchObject({
      ...{ status: "failed", opening: true, error: BUSY },
    })
    expect(o.state().canSave).toBe(false)
    expect(o.form.save()).toBe(false)
    expect(o.contents).toEqual([])
    expect(o.state().change([field("client", "mine")])).toEqual(["filling"])
    o.state().fill.retry!()
    await o.answer(FILLED)
    expect(o.state().canSave).toBe(true)
  })

  it("запис несе незаймане заповнене, шапку й рядки", async () => {
    const o = openedAt()
    await o.answer(FILLED)
    o.form.save()
    expect(o.contents[0]!.values).toMatchObject({ client: "c9", title: null })
    expect(o.sent[0]!.lines).toEqual(FILLED.tabularSections.lines)
  })

  it("правка однієї клітинки лишає решту рядків; «Скасувати» вертає до заповненого й не питає", async () => {
    const o = openedAt()
    await o.answer(FILLED)
    o.enter(cell("price", 11), true)
    expect(o.column("price")).toEqual([11, 20])
    o.state().cancel!()
    expect(o.column("price")).toEqual([10, 20])
    expect(o.state().values.client).toBe("c9")
    expect(o.asks).toHaveLength(1)
  })

  it("зміна до першого запису просить `change` без ключа", async () => {
    const o = openedAt()
    await o.answer(FILLED)
    o.enter(cell("product", "p3"), true)
    expect(o.asks[1]).toMatchObject({
      cause: { type: "change", changed: [inLine("product")] },
    })
    expect(o.asks[1]).not.toHaveProperty("key")
    await o.answer({
      status: "filled",
      tabularSections: {
        lines: [{ ref: A, price: 33, amount: 33 }, { ref: B }],
      },
    })
    expect(o.column("price")).toEqual([33, 20])
  })

  it("заповненого нова підписка не питає, скасований запит іде знову", async () => {
    const o = openedAt()
    o.release()
    const again = o.form.subscribe(() => {})
    expect(o.signals[0]!.aborted).toBe(true)
    expect(o.asks).toHaveLength(2)
    await o.answer(FILLED)
    again()
    o.form.subscribe(() => {})
    expect(o.asks).toHaveLength(2)
    expect(o.column("price")).toEqual([10, 20])
  })

  it("наслідок загублено, спроба одна: послані рядки видно, доки не прочитано", async () => {
    const o = openedAt()
    await o.answer(FILLED)
    o.form.save()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    await o.read(
      "read",
      snapshot(live(1, { ...HEADER, client: "c9" }), {
        tabularSections: { lines: section([], false) },
      })
    )
    expect(o.state().stage).toBe("existing")
    expect(o.column("price")).toEqual([10, 20])
  })

  it("наслідок загублено, спроб дві: заповнене не виглядає видаленим", async () => {
    const o = openedAt()
    await o.answer(FILLED)
    o.form.save()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    await o.read("read", snapshot(undefined, { status: "ready" }))
    o.enter(field("title", "second"))
    o.form.save()
    await o.writer.attempts[1]!.refuse("unknown", LOST)
    const rows = FILLED.tabularSections.lines.map((values, i) => ({
      key: values.ref,
      values: frozenValues({ ...values, lineNumber: i + 1 }),
    }))
    await o.read(
      "read",
      snapshot(
        live(1, {
          ...{ ...HEADER, code: null, total: null, folder: null },
          ...{ title: "second", client: "c9" },
          date: "2026-12-28T08:00:00.000000Z",
        }),
        { tabularSections: { lines: section(rows) } }
      )
    )
    expect(o.state().stage).toBe("existing")
    expect([...o.state().edited]).toEqual([])
    expect(o.state().sections.lines!.edited).toBe(false)
    expect(o.state().state).toBe("idle")
  })

  it("збережений запис далі просить уже з ключем", async () => {
    const o = openedAt()
    await o.answer(FILLED)
    o.form.save()
    await o.writer.attempts[0]!.succeed(1)
    await settle()
    await o.read("read", card())
    expect(o.state().stage).toBe("existing")
    o.enter(field("client", "c2"), true)
    expect(o.asks.at(-1)).toMatchObject({
      ...{ key: KEY, cause: { changed: [{ attribute: "client" }] } },
    })
  })

  it("група відкривається одразу", () => {
    const o = openedAt({ defaults: { folder: true } })
    expect(o.asks).toEqual([])
    expect(o.state().fill.opening).toBe(false)
    o.enter(field("client", "c2"), true)
    expect(o.asks).toEqual([])
    expect(o.state().canSave).toBe(true)
  })
})
