import { describe, expect, it } from "vitest"
import type { CardSnapshot, DataWriter } from "simetra/data"
import {
  frozenValues,
  type CatalogEntry,
  type CommandError,
} from "simetra/model"
import {
  type FormController,
  type FormStage,
  type NewRecordWriter,
} from "simetra/ui/model"
import { DataError, what } from "../../../data/errors"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../../model/runtime/__tests__/entries"
import { HIDDEN, PURGED, live, section, snapshot } from "./form-ports"
import {
  EMPTY,
  LOST,
  SCOPE,
  opened,
  type,
  type Opened,
} from "./new-record-ports"

// Рядки ТЧ нового запису в мить, якої сервер фейка сам не дає: рядки ще не
// прочитано, доступ відкликано, чуже поле. Рядки на дроті й на сервері судить
// `new-record-core.test.ts`.

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const EXISTS: CommandError = {
  code: "command.conflict",
  reason: "exists",
  fate: "not_applied",
}
const OTHER = "00000000-0000-4000-8000-0000000000c9"

const linesOf = (form: FormController, name = "lines") =>
  form.getState().sections[name]!
const cell = (
  rowId: string,
  qty: unknown,
  more: { attribute?: string; error?: CommandError } = {}
) =>
  ({
    section: "lines",
    type: "cell",
    rowId,
    attribute: "qty",
    value: qty,
    ...more,
  }) as const
const add = (form: FormController, qty: number) => {
  expect(form.getState().change([{ section: "lines", type: "add" }])).toEqual([
    "ok",
  ])
  const { key } = linesOf(form).lines.at(-1)!
  expect(form.getState().change([cell(key, qty)])).toEqual(["ok"])
  return key
}
const server = (key: string, qty: unknown, more = {}) => ({
  key,
  values: frozenValues({
    ref: key,
    qty,
    comment: null,
    lineNumber: 1,
    ...more,
  }),
})
const shown = (form: FormController, name = "lines") =>
  linesOf(form, name).lines.map(({ key, values }) => [key, values.qty])

/** Картка, шапка якої рівна посланій, із рядками `lines`. */
const card = (
  lines: Parameters<typeof section>[0],
  {
    complete = true,
    version = 1,
    title = "sent" as unknown,
    more = {} as CardSnapshot["tabularSections"],
  } = {}
): CardSnapshot =>
  snapshot(live(version, { status: "Open", org: SCOPE, title }), {
    tabularSections: { lines: section(lines, complete), ...more },
  })

/** Новий запис із назвою й одним рядком, посланий першою спробою. */
function sent(entry?: CatalogEntry) {
  const o = opened(entry)
  type(o.form, "title", "sent")
  const id = add(o.form, 1)
  o.form.save()
  expect(o.sent).toEqual([{ lines: [{ ref: id, qty: 1 }] }])
  return { ...o, id }
}
/** Винятки, які форма віддала далі, поки йшла `run`. */
async function defects(run: () => Promise<void>) {
  const thrown: unknown[] = []
  const onReject = (reason: unknown) => void thrown.push(reason)
  process.on("unhandledRejection", onReject)
  await run()
  await new Promise((go) => setTimeout(go, 0))
  process.off("unhandledRejection", onReject)
  return thrown.map(String)
}
const NOT_READ = expect.stringMatching(
  /Catalog\.Task.* lines\. .*cardReader.*\(ui\.new-record-section-not-read\)$/
) as string
const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

/*
 * Наслідок спроби × ТЧ змінено після спроби × рядки прочитано. Запис без
 * випадку не компілюється: пропущена клітинка — невирішена доля рядка.
 */
