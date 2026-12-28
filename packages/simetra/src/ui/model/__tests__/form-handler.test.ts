import {
  frozenValues,
  multiplyDecimals,
  standardElementId,
  sumDecimals,
} from "simetra/model"
import type { CommandError } from "simetra/model"
import {
  createFormController,
  type FormAnswer,
  type FormChange,
  type FormState,
  type ObjectForm,
} from "simetra/ui/model"
import { describe, expect, it, vi } from "vitest"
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

// Обробник форми наявного рядка: коли його кличуть, що він може записати і що
// лишається людині після збою. Порти — фейки, тож видно кожне сповіщення.

type Handler = ObjectForm["change"]
type Args = Parameters<Handler>[0]
type Draft = Args["draft"]

const A = "00000000-0000-4000-8000-0000000000a1"
const B = "00000000-0000-4000-8000-0000000000a2"
const CONFLICT: CommandError = { code: "command.conflict", fate: "not_applied" }
const REFUSED: CommandError = {
  code: "command.invalid",
  path: "x",
  pathKind: "attribute",
}

const money = (name: string) =>
  catalogEntryAttribute({
    name,
    column: name,
    type: "Numeric",
    precision: 15,
    scale: 2,
    required: false,
  })
const text = (name: string, more = {}) =>
  catalogEntryAttribute({ name, column: name, required: false, ...more })

const entry = catalogEntry({
  attributes: [
    text("title"),
    text("client"),
    text("contract"),
    text("code", { update: false }),
    money("amount"),
    money("discount"),
    {
      ...text("folder", { type: "Boolean" }),
      id: standardElementId(OBJECT_ID, { logicalName: "isFolder" }),
    },
  ],
  tabularSections: [
    catalogEntrySection({
      attributes: [money("qty"), money("price"), money("amount")],
    }),
  ],
})

const line = (key: string, lineNumber: number, more = {}) => ({
  key,
  values: frozenValues({
    ref: key,
    lineNumber,
    qty: "1",
    price: "10.00",
    amount: "10.00",
    ...more,
  }),
})
const HEADER = {
  title: "t",
  client: "c1",
  contract: "k1",
  code: "x",
  amount: "20.00",
  discount: "6.00",
  folder: false,
}
const card = (
  version = 1,
  { values = {}, lines = [line(A, 1), line(B, 2)], complete = true } = {}
) =>
  snapshot(live(version, { ...HEADER, ...values }), {
    tabularSections: { lines: section(lines, complete) },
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
    section: "lines",
    type: "cell",
    rowId,
    attribute,
    value,
    ...(error === undefined ? {} : { error }),
  }) as const

type Body = (args: Args) => unknown

/** `loaded: false` — код форми ще вантажиться, доки не покличуть `load`. */
function opened(
  body: Body = () => undefined,
  { first = card(), loaded = true } = {}
) {
  const reader = fakeReader()
  reader.set(first)
  const writer = fakeWriter()
  const calls: Args["change"][] = []
  const errors: unknown[] = []
  const log: string[] = []
  const change: Handler = (args) => {
    calls.push(args.change)
    return body(args) as undefined
  }
  let code = loaded ? change : undefined
  const form = createFormController({
    entry,
    reader,
    writer: {
      update: writer.update,
      posting: {
        posted: "posted",
        post: (content, base) => writer.update(content ?? { values: {} }, base),
        unpost: (base) => writer.update({ values: {} }, base),
      },
    },
    handler: () => code,
    onHandlerError: (error) => {
      log.push("error")
      errors.push(error)
    },
  })
  const heard: FormState[] = []
  form.subscribe(() => {
    log.push("state")
    heard.push(form.getState())
  })
  const enter = (one: FormChange, commit?: boolean) =>
    form.getState().change([one], commit)
  return {
    reader,
    writer,
    form,
    calls,
    errors,
    log,
    heard,
    enter,
    commit: () => form.commit(),
    load: () => {
      code = change
      form.handlerReady()
    },
    values: () => form.getState().values,
    lines: () => form.getState().sections.lines!,
    column: (name: string) =>
      form.getState().sections.lines!.lines.map(({ values }) => values[name]),
  }
}
type Opened = ReturnType<typeof opened>

/** Чернетка в `conflict` над перечитаним рядком версії 2. */
async function conflicted(o: Opened, theirs = card(2)) {
  expect(o.form.save()).toBe(true)
  await o.writer.attempts.at(-1)!.refuse("conflict", CONFLICT)
  o.reader.show(theirs)
  expect(o.form.getState().state).toBe("conflict")
}

/** Обробник, як у видаткової накладної: сума свого рядка й сума документа. */
const amounts: Body = ({ change, draft }) => {
  const lines = draft.lines("lines")
  for (const one of lines)
    if (change.type === "cell" && change.rowId === one.id)
      one.set(
        "amount",
        multiplyDecimals(
          one.get("qty") as string,
          one.get("price") as string,
          2
        )
      )
  const all = lines.map((one) => one.get("amount") as string)
  draft.set("amount", sumDecimals(all))
}

describe("коли обробник кличуть", () => {
  const title = (value: string) => field("title", value)
  const EVENT = { type: "field", field: "title" }
  it.each<[string, (o: Opened) => void, readonly object[]]>([
    ["набір без завершення", (o) => void o.enter(title("a")), []],
    [
      "завершено, значення інше",
      (o) => {
        o.enter(title("a"))
        o.enter(title("ab"))
        o.commit()
        o.commit()
      },
      [EVENT],
    ],
    [
      "вибір: зміна разом із завершенням",
      (o) => o.enter(title("a"), true),
      [EVENT],
    ],
    [
      "завершено, значення те саме",
      (o) => {
        o.enter(title("a"))
        o.enter(title("t"))
        o.commit()
      },
      [],
    ],
    [
      "6.00 і 6 — те саме число",
      (o) => o.enter(field("discount", "6"), true),
      [],
    ],
    [
      "зміна в іншому місці завершує попереднє",
      (o) => {
        o.enter(title("a"))
        o.enter(field("client", "c2"))
      },
      [EVENT],
    ],
    [
      "клітинка",
      (o) => o.enter(cell("qty", "2"), true),
      [{ type: "cell", section: "lines", rowId: A, attribute: "qty" }],
    ],
    [
      "видалено рядок, а відкрите завершено раніше",
      (o) => {
        o.enter(title("a"))
        o.enter({ section: "lines", type: "remove", rowId: A })
      },
      [EVENT, { type: "remove", section: "lines", rowId: A }],
    ],
    [
      "переставлено рядки",
      (o) => o.enter({ section: "lines", type: "order", rowIds: [B, A] }),
      [{ type: "order", section: "lines" }],
    ],
    [
      "порядок той самий",
      (o) => o.enter({ section: "lines", type: "order", rowIds: [A, B] }),
      [],
    ],
    [
      "порожнє стало не порожнім",
      (o) => {
        o.enter(title(null as never), true)
        o.calls.length = 0
        o.enter(title("a"), true)
      },
      [EVENT],
    ],
    [
      "«Зберегти» за незавершеної правки",
      (o) => {
        o.enter(title("a"))
        o.form.save()
      },
      [EVENT],
    ],
    [
      "«Скасувати»",
      (o) => {
        o.enter(title("a"))
        o.form.getState().cancel!()
        o.commit()
      },
      [],
    ],
    [
      "purged",
      (o) => {
        o.enter(title("a"))
        o.reader.show(PURGED)
        o.commit()
        o.form.save()
      },
      [],
    ],
    [
      "чужа зміна",
      (o) => {
        o.enter(title("a"), true)
        o.calls.length = 0
        o.reader.show(card(2))
      },
      [],
    ],
    ["відкриття форми", () => {}, []],
  ])("%s", (_, act, expected) => {
    const o = opened()
    act(o)
    expect(o.calls).toEqual(expected)
  })

  it("доданий рядок названо його ключем", () => {
    const o = opened()
    o.enter({ section: "lines", type: "add" })
    const rowId = o.lines().lines[2]!.key
    expect(o.calls).toEqual([{ type: "add", section: "lines", rowId }])
  })

  it("успіх збереження обробника не кличе, і правка під час запису лишається", async () => {
    const o = opened()
    o.enter(field("title", "a"), true)
    o.form.save()
    o.enter(field("client", "c2"))
    o.calls.length = 0
    await o.writer.attempts[0]!.succeed(2)
    o.reader.show(card(2, { values: { title: "a" } }))
    expect(o.calls).toEqual([])
    o.commit()
    expect(o.calls).toEqual([{ type: "field", field: "client" }])
  })

  it("група довідника", () => {
    const o = opened(undefined, {
      first: card(1, { values: { folder: true } }),
    })
    o.enter(field("title", "a"), true)
    o.enter({ section: "lines", type: "remove", rowId: A })
    expect(o.calls).toEqual([])
  })

  it("схованому рядку обробника не кличуть, а відкрита правка чекає показу", () => {
    const o = opened()
    o.enter(field("title", "a"))
    o.reader.show(snapshot(HIDDEN))
    o.commit()
    expect(o.calls).toEqual([])
    o.reader.show(card())
    expect(o.calls).toEqual([])
    o.commit()
    expect(o.calls).toHaveLength(1)
  })

  it("код прийшов, доки рядок схований: черга чекає показу", () => {
    const o = opened(undefined, { loaded: false })
    // Рядки тримає чернетка, тож спиняє лише те, що значень не видно.
    o.enter(cell("qty", "2"), true)
    o.reader.show(snapshot(HIDDEN))
    o.load()
    expect(o.calls).toEqual([])
    o.reader.show(card())
    expect(o.calls).toHaveLength(1)
  })

  it("без порту: завершення нічого не робить", () => {
    const reader = fakeReader()
    reader.set(card())
    const writer = fakeWriter()
    const form = createFormController({ entry, reader, writer })
    const heard = vi.fn()
    form.subscribe(heard)
    form.getState().change([field("title", "a")], true)
    expect(heard).toHaveBeenCalledTimes(1)
    form.commit()
    form.handlerReady()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(form.getState()).toMatchObject({
      handlerFailed: false,
      edited: new Set(["title"]),
    })
    expect(form.save()).toBe(true)
    expect(writer.attempts[0]!.values).toEqual({ title: "a" })
  })
})