type Outcome = "ok" | "unknown" | "refused"
type Edited = "ні" | "так"
type Read = "прочитано" | "неповні" | "не дано"
interface Cell {
  readonly stage: FormStage
  readonly state: string
  /** Кількості показаних рядків: 1 — послано, 2 — введено, 9 — на сервері. */
  readonly qty: readonly number[]
  readonly edited: boolean
  readonly blocked: string | undefined
  readonly transfer: "немає"
  readonly server: "прочитано" | undefined
  readonly risk: string
}
const base = { transfer: "немає", server: undefined } as const
const locked: Cell = {
  ...base,
  stage: "existing",
  state: "idle",
  qty: [1],
  edited: false,
  blocked: "saving",
  risk: "nothing",
}
const read: Cell = { ...locked, qty: [9], blocked: undefined }
const waiting: Cell = {
  ...base,
  stage: "checking",
  state: "unknown",
  qty: [2],
  edited: true,
  blocked: undefined,
  risk: "unsaved",
}
const refused: Cell = { ...waiting, stage: "new", state: "failed" }
const TABLE: Record<Outcome, Record<Edited, Record<Read, Cell>>> = {
  // Після `ok` правку рядка не прийнято, тож чернетка в обох та сама.
  ok: {
    ні: { прочитано: read, неповні: locked, "не дано": locked },
    так: { прочитано: read, неповні: locked, "не дано": locked },
  },
  unknown: {
    ні: { прочитано: read, неповні: locked, "не дано": locked },
    так: {
      прочитано: {
        ...waiting,
        stage: "existing",
        state: "conflict",
        blocked: undefined,
        server: "прочитано",
      },
      // Порівнювати ще ні з чим: ні «рівні», ні «різні».
      неповні: waiting,
      "не дано": waiting,
    },
  },
  // Відмова рядка не читає.
  refused: {
    ні: {
      прочитано: { ...refused, qty: [1] },
      неповні: { ...refused, qty: [1] },
      "не дано": { ...refused, qty: [1] },
    },
    так: { прочитано: refused, неповні: refused, "не дано": refused },
  },
}
const CELLS = Object.entries(TABLE).flatMap(([outcome, edits]) =>
  Object.entries(edits).flatMap(([edited, reads]) =>
    Object.entries(reads).map(
      ([how, expected]) => [outcome, edited, how, expected] as const
    )
  )
)