describe("відмова кодека під час набору", () => {
  it.each([
    ["100", 0],
    ["200", 1],
  ])("100 → «абв» → %s: викликів %i", (last, times) => {
    const o = opened(undefined, {
      first: card(1, { values: { amount: "100.00" } }),
    })
    o.enter(field("amount", "абв", REFUSED))
    o.commit()
    expect(o.calls).toEqual([])
    o.enter(field("amount", last))
    o.commit()
    expect(o.calls).toHaveLength(times)
  })

  it("набране з відмовою обробник не затирає, а читає як `undefined`", () => {
    const seen: unknown[] = []
    const o = opened(({ draft }) => {
      seen.push(draft.get("amount"), draft.set("amount", "5"))
    })
    o.enter(field("amount", "абв", REFUSED))
    o.enter(field("title", "a"), true)
    expect(seen).toEqual([undefined, "stale-row"])
    expect(o.values().amount).toBe("абв")
  })
})

/** Залежне число: сума з відомої знижки; решта подій нічого не пише. */
const amountOfDiscount: Body = ({ change, draft }) => {
  if (change.type === "field" && change.field !== "discount") return
  const discount = draft.get("discount")
  if (discount !== undefined) draft.set("amount", discount)
}
/** Зміна клієнта забирає договір, а договір вертає свою суму. */
const contractOfClient: Body = ({ change, draft }) => {
  if (change.type !== "field") return
  if (change.field === "client") draft.set("contract", null)
  if (change.field === "contract") draft.set("amount", "5")
}

describe("старе значення повернуто після виклику обробника", () => {
  it("перенесення посунуло базу під недописаним", async () => {
    const o = opened(amountOfDiscount)
    o.enter(field("title", "a"), true)
    o.form.save()
    o.enter(field("discount", "абв", REFUSED))
    await o.writer.attempts[0]!.refuse("conflict", CONFLICT)
    o.reader.show(card(2, { values: { discount: "50", amount: "50" } }))
    expect(o.form.getState().transfer!()).toBe(true)
    expect(o.values().amount).toBe("50")
    o.enter(field("discount", "6"), true)
    expect(o.values().amount).toBe("6")
  })

  it("обробник бачив недописану кількість", () => {
    const o = opened((args) => {
      const known = args.draft
        .lines("lines")
        .every((one) => one.get("qty") !== undefined)
      if (known) amounts(args)
    })
    o.enter(cell("qty", "абв", A, REFUSED))
    o.enter(cell("amount", "777"), true)
    expect(o.column("amount")).toEqual(["777", "10.00"])
    o.enter(cell("qty", "1"), true)
    expect(o.column("amount")).toEqual(["10.00", "10.00"])
    expect(o.values().amount).toBe("20.00")
  })

  it("обробник клієнта не зміг очистити недописаного договору", () => {
    const o = opened(contractOfClient)
    o.enter(field("contract", "?", REFUSED))
    o.enter(field("client", "c2"), true)
    expect(o.values().contract).toBe("?")
    o.enter(field("contract", "k1"), true)
    expect(o.calls.at(-1)).toEqual({ type: "field", field: "contract" })
    expect(o.values().amount).toBe("5")
  })

  it("код прийшов посеред набору договору", () => {
    const o = opened(contractOfClient, { loaded: false })
    o.enter(field("client", "c2"), true)
    o.enter(field("contract", "k"))
    o.load()
    expect(o.values().contract).toBe("k")
    o.enter(field("contract", "k1"), true)
    expect(o.calls.at(-1)).toEqual({ type: "field", field: "contract" })
  })

  it("перенесення без завантаженого коду: повернуте значення теж у черзі", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    await conflicted(o)
    o.enter(field("discount", "абв", REFUSED))
    o.form.getState().transfer!()
    o.enter(field("discount", "6"), true)
    o.load()
    expect(o.calls).toEqual([
      { type: "rebase" },
      { type: "field", field: "discount" },
    ])
  })
})

describe("записи обробника", () => {
  it("дві правки поспіль: сума з обох, сусідній рядок чистий, одне сповіщення", () => {
    const o = opened(amounts)
    o.enter(cell("price", "5.00"), true)
    o.heard.length = 0
    o.enter(cell("qty", "3"), true)
    expect(o.heard).toHaveLength(1)
    expect(o.column("amount")).toEqual(["15.00", "10.00"])
    expect(o.lines().lines[1]!.values).toEqual(line(B, 2).values)
    expect(o.values().amount).toBe("25.00")
    // Записи обробника відкритих правок не лишили.
    expect(o.calls).toHaveLength(2)
    o.commit()
    expect(o.calls).toHaveLength(2)
  })

  it("видалення рядка й перерахунок — одне сповіщення", () => {
    const o = opened(amounts)
    o.enter({ section: "lines", type: "remove", rowId: A })
    expect(o.heard).toHaveLength(1)
    expect(o.values().amount).toBe("10.00")
  })

  it("`get`: порожнє — null, невідоме й непрочитане — undefined, рядки в показаному порядку", () => {
    const seen: unknown[] = []
    const unread = Object.entries(HEADER).filter(([name]) => name !== "amount")
    const o = opened(
      ({ draft }) => {
        seen.push(
          draft.get("title"),
          draft.get("client"),
          draft.get("amount"),
          draft.get("discount"),
          draft.get("ref"),
          draft.lines("lines").map((one) => [one.id, one.get("price")])
        )
      },
      {
        first: snapshot(
          live(1, {
            ...Object.fromEntries(unread),
            ref: KEY,
            client: null,
            discount: undefined,
          }),
          {
            tabularSections: {
              lines: section([line(B, 2, { price: undefined }), line(A, 1)]),
            },
          }
        ),
      }
    )
    o.enter(field("title", "a"), true)
    expect(seen).toEqual([
      "a",
      null,
      undefined,
      undefined,
      KEY,
      [
        [A, "10.00"],
        [B, undefined],
      ],
    ])
  })

  it("невідоме за початку, спорожнене людиною — зміна", () => {
    const o = opened(undefined, {
      first: card(1, { lines: [line(A, 1, { qty: undefined })] }),
    })
    o.enter(cell("qty", null), true)
    expect(o.calls).toHaveLength(1)
  })

  it("відмова одного запису видна у відповіді, решта лишається", () => {
    const answers: FormAnswer[] = []
    const o = opened(({ draft }) => {
      answers.push(
        draft.set("client", "c2"),
        draft.set("code", "y"),
        draft.set("ref", "z"),
        draft.lines("lines")[0]!.set("lineNumber", 5),
        draft.set("contract", "k2")
      )
    })
    o.reader.show({
      ...card(),
      fieldWritable: (name) => (name === "client" ? "stale-field" : "ok"),
    })
    o.enter(field("title", "a"), true)
    expect(answers).toEqual(["stale-field", "fixed", "fixed", "fixed", "ok"])
    expect(o.values()).toMatchObject({
      client: "c1",
      code: "x",
      contract: "k2",
    })
    expect(o.form.getState().edited).toEqual(new Set(["title", "contract"]))
  })

  it("рядки, яких зараз не можна правити, закриті й обробникові", () => {
    const answers: FormAnswer[] = []
    const o = opened(({ draft }) => {
      answers.push(draft.lines("lines")[0]!.set("qty", "7"))
    })
    o.enter(field("title", "a"))
    // Чернетка стоїть над старшою версією за показані рядки.
    o.reader.show(card(2))
    expect(o.lines().blocked).toBe("ahead")
    o.commit()
    expect(answers).toEqual(["ahead"])
    expect(o.column("qty")).toEqual(["1", "1"])
  })

  it("рівне наявному правки не робить; не взяв кодек — відмова біля поля", () => {
    const answers: FormAnswer[] = []
    const o = opened(({ draft }) => {
      answers.push(
        draft.set("discount", "6"),
        draft.set("amount", "abc"),
        draft.lines("lines")[1]!.set("price", "x")
      )
    })
    o.enter(field("title", "a"), true)
    expect(answers).toEqual(["ok", "ok", "ok"])
    const state = o.form.getState()
    expect(state.edited).toEqual(new Set(["title", "amount"]))
    expect(state.fieldErrors).toMatchObject({
      amount: { code: "command.invalid", path: "amount" },
    })
    expect(o.lines().lineErrors).toMatchObject({
      [B]: { price: { code: "command.invalid", path: "price" } },
    })
    expect(state.canSave).toBe(false)
  })

  it("правка зі старого стану лишає базу старою і для записів обробника", () => {
    const o = opened(({ draft }) => void draft.set("contract", "k2"))
    const old = o.form.getState()
    o.reader.show(card(2))
    old.change([field("title", "a")], true)
    o.form.save()
    expect(o.writer.attempts[0]).toMatchObject({
      values: { title: "a", contract: "k2" },
      base: { expectedVersion: 1 },
    })
  })
})