describe("рядки після першої спроби", () => {
  it.each(CELLS)(
    "%s, ТЧ змінено після спроби: %s, рядки: %s",
    async (outcome, edited, how, expected) => {
      const o = sent()
      const [attempt] = o.writer.attempts
      if (outcome === "ok") await attempt!.succeed(1)
      else if (outcome === "unknown") await attempt!.refuse("unknown", LOST)
      else await attempt!.refuse("failed", BUSY)
      if (edited === "так")
        expect(o.form.getState().change([cell(o.id, 2)])).toEqual([
          outcome === "ok" ? "saving" : "ok",
        ])
      if (outcome === "refused") expect(o.answers).toHaveLength(0)
      else {
        const given = card([server(o.id, 9)], { complete: how === "прочитано" })
        // Читача без ТЧ розробник бачить помилкою, а форма працює далі.
        expect(
          await defects(() =>
            o.read(
              "read",
              how === "не дано" ? { ...given, tabularSections: {} } : given
            )
          )
        ).toEqual(how === "не дано" ? [NOT_READ] : [])
      }
      const { stage, state, transfer } = o.form.getState()
      const lines = linesOf(o.form)
      expect({
        stage,
        state,
        qty: lines.lines.map(({ values }) => values.qty),
        edited: lines.edited,
        blocked: lines.blocked,
        transfer: transfer === undefined ? "немає" : "є",
        server: lines.server?.read === true ? "прочитано" : undefined,
        risk: o.form.atRisk(),
      }).toEqual(expected)
      expect(o.writer.attempts).toHaveLength(1)
    }
  )

  it("рядки читаються пізніше за шапку: знайдений рядок судять, щойно їх прочитано", async () => {
    const o = sent()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    type(o.form, "title", "later")
    type(o.form, "title", "sent")
    await o.read("read", card([server(o.id, 1)], { complete: false }))
    expect(o.form.getState()).toMatchObject({ stage: "checking" })
    expect(o.form.getState().reread).toBeDefined()
    o.reader.show(card([server(o.id, 1)]))
    // Усе рівне: форма працює з рядком, конфлікту немає.
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
    })
    expect(linesOf(o.form)).toMatchObject({ edited: false })
  })

  it("«Прочитати ще раз» у наявному рядку: лише доки рядків немає й читання не йде", async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", {
      ...card([], { complete: false }),
      status: "refreshing",
    })
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      reread: undefined,
    })
    o.reader.show({ ...card([], { complete: false }), status: "error" })
    const asked = o.answers.length
    expect(o.form.getState().reread?.()).toBe(true)
    expect(o.answers).toHaveLength(asked + 1)
    expect(shown(o.form)).toEqual([[o.id, 1]])
    o.reader.show(card([server(o.id, 9)]))
    expect(shown(o.form)).toEqual([[o.id, 9]])
    expect(o.form.getState().reread).toBeUndefined()
  })

  it("запис шапки, доки рядків не прочитано: послані лишаються на екрані", async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", card([], { complete: false }))
    type(o.form, "notes", "later")
    o.form.save()
    await o.writer.attempts[1]!.succeed(2)
    o.reader.show(card([], { complete: false, version: 2 }))
    expect(linesOf(o.form)).toMatchObject({ blocked: "saving", edited: false })
    expect(shown(o.form)).toEqual([[o.id, 1]])
    o.reader.show(card([server(o.id, 8)], { version: 2 }))
    expect(shown(o.form)).toEqual([[o.id, 8]])
  })

  it("екран пішов, рядки прочитано, екран повернувся: заборону знято й у тому самому знімку", async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", card([], { complete: false }))
    o.release()
    o.reader.set(card([server(o.id, 9)]))
    expect(linesOf(o.form).blocked).toBe("saving")
    o.form.subscribe(() => {})
    expect(linesOf(o.form)).toMatchObject({
      blocked: undefined,
      lines: [{ key: o.id, values: { qty: 9 } }],
    })
  })

  it("прочитано не всі ТЧ: заборона лишається на кожній", async () => {
    const o = sent(
      catalogEntry({
        tabularSections: [
          catalogEntrySection(),
          catalogEntrySection({ id: OTHER, name: "extra" }),
        ],
      })
    )
    await o.writer.attempts[0]!.succeed(1)
    const one = card([server(o.id, 9)], {
      more: { extra: section([], false) },
    })
    await o.read("read", one)
    expect(linesOf(o.form)).toMatchObject({
      lines: [{ key: o.id, values: { qty: 9 } }],
      blocked: "saving",
    })
    expect(linesOf(o.form, "extra").blocked).toBe("saving")
    o.reader.show({
      ...one,
      tabularSections: { ...one.tabularSections, extra: section() },
    })
    expect(linesOf(o.form).blocked).toBeUndefined()
    expect(linesOf(o.form, "extra").blocked).toBeUndefined()
  })

  it("запис наявного рядка: доки не прочитано рядків новішої версії, причина — збереження", async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", card([server(o.id, 1)]))
    expect(linesOf(o.form).blocked).toBeUndefined()
    type(o.form, "notes", "later")
    o.form.save()
    const refusal = () =>
      o.form.getState().change([{ field: "notes", value: "x" }, cell(o.id, 5)])
    expect(refusal()).toEqual(["saving", "saving"])
    await o.writer.attempts[1]!.succeed(2)
    // Повні рядки попередньої версії — ще не прочитане після запису.
    expect(refusal()).toEqual(["saving", "saving"])
    o.reader.show(card([server(o.id, 8)], { version: 2 }))
    expect(linesOf(o.form).blocked).toBeUndefined()
    expect(o.form.getState().edited).toEqual(new Set())
    expect(shown(o.form)).toEqual([[o.id, 8]])
    // Далі — спроба, що несла рядки: введене вже не правка, а хук лишив своє.
    expect(o.form.getState().change([cell(o.id, 5)])).toEqual(["ok"])
    o.form.save()
    expect(o.writer.attempts[2]!.lines).toEqual({
      lines: [{ ref: o.id, qty: 5, comment: null }],
    })
    await o.writer.attempts[2]!.succeed(3)
    expect(o.form.getState().change([cell(o.id, 6)])).toEqual(["saving"])
    expect(linesOf(o.form)).toMatchObject({ edited: false, blocked: "saving" })
    expect(shown(o.form)).toEqual([[o.id, 5]])
    o.reader.show(card([server(o.id, 9)], { version: 3 }))
    expect(linesOf(o.form)).toMatchObject({ edited: false, blocked: undefined })
    expect(shown(o.form)).toEqual([[o.id, 9]])
  })
})