describe("база записів обробника", () => {
  it("поле вже в чернетці, правка зі старого стану: новий запис обробника відсуває базу", () => {
    const o = opened(({ change, draft }) => {
      if (change.type === "field" && draft.get("title") === "b")
        draft.set("contract", "k2")
    })
    const old = o.form.getState()
    o.reader.show(card(2))
    o.enter(field("title", "a"), true)
    expect(o.form.getState().base).toEqual({ version: 2 })
    old.change([field("title", "b")], true)
    expect(o.form.getState()).toMatchObject({
      base: { version: 1 },
      values: { contract: "k2" },
    })
  })
})

describe("збій обробника", () => {
  const dead: { draft?: Draft } = {}
  it.each<[string, Body, string]>([
    [
      "кинув",
      () => {
        throw new Error("boom")
      },
      "boom",
    ],
    ["повернув Promise", async () => {}, "ui.form-handler-async"],
    [
      "прочитав невідоме поле",
      ({ draft }) => void draft.get("nope"),
      "ui.form-handler-unknown-name",
    ],
    [
      "записав невідоме поле",
      ({ draft }) => void draft.set("toString", () => ""),
      "ui.form-handler-unknown-name",
    ],
    [
      "назвав невідому ТЧ",
      ({ draft }) => void draft.lines("nope"),
      "ui.form-handler-unknown-name",
    ],
    [
      "назвав невідомий реквізит рядка",
      ({ draft }) => void draft.lines("lines")[0]!.set("nope", 1),
      "ui.form-handler-unknown-name",
    ],
  ])(
    "%s: його записи відкочено, правка людини лишилась",
    (_, fail, message) => {
      let failing = true
      const o = opened((args) => {
        args.draft.set("client", "c9")
        args.draft.lines("lines")[0]!.set("qty", "9")
        return failing ? fail(args) : undefined
      })
      o.log.length = 0
      o.enter(field("title", "a"), true)
      expect(o.log).toEqual(["state", "error"])
      expect(String(o.errors[0])).toContain(message)
      const state = o.form.getState()
      expect(state.handlerFailed).toBe(true)
      expect(state.edited).toEqual(new Set(["title"]))
      expect(state.values).toMatchObject({ title: "a", client: "c1" })
      expect(o.lines().edited).toBe(false)
      expect(state.canSave).toBe(true)

      failing = false
      o.enter(field("title", "b"), true)
      expect(o.form.getState().handlerFailed).toBe(false)
      expect(o.column("qty")).toEqual(["9", "1"])
    }
  )

  it("збій на `commit` видно, хоча чернетка та сама; «Скасувати» його знімає", () => {
    const o = opened(() => {
      throw new Error("boom")
    })
    o.enter(field("title", "a"))
    o.heard.length = 0
    o.commit()
    expect(o.heard).toHaveLength(1)
    expect(o.heard[0]!.handlerFailed).toBe(true)
    o.form.getState().cancel!()
    expect(o.form.getState().handlerFailed).toBe(false)
  })

  it("успішне збереження збою не знімає, наступний успішний виклик — знімає", async () => {
    let failing = true
    const o = opened(() => {
      if (failing) throw new Error("boom")
    })
    o.enter(field("title", "a"), true)
    o.form.save()
    expect(o.form.getState().handlerFailed).toBe(true)
    await o.writer.attempts[0]!.succeed(2)
    o.reader.show(card(2, { values: { title: "a" } }))
    expect(o.form.getState()).toMatchObject({
      ...{ handlerFailed: true, unsent: false },
    })
    failing = false
    o.enter(field("title", "b"), true)
    expect(o.form.getState().handlerFailed).toBe(false)
  })

  it("збій лишає вибір сторони ТЧ, який змінив запис обробника", async () => {
    let failing = false
    const o = opened(({ draft }) => {
      draft.lines("lines")[0]!.set("price", failing ? "8" : "7")
      if (failing) throw new Error("boom")
    })
    o.enter(cell("qty", "5"), true)
    await conflicted(o, card(2, { lines: [line(A, 1, { qty: "9" })] }))
    const chosen = () => o.lines().choice!.chosen
    o.lines().choice!.choose("server")
    expect(chosen()).toBe("server")
    failing = true
    o.enter(field("title", "a"), true)
    expect(o.errors).toHaveLength(1)
    expect(chosen()).toBe("server")
    // Без збою той самий запис вибір знімає: перевірка вище не порожня.
    failing = false
    o.enter(field("title", "b"), true)
    o.lines().choice!.choose("server")
    o.enter(cell("price", "1"), true)
    expect(chosen()).toBeUndefined()
  })

  it("після повернення `draft` і його рядки мертві", () => {
    let one: ReturnType<Draft["lines"]>[number] | undefined
    const o = opened(({ draft }) => {
      dead.draft = draft
      one = draft.lines("lines")[0]
    })
    o.enter(field("title", "a"), true)
    const draft = dead.draft!
    for (const late of [
      () => draft.get("title"),
      () => draft.set("title", "late"),
      () => draft.lines("lines"),
      () => one!.get("qty"),
      () => one!.set("qty", "9"),
    ])
      expect(late).toThrow("ui.form-handler-draft-closed")
    expect(o.values().title).toBe("a")
    expect(o.lines().edited).toBe(false)
  })
})