describe("читач не бере ТЧ", () => {
  it("розбіжність чекає з «Прочитати ще раз», введене ціле; читач із ТЧ дає суд", async () => {
    const o = sent()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    o.form.getState().change([cell(o.id, 2)])
    type(o.form, "title", "later")
    const without = { ...card([]), tabularSections: {} }
    expect(await defects(() => o.read("read", without))).toEqual([NOT_READ])
    expect(o.form.getState()).toMatchObject({
      stage: "checking",
      values: { title: "later" },
    })
    expect(shown(o.form)).toEqual([[o.id, 2]])
    // Знімок рухається далі: про те саме форма вдруге не кричить.
    expect(() => o.reader.show({ ...without })).not.toThrow()
    expect(o.form.getState().reread?.()).toBe(true)
    await o.read("read", card([server(o.id, 1)]))
    expect(o.form.getState().state).toBe("conflict")
    expect(shown(o.form)).toEqual([[o.id, 2]])
  })

  it("доки читання не застосовано, відсутня ТЧ — ще не завантажена, а не помилка", async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    const without = { ...card([]), tabularSections: {} }
    expect(
      await defects(async () => {
        o.reader.show(without)
        await o.read("not-read")
      })
    ).toEqual([])
    expect(o.form.getState()).toMatchObject({ stage: "checking" })
    expect(o.form.getState().reread).toBeDefined()
  })
})

describe("вміст створення", () => {
  it.each(["рядків не було", "рядок додано й видалено"])(
    "%s: ключа tabularSections немає зовсім",
    (name) => {
      const o = opened()
      type(o.form, "title", "t")
      if (name !== "рядків не було") {
        const { change } = o.form.getState()
        change([{ section: "lines", type: "add" }])
        const { lines } = o.form.getState().sections.lines!
        expect(lines).toHaveLength(1)
        change([{ section: "lines", type: "remove", rowId: lines[0]!.key }])
        expect(o.form.getState().sections.lines!.edited).toBe(true)
      }
      o.form.save()
      expect(o.contents).toHaveLength(1)
      expect(Object.keys(o.contents[0]!)).toEqual(["values"])
    }
  )

  it("хост, що пише лише значення шапки, не проходить типом", () => {
    const old =
      (writer: DataWriter): NewRecordWriter["create"] =>
      (key, values) =>
        // @ts-expect-error -- вміст несе й рядки: `create` їх загубив би
        writer.create("Catalog.Task", values, { key: key! })
    expect(old).toBeTypeOf("function")
  })
})