describe("код форми ще вантажиться", () => {
  it("черга виконується за порядком одним переходом; збій не спиняє решти", () => {
    const o = opened(
      ({ change, draft }) => {
        if (change.type === "field" && change.field === "title")
          throw new Error("boom")
        draft.set("discount", "1")
      },
      { loaded: false }
    )
    o.enter(field("title", "a"), true)
    o.enter(field("client", "c2"), true)
    o.commit()
    expect(o.calls).toEqual([])
    o.heard.length = 0
    o.load()
    expect(o.calls).toEqual([
      { type: "field", field: "title" },
      { type: "field", field: "client" },
    ])
    expect(o.heard).toHaveLength(1)
    expect(o.errors).toHaveLength(1)
    expect(o.values().discount).toBe("1")
    o.load()
    expect(o.calls).toHaveLength(2)
  })

  it.each([
    ["завершений", true],
    ["ще відкритий", false],
  ])("запізнілий обробник не затирає пізнішого договору: %s", (_, commit) => {
    const answers: FormAnswer[] = []
    const o = opened(
      ({ change, draft }) => {
        if (change.type === "field" && change.field === "client")
          answers.push(draft.set("contract", null), draft.set("amount", "1"))
      },
      { loaded: false }
    )
    o.enter(field("client", "c2"), true)
    o.enter(field("contract", "k2"), commit)
    o.load()
    expect(answers).toEqual(["stale-row", "ok"])
    expect(o.values()).toMatchObject({ contract: "k2", amount: "1" })
  })

  it("договір, вибраний раніше за клієнта, обробник клієнта очищає", () => {
    const o = opened(
      ({ change, draft }) => {
        if (change.type === "field" && change.field === "client")
          draft.set("contract", null)
      },
      { loaded: false }
    )
    o.enter(field("contract", "k2"), true)
    o.enter(field("client", "c2"), true)
    o.load()
    expect(o.values().contract).toBeNull()
  })

  it("рядок, доданий пізніше, обробник ранішої правки не чіпає", () => {
    const o = opened(
      ({ change, draft }) => {
        if (change.type === "field")
          for (const one of draft.lines("lines")) one.set("price", "1")
      },
      { loaded: false }
    )
    o.enter(field("client", "c2"), true)
    o.enter({ section: "lines", type: "add", values: { price: "7" } })
    o.load()
    expect(o.column("price")).toEqual(["1", "1", "7"])
  })

  it("видалений рядок забирає свої події", () => {
    const o = opened(undefined, { loaded: false })
    o.enter(cell("qty", "2"), true)
    o.enter({ section: "lines", type: "remove", rowId: A })
    o.load()
    expect(o.calls).toEqual([{ type: "remove", section: "lines", rowId: A }])
  })

  it("«Зберегти» черги не чекає, а успіх її не спорожнює", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    expect(o.form.save()).toBe(true)
    expect(o.writer.attempts[0]!.values).toEqual({ title: "a" })
    o.enter(field("client", "c2"), true)
    await o.writer.attempts[0]!.succeed(2)
    o.reader.show(card(2, { values: { title: "a" } }))
    o.load()
    expect(o.calls).toEqual([
      { type: "field", field: "title" },
      { type: "field", field: "client" },
    ])
  })

  it.each([
    ["договір стертий незбереженою зміною", "k1", null, true],
    ["залежне вже правильне — правок немає", null, null, false],
  ])(
    "клієнта збережено до коду, код прийшов: %s",
    async (_, contract, shown, canSave) => {
      const o = opened(contractOfClient, { loaded: false })
      o.enter(field("client", "c2"), true)
      o.form.save()
      await o.writer.attempts[0]!.succeed(2)
      o.reader.show(card(2, { values: { client: "c2", contract } as never }))
      expect(o.form.getState().unsent).toBe(false)
      o.load()
      expect(o.calls).toEqual([{ type: "field", field: "client" }])
      expect(o.values()).toMatchObject({ client: "c2", contract: shown })
      expect(o.form.getState()).toMatchObject({ canSave, unsent: canSave })
    }
  )

  it("відмова збереження черги не чіпає", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    o.form.save()
    await o.writer.attempts[0]!.refuse("failed", {
      code: "command.busy",
      fate: "not_applied",
    })
    o.load()
    expect(o.calls).toHaveLength(1)
  })

  it.each([
    ["«Скасувати»", (o: Opened) => void o.form.getState().cancel!()],
    ["purged", (o: Opened) => o.reader.show(PURGED)],
  ])("%s спорожнює чергу", (_, act) => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    act(o)
    o.reader.show(card())
    o.load()
    expect(o.calls).toEqual([])
  })
})