describe("правка рядків", () => {
  it("зміна — або поля, або рядка: і те, і те не проходить типом", () => {
    const { form } = opened()
    const { change } = form.getState()
    // @ts-expect-error -- `section` поруч із `field`
    const both = () => change([{ field: "a", value: 1, section: "lines" }])
    const line = () =>
      // @ts-expect-error -- `field` поруч із `section`
      change([{ section: "lines", type: "add", field: "a" }])
    expect([both, line]).toHaveLength(2)
    expect(
      change([{ field: "title", value: "t", section: undefined }])
    ).toEqual(["ok"])
    // Порожнє `section` — поле, і доки летить збереження, теж.
    form.save()
    expect(
      change([{ field: "title", value: "u", section: undefined }])
    ).toEqual(["ok"])
  })

  it("ключ, реквізит поза записом і рядок, якого немає, — кожне зі своєю відповіддю", () => {
    const o = opened()
    const id = add(o.form, 1)
    const before = o.states.length
    expect(
      o.form
        .getState()
        .change([
          cell(id, OTHER, { attribute: "ref" }),
          cell(id, 1, { attribute: "lineNumber" }),
          cell(OTHER, 1),
          cell(id, 3),
          { field: "title", value: "t" },
        ])
    ).toEqual(["fixed", "fixed", "stale-row", "ok", "ok"])
    // Кілька змін — одне сповіщення.
    expect(o.states).toHaveLength(before + 1)
    expect(linesOf(o.form).lines).toEqual([
      { key: id, values: { ref: id, qty: 3 } },
    ])
  })

  it("ТЧ, якої об'єкт не має: помилка викликача, нічого не застосовано", () => {
    const o = opened()
    expect(() =>
      o.form.getState().change([
        { field: "title", value: "t" },
        { section: "nope", type: "add" },
      ])
    ).toThrow(/ui\.form-section-unknown/)
    expect(o.form.getState().edited).toEqual(new Set())
  })

  it("доки нічого не змінилось, стан — той самий об'єкт", async () => {
    const o = sent()
    const same = () => expect(o.form.getState()).toBe(o.form.getState())
    same()
    await o.writer.attempts[0]!.succeed(1)
    same()
    await o.read("read", card([], { complete: false }))
    same()
    const locked = o.form.getState()
    // Порядок і видалення рядка, якого немає, нічого не міняють.
    locked.change([cell(o.id, 5)])
    expect(o.form.getState()).toBe(locked)
    o.reader.show(card([]))
    same()
    o.reader.show(PURGED)
    const purged = o.form.getState()
    o.reader.show(PURGED)
    expect(o.form.getState()).toBe(purged)
  })

  it("лише рядки: вихід питає, «Скасувати» їх прибирає", () => {
    const o = opened()
    add(o.form, 1)
    expect(o.form.getState().unsent).toBe(true)
    expect(o.form.atRisk()).toBe("unsaved")
    expect(o.form.getState().cancel?.()).toBe(true)
    expect(linesOf(o.form)).toMatchObject({ lines: [], edited: false })
    expect(o.form.atRisk()).toBe("nothing")
  })
})

describe("`add` зі значеннями", () => {
  const [qty, comment] = catalogEntrySection().attributes
  const entry = catalogEntry({
    tabularSections: [
      catalogEntrySection({
        attributes: [
          // Реквізит із `DEFAULT` каталог обов'язковим не називає.
          { ...qty!, required: false, defaultValue: 3 },
          { ...comment!, defaultValue: "none" },
          catalogEntryAttribute({
            name: "meta",
            type: "Json",
            required: false,
            defaultValue: { empty: "object" },
          }),
          catalogEntryAttribute({ name: "rank", insert: false }),
        ],
      }),
    ],
  })
  const change = (o: Opened, values?: Readonly<Record<string, unknown>>) =>
    o.form.getState().change([{ section: "lines", type: "add", values }])
  const values = (o: Opened) => linesOf(o.form).lines.map((l) => l.values)

  it("дане перекриває типове, зокрема `null`; `undefined` — не дано", () => {
    const o = opened(entry)
    const before = o.states.length
    expect(change(o, { qty: 1, comment: null, meta: undefined })).toEqual([
      "ok",
    ])
    // Рядок зі значеннями — один перехід.
    expect(o.states).toHaveLength(before + 1)
    const { key } = linesOf(o.form).lines[0]!
    expect(values(o)).toStrictEqual([
      { ref: key, qty: 1, comment: null, meta: {} },
    ])
  })

  it.each([
    ["ключ рядка", "ref"],
    ["реквізит без права вставки", "rank"],
    ["номер рядка", "lineNumber"],
    ["невідоме ім'я", "nope"],
  ])("%s: `fixed`, рядка немає, решта змін виклику стає", (_, name) => {
    const o = opened(entry)
    expect(
      o.form.getState().change([
        { section: "lines", type: "add", values: { qty: 1, [name]: OTHER } },
        { field: "title", value: "t" },
      ])
    ).toEqual(["fixed", "ok"])
    expect(linesOf(o.form)).toMatchObject({ lines: [], edited: false })
    expect(o.form.getState().values.title).toBe("t")
  })

  it("пізніша зміна масиву чи об'єкта викликачем рядка не міняє", () => {
    const o = opened(entry)
    const given = { list: [1], deep: { a: 1 } }
    change(o, { meta: given })
    given.list.push(2)
    given.deep.a = 2
    expect(values(o)).toMatchObject([{ meta: { list: [1], deep: { a: 1 } } }])
  })

  it("порожнє типове двох рядків — два об'єкти", () => {
    const o = opened(entry)
    change(o)
    change(o)
    const [a, b] = values(o)
    expect(a!.meta).toEqual({})
    expect(b!.meta).toEqual({})
    expect(a!.meta).not.toBe(b!.meta)
  })
})