describe("рядків ТЧ ще не прочитано", () => {
  const partial = card(1, { lines: [line(A, 1)], complete: false })

  it("правка шапки не дає підсумку з частини рядків: обробник іде разом із ними", () => {
    const o = opened(amounts, { first: partial })
    o.enter(field("title", "a"), true)
    expect(o.calls).toEqual([])
    expect(o.values().amount).toBe("20.00")
    o.heard.length = 0
    o.reader.show(card(1, { lines: [line(A, 1), line(B, 2, { amount: "7" })] }))
    expect(o.calls).toHaveLength(1)
    expect(o.heard).toHaveLength(1)
    expect(o.values().amount).toBe("17.00")
  })

  it("збереження рядків не чекає", () => {
    const o = opened(amounts, { first: partial })
    o.enter(field("title", "a"))
    expect(o.form.save()).toBe(true)
    expect(o.writer.attempts[0]!.values).toEqual({ title: "a" })
  })

  /** Знижка шапки веде суми рядків. */
  const byDiscount: Body = ({ draft }) => {
    for (const one of draft.lines("lines"))
      one.set("amount", draft.get("discount") as string)
  }
  const amountsOf = (amount: string) => [
    line(A, 1, { amount }),
    line(B, 2, { amount }),
  ]

  it("правка під час запису чекає перечитаних рядків, і наступне збереження несе їх", async () => {
    const o = opened(byDiscount)
    o.enter(field("discount", "6.50"), true)
    o.form.save()
    o.enter(field("discount", "7"), true)
    expect(o.calls).toHaveLength(1)
    await o.writer.attempts[0]!.succeed(2)
    // Послані рядки ще показано, але правити їх не можна.
    expect(o.lines().blocked).toBe("saving")
    expect(o.calls).toHaveLength(1)
    o.heard.length = 0
    o.reader.show(card(2, { lines: amountsOf("6.50") }))
    expect(o.calls).toHaveLength(2)
    expect(o.heard).toHaveLength(1)
    expect(o.column("amount")).toEqual(["7", "7"])
    expect(o.form.save()).toBe(true)
    expect(o.writer.attempts[1]).toMatchObject({
      values: { discount: "7" },
      lines: { lines: [{ amount: "7" }, { amount: "7" }] },
    })
  })

  it("рядки перечитано раніше за відповідь: черга йде разом з успіхом", async () => {
    const o = opened(byDiscount)
    o.enter(field("discount", "6.50"), true)
    o.form.save()
    o.enter(field("discount", "7"), true)
    o.reader.show(card(2, { lines: amountsOf("6.50") }))
    expect(o.calls).toHaveLength(1)
    await o.writer.attempts[0]!.succeed(2)
    expect(o.column("amount")).toEqual(["7", "7"])
  })

  it.each([
    ["залежне застаріло — незбережена зміна", "k1", null, true],
    ["залежне вже правильне — правок немає", null, null, false],
  ])(
    "друге збереження до перечитування події не губить: %s",
    async (_, contract, shown, canSave) => {
      const o = opened(contractOfClient)
      o.enter(field("title", "a"), true)
      o.form.save()
      o.enter(field("client", "c2"), true)
      await o.writer.attempts[0]!.succeed(2)
      expect(o.form.save()).toBe(true)
      expect(o.writer.attempts[1]!.values).toEqual({ client: "c2" })
      await o.writer.attempts[1]!.succeed(3)
      expect(o.calls).toHaveLength(1)
      o.reader.show(
        card(3, { values: { title: "a", client: "c2", contract } as never })
      )
      expect(o.calls.slice(1)).toEqual([{ type: "field", field: "client" }])
      expect(o.values()).toMatchObject({ client: "c2", contract: shown })
      expect(o.form.getState().canSave).toBe(canSave)
    }
  )

  it("запису відмовлено: правка, що чекала його, обробника дістає", async () => {
    const o = opened(byDiscount)
    o.enter(field("title", "a"), true)
    o.form.save()
    o.enter(field("discount", "7"), true)
    await o.writer.attempts[0]!.refuse("failed", {
      code: "command.busy",
      fate: "not_applied",
    })
    expect(o.column("amount")).toEqual(["7", "7"])
  })
})

describe("«Зберегти» і «Провести» за незавершеної правки", () => {
  it.each([
    ["save", (o: Opened) => o.form.save()],
    ["post", (o: Opened) => o.form.getState().post!()],
  ])("%s шле вже перераховане", (_, act) => {
    const o = opened(amounts, { first: card(1, { values: { posted: false } }) })
    o.enter(cell("qty", "3"))
    expect(act(o)).toBe(true)
    expect(o.writer.attempts).toHaveLength(1)
    expect(o.writer.attempts[0]).toMatchObject({
      values: { amount: "40.00" },
      lines: { lines: [{ ref: A, qty: "3", amount: "30.00" }, { ref: B }] },
    })
  })

  it.each([
    ["save", (o: Opened) => o.form.save()],
    ["post", (o: Opened) => o.form.getState().post!()],
  ])("%s: запис обробника не взяв кодек — нічого не послано", (_, act) => {
    const o = opened(({ draft }) => void draft.set("amount", "abc"), {
      first: card(1, { values: { posted: false } }),
    })
    o.enter(field("title", "a"))
    expect(act(o)).toBe(false)
    expect(o.writer.attempts).toEqual([])
    expect(o.form.getState().fieldErrors).toHaveProperty("amount")
  })
})

describe("«Перенести мої зміни»", () => {
  it("один виклик `rebase` на новій базі, одне сповіщення, нічого не записано", async () => {
    const o = opened(({ change, draft }) => {
      if (change.type === "rebase")
        draft.set("amount", draft.get("discount") as string)
    })
    o.enter(field("title", "a"), true)
    await conflicted(o, card(2, { values: { discount: "3.00" } }))
    o.enter(field("client", "c2"))
    o.calls.length = 0
    o.heard.length = 0
    expect(o.form.getState().transfer!()).toBe(true)
    expect(o.calls).toEqual([{ type: "rebase" }])
    expect(o.heard).toHaveLength(1)
    expect(o.form.getState()).toMatchObject({
      state: "idle",
      base: { version: 2 },
      canSave: true,
      values: { title: "a", client: "c2", amount: "3.00" },
    })
    expect(o.writer.attempts).toHaveLength(1)
    // Відкрите до перенесення вже враховано.
    o.commit()
    expect(o.calls).toHaveLength(1)
  })

  it("черга до перенесення зникає: пізній код дістає лише `rebase`", async () => {
    const o = opened(undefined, { loaded: false })
    o.enter(field("title", "a"), true)
    await conflicted(o)
    o.form.getState().transfer!()
    o.load()
    expect(o.calls).toEqual([{ type: "rebase" }])
  })

  it("місце з відмовою кодека лишається відкритим, а його початок уже невідомий", async () => {
    const answers: FormAnswer[] = []
    const o = opened(({ change, draft }) => {
      if (change.type === "rebase") answers.push(draft.set("amount", "1"))
    })
    o.enter(field("title", "a"), true)
    await conflicted(o)
    o.enter(field("amount", "абв", REFUSED))
    o.form.getState().transfer!()
    expect(answers).toEqual(["stale-row"])
    expect(o.values().amount).toBe("абв")
    o.calls.length = 0
    o.enter(field("amount", "20"), true)
    expect(o.calls).toEqual([{ type: "field", field: "amount" }])
  })

  it("усі правки лишились на сервері: обробника не кличуть", async () => {
    const o = opened()
    o.enter(cell("qty", "5"), true)
    await conflicted(o, card(2, { lines: [line(A, 1, { qty: "9" })] }))
    o.lines().choice!.choose("server")
    o.calls.length = 0
    expect(o.form.getState().transfer!()).toBe(true)
    expect(o.form.getState().canSave).toBe(false)
    expect(o.calls).toEqual([])
  })

  it("правка зі старого стану відсуває базу, а `rebase` обробник не дістає", () => {
    const o = opened()
    const old = o.form.getState()
    o.reader.show(card(2))
    o.enter(field("title", "a"), true)
    old.change([field("client", "c2")], true)
    expect(o.form.getState().base).toEqual({ version: 1 })
    expect(o.calls.map(({ type }) => type)).toEqual(["field", "field"])
  })
})