const invalid = (
  path: string,
  pathKind: "attribute" | "structural" = "attribute"
): CommandError => ({
  code: "command.invalid",
  path,
  pathKind,
  fate: "not_applied",
})

describe("проблеми рядків", () => {
  it.each([
    new DataError("data.journal-full", what`full`),
    new DataError("data.mutation-erased", what`erased`),
  ])(
    "відмова до сервера рядків не стирає, повтор шле ті самі: %s",
    async (e) => {
      const o = sent()
      await o.writer.attempts[0]!.refuse("failed", e as unknown as CommandError)
      expect(linesOf(o.form)).toMatchObject({
        edited: true,
        blocked: undefined,
      })
      expect(shown(o.form)).toEqual([[o.id, 1]])
      expect(o.form.save()).toBe(true)
      expect(o.sent[1]).toEqual(o.sent[0])
    }
  )

  it("відмова кодека стоїть біля клітинки й зберегти не дає", () => {
    const o = opened()
    const id = add(o.form, 1)
    const codec = invalid("qty")
    o.form.getState().change([cell(id, "x", { error: codec })])
    expect(linesOf(o.form).lineErrors).toEqual({ [id]: { qty: codec } })
    expect(o.form.getState().canSave).toBe(false)
    expect(o.form.save()).toBe(false)
    o.form.getState().change([cell(id, 2)])
    expect(linesOf(o.form).lineErrors).toEqual({})
    expect(o.form.getState().canSave).toBe(true)
  })

  it.each([
    ["рядок", invalid("lines.0.qty")],
    ["ТЧ цілою", invalid("lines")],
    ["структурний шлях рядка", invalid("lines.0.qty", "structural")],
    ["велика ТЧ", { ...invalid("lines"), reason: "tabular-too-large" }],
  ])("відмова сервера (%s) стоїть над ТЧ цілою", async (_, error) => {
    const o = sent()
    await o.writer.attempts[0]!.refuse("failed", error)
    const about = error
    expect(linesOf(o.form)).toMatchObject({
      error: about,
      lineErrors: {},
      edited: true,
    })
    expect(o.form.getState().error).toEqual(about)
    expect(o.form.getState().fieldErrors).toEqual({})
    // Набране до приходу відмови її не знімає, пізніша правка ТЧ — знімає.
    o.form.getState().change([cell(o.id, 2)])
    expect(linesOf(o.form).error).toBeUndefined()
    expect(o.form.getState().error).toBeUndefined()
  })

  it.each([
    ["голий шлях", invalid("title"), "поле"],
    ["рядок", invalid("title.3.qty"), "ТЧ"],
    ["велика ТЧ", { ...invalid("title"), reason: "tabular-too-large" }, "ТЧ"],
  ])(
    "ТЧ з іменем поля, %s: відмова стоїть на своєму місці",
    async (_, error, where) => {
      const o = opened(
        catalogEntry({
          tabularSections: [catalogEntrySection({ name: "title" })],
        })
      )
      type(o.form, "title", "sent")
      o.form.save()
      await o.writer.attempts[0]!.refuse("failed", error)
      const about = error
      const onField = where === "поле"
      expect(linesOf(o.form, "title").error).toEqual(
        onField ? undefined : about
      )
      expect(o.form.getState().fieldErrors).toEqual(
        onField ? { title: about } : {}
      )
      expect(o.form.getState().error).toEqual(about)
    }
  )
})

/** Друга спроба після загубленої: знайдений рядок порівнюють із чернеткою. */
async function found(
  between: (o: Opened & { id: string }) => void,
  row: (id: string) => CardSnapshot
) {
  const o = sent()
  await o.writer.attempts[0]!.refuse("unknown", LOST)
  await o.read("read", EMPTY)
  between(o)
  o.form.save()
  await o.writer.attempts[1]!.refuse("conflict", EXISTS)
  await o.read("read", row(o.id))
  return o
}
const nothing = () => {}

describe("знайдений рядок: обидва набори рядків", () => {
  it("реквізит, якого форма не показує: рядок, реквізит і обидва значення", async () => {
    const o = await found(nothing, (id) =>
      card([server(id, 1, { comment: "чуже" })])
    )
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      edited: new Set(),
      transfer: undefined,
      transferBlockedBy: new Set(["lines"]),
    })
    expect(shown(o.form)).toEqual([[o.id, 1]])
    expect(linesOf(o.form).server).toMatchObject({
      read: true,
      differences: {
        changed: [
          {
            entered: { ref: o.id },
            fields: [{ name: "comment", entered: null, server: "чуже" }],
          },
        ],
      },
    })
  })

  it.each([
    ["рівні", 1],
    ["різні", 9],
  ])("різниться й назва, рядки %s: перенесення шапки", async (name, qty) => {
    const o = await found(
      ({ form }) => type(form, "title", "later"),
      (id) => card([server(id, qty)])
    )
    const equal = name === "рівні"
    const { state, edited, transfer, transferBlockedBy, cancel } =
      o.form.getState()
    expect({ state, edited }).toEqual({
      state: "conflict",
      edited: new Set(["title"]),
    })
    expect(transfer !== undefined).toBe(equal)
    expect(transferBlockedBy).toEqual(new Set(equal ? [] : ["lines"]))
    expect(cancel).toBeDefined()
    expect(shown(o.form)).toEqual([[o.id, 1]])
  })

  it("значення, якого ця версія не знає, — не порожнє", async () => {
    const o = await found(nothing, (id) =>
      card([server(id, 1, { comment: undefined })])
    )
    expect(linesOf(o.form).server).toMatchObject({
      differences: {
        changed: [
          { fields: [{ name: "comment", entered: null, serverUnknown: true }] },
        ],
      },
    })
  })

  it("рядок, посланий раніше, а тепер скасований, — теж різниця", async () => {
    const o = await found(
      ({ form }) => {
        form.getState().cancel!()
        type(form, "title", "sent")
      },
      (id) => card([server(id, 1)])
    )
    expect(linesOf(o.form)).toMatchObject({
      lines: [],
      edited: true,
      server: { differences: { serverOnly: [{ ref: o.id }] } },
    })
  })

  it("рівні обидві частини двох спроб: конфлікту немає", async () => {
    const o = await found(nothing, (id) => card([server(id, 1)]))
    expect(o.form.getState()).toMatchObject({
      stage: "existing",
      state: "idle",
    })
    expect(linesOf(o.form)).toMatchObject({
      edited: false,
      blocked: undefined,
    })
  })

  it("відмова кодека переходить у розбіжність разом із рядком", async () => {
    const o = sent()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    const codec = invalid("qty")
    o.form.getState().change([cell(o.id, "x", { error: codec })])
    await o.read("read", card([server(o.id, 1)]))
    expect(shown(o.form)).toEqual([[o.id, "x"]])
    expect(linesOf(o.form).lineErrors).toEqual({ [o.id]: { qty: codec } })
  })

  it("рядки знову читаються: серверний набір — «ще не прочитано»", async () => {
    const o = await found(nothing, (id) => card([server(id, 9)]))
    expect(linesOf(o.form).server?.read).toBe(true)
    o.reader.show(card([server(o.id, 9)], { complete: false, version: 2 }))
    expect(o.form.getState()).toMatchObject({
      state: "conflict",
      transfer: undefined,
      transferBlockedBy: new Set(["lines"]),
    })
    expect(linesOf(o.form)).toMatchObject({ server: { read: false } })
    expect(shown(o.form)).toEqual([[o.id, 1]])
  })
})

/*
 * Три стани, у кожному поверхня, яку судять, спершу непорожня: послані рядки,
 * обидва набори `conflict`, відмова над ТЧ і помилка кодека.
 */
const SHOWING: Record<string, () => Promise<Opened & { id: string }>> = {
  "послані рядки до «прочитано»": async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    expect(shown(o.form)).toEqual([[o.id, 1]])
    return o
  },
  "послані рядки в наявному рядку": async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", card([], { complete: false }))
    expect(o.form.getState().stage).toBe("existing")
    expect(shown(o.form)).toEqual([[o.id, 1]])
    return o
  },
  "обидва набори розбіжності": async () => {
    const o = await found(nothing, (id) => card([server(id, 9)]))
    expect(linesOf(o.form).server?.read).toBe(true)
    return o
  },
  "відмова над ТЧ і помилка кодека": async () => {
    const o = sent()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    await o.read("read", EMPTY)
    o.form.save()
    await o.writer.attempts[1]!.refuse("failed", invalid("lines.0.qty"))
    const more = add(o.form, 3)
    o.form.getState().change([cell(more, "x", { error: invalid("qty") })])
    expect(o.form.getState().stage).toBe("checking")
    expect(linesOf(o.form).lineErrors).not.toEqual({})
    return o
  },
}
const NAMES = Object.keys(SHOWING)

describe("показ рядків", () => {
  it("відмова над ТЧ стоїть і тоді, коли рядок читається", async () => {
    const o = sent()
    await o.writer.attempts[0]!.refuse("unknown", LOST)
    await o.read("read", EMPTY)
    o.form.save()
    await o.writer.attempts[1]!.refuse("failed", invalid("lines.0.qty"))
    expect(linesOf(o.form).error).toMatchObject({
      path: "lines.0.qty",
    })
    o.reader.show(snapshot(HIDDEN))
    expect(o.form.getState().sections).toEqual({})
    expect(o.form.getState().error).toBeUndefined()
  })

  it.each(NAMES)("purged стирає в самому сповіщенні: %s", async (name) => {
    const o = await SHOWING[name]!()
    const heard: ReturnType<FormController["getState"]>[] = []
    // Порт уже знову дає живий рядок: судимо стирання, а не охорону показу.
    o.form.subscribe(() => {
      o.reader.set(card([], { complete: false }))
      heard.push(o.form.getState())
    })
    o.reader.show(PURGED)
    await flush()
    expect(heard.length).toBeGreaterThan(0)
    for (const { sections, transferBlockedBy } of heard) {
      expect(transferBlockedBy).toEqual(new Set())
      const { lines } = sections
      if (lines !== undefined)
        expect(lines).toMatchObject({
          lines: [],
          edited: false,
          lineErrors: {},
          error: undefined,
          server: undefined,
        })
    }
    expect(o.form.atRisk()).toBe("nothing")
  })

  it.each(NAMES)("hidden ховає й нічого не стирає: %s", async (name) => {
    const o = await SHOWING[name]!()
    const before = o.form.getState()
    const from = o.states.length
    const back = o.reader.getSnapshot()
    // Читач може лишити рядки схованого власника: показувати їх не можна.
    o.reader.show(
      snapshot(HIDDEN, {
        tabularSections: card([server(o.id, 9)]).tabularSections,
      })
    )
    const hidden = o.states.slice(from)
    expect(hidden.length).toBeGreaterThan(0)
    for (const { state, sections, transferBlockedBy } of hidden)
      expect({ state, sections, transferBlockedBy }).toEqual({
        state: "hidden",
        sections: {},
        transferBlockedBy: new Set(),
      })
    o.reader.show(back)
    // Дія належить своєму стану: порівнюємо те, що видно.
    const seen = ({ sections }: typeof before) =>
      Object.values(sections).map(({ choice, ...rest }) => ({
        ...rest,
        chosen: choice?.chosen,
      }))
    expect(seen(o.form.getState())).toEqual(seen(before))
  })
})

describe("створений запис, якого не видно", () => {
  it("рядків не показує й не приймає", async () => {
    const o = sent()
    await o.writer.attempts[0]!.succeed(1)
    await o.read("read", EMPTY)
    expect(o.form.getState().stage).toBe("final")
    expect(o.form.getState().sections).toEqual({})
    expect(o.form.getState().change([cell(o.id, 2)])).toEqual(["stale-row"])
  })
})
