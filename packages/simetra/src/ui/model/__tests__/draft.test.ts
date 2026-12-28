import fc from "fast-check"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { describe, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import { DataError, what } from "../../../data/errors"
import type { ShownRow } from "../basis"
import { draftBase, draftValues, type DraftLine, type LineEdit } from "../draft"
import { problemsOf, type DraftFacts } from "../draft-view"
import { createFormController } from "simetra/ui/model"
import { draftSteps, type DraftSteps } from "./draft-steps"
import {
  HIDDEN,
  PURGED,
  SERVER,
  fakeReader,
  fakeWriter,
  live,
  snapshot,
} from "./form-ports"
import {
  budgetFor,
  propertyRun,
  searching,
} from "../../../../test/property-run"

// Правила чернетки без React і без рантайму: рядок і стан мутації — літерали.
// Проводку до журналу й DOM тримають тести картки.

const KEY = "00000000-0000-4000-8000-000000000001"

const rowAt = (
  version: number,
  values = { title: "server" },
  versionEpoch?: string
): ShownRow => ({
  key: KEY,
  state: "synced",
  stale: false,
  version,
  ...(versionEpoch === undefined ? {} : { versionEpoch }),
  values,
  staleFields: [],
  fields: {},
})

const factsOver = (
  row: DraftFacts["row"],
  rest: Partial<DraftFacts> = {}
): DraftFacts => ({
  row,
  purged: false,
  editable: true,
  own: undefined,
  entry: catalogEntry(),
  ...rest,
})

const invalid = (path: string): CommandError => ({
  code: "command.invalid",
  path,
  pathKind: "attribute",
})

const noop = () => true

/** The own mutation refused with an attribute error of `field`. */
const failedAt = (field: string): DraftFacts["own"] => ({
  id: "m1",
  state: "failed",
  error: invalid(field),
  retry: undefined,
  cancel: noop,
})
const conflict: DraftFacts["own"] = {
  id: "m1",
  state: "conflict",
  error: { code: "command.conflict" },
  cancel: noop,
  overwrite: undefined,
}

const edit = (
  store: DraftSteps,
  field: string,
  value: unknown,
  version: number | undefined,
  error?: CommandError,
  versionEpoch?: string
) =>
  store.apply({
    type: "edit",
    field,
    value,
    ...(error === undefined ? {} : { error }),
    base: draftBase(version, versionEpoch),
  })

/** Sends the draft; the returned function answers this attempt with success. */
function send(store: DraftSteps) {
  store.apply({ type: "sent" })
  const { generation, sent } = store.now()
  return (version: number | undefined, versionEpoch?: string) =>
    store.apply({
      type: "confirmed",
      generation,
      sent,
      base: draftBase(version, versionEpoch),
    })
}

/** A draft with an edit that the codec refused, over version 5. */
function refusedDraft() {
  const store = draftSteps()
  edit(store, "title", "secret", 5)
  edit(store, "notes", "secret too long", 5, invalid("notes"))
  return store
}

/** What a draft that may show nothing gives, besides its state and edits. */
const NOTHING = {
  shown: undefined,
  values: {},
  sections: {},
  base: undefined,
  fieldErrors: {},
  sectionErrors: {},
  error: undefined,
  reasons: [],
  reasonsTotal: 0,
  reasonsCut: false,
  canSave: false,
  storeAhead: false,
  serverRead: false,
  canRetry: false,
  canCancel: false,
}

describe("вигляд чернетки — єдина перевірка показу", () => {
  it("контроль: над показаним рядком вигляд дає правки, базу й обидві відмови", () => {
    const row = rowAt(5)
    const store = refusedDraft()
    // Відмову сервера дає лише послана спроба.
    send(store)
    expect(
      store.view(factsOver(row, { own: failedAt("title") }))
    ).toMatchObject({
      state: "failed",
      edited: new Set(["title", "notes"]),
      shown: row,
      values: { title: "secret", notes: "secret too long" },
      base: { version: 5 },
      fieldErrors: { title: invalid("title"), notes: invalid("notes") },
      error: invalid("title"),
    })
  })

  it("hidden — чернетка жива, а вигляд порожній", () => {
    const store = refusedDraft()
    const view = store.view(
      factsOver({ key: KEY, state: "hidden" }, { own: failedAt("title") })
    )
    expect(view).toEqual({
      ...NOTHING,
      state: "hidden",
      unsent: true,
      edited: new Set(["title", "notes"]),
      canCancel: true,
      actions: { cancel: noop },
    })
    // Рядок знову видно — правки, база й відмова кодека на місці.
    expect(store.view(factsOver(rowAt(5)))).toMatchObject({
      values: { title: "secret", notes: "secret too long" },
      base: { version: 5 },
      fieldErrors: { notes: invalid("notes") },
    })
  })

  it.each<[string, DraftFacts]>([
    [
      "removed",
      factsOver({ key: KEY, state: "removed" }, { own: failedAt("title") }),
    ],
    [
      "purged над живим рядком, новішим за базу",
      factsOver(rowAt(9), { purged: true, own: failedAt("title") }),
    ],
  ])("%s — вигляд порожній і без правок ще до скидання", (_, facts) => {
    expect(refusedDraft().view(facts)).toEqual({
      ...NOTHING,
      state: "purged",
      unsent: false,
      edited: new Set(),
      actions: { cancel: noop },
    })
  })

  // Рядка ще немає, а мутація вже дала `conflict`: серверного значення немає.
  it("conflict без рядка — серверне не прочитане", () => {
    const store = draftSteps()
    edit(store, "title", "mine", 5)
    expect(store.view(factsOver(undefined, { own: conflict }))).toEqual({
      ...NOTHING,
      state: "conflict",
      unsent: true,
      edited: new Set(["title"]),
      canCancel: true,
      actions: { cancel: noop },
    })
  })
})

/** An own mutation in each state the core may give. */
const OWN = {
  queued: { id: "m1", state: "queued" },
  pending: { id: "m1", state: "pending", cancel: undefined },
  failed: failedAt("title")!,
  retryable: {
    id: "m1",
    state: "failed",
    error: { code: "command.busy" },
    retry: () => undefined,
    cancel: noop,
  },
  conflict,
  unknown: {
    id: "m1",
    state: "unknown",
    error: { code: "command.unavailable" },
    dismiss: noop,
  },
  refused: {
    id: "m1",
    state: "refused",
    error: new DataError("data.journal-full", what`full`),
    dismiss: noop,
  },
  dropped: {
    id: "m1",
    state: "dropped",
    error: new DataError("data.mutation-erased", what`erased`),
    dismiss: noop,
  },
  succeeded: {
    id: "m1",
    state: "settled",
    result: {
      ok: true,
      key: KEY,
      rows: [],
      writtenVersions: [],
      versionEpoch: undefined,
    },
  },
  over: {
    id: "m1",
    state: "settled",
    result: { ok: false, error: { code: "command.busy" } },
  },
} satisfies Record<string, NonNullable<DraftFacts["own"]>>

/** The row with a refusal of a mutation the draft did not make. */
const rowRefused = (version = 5): ShownRow => ({
  ...rowAt(version),
  state: "failed",
  mutation: {
    id: "other",
    action: "update",
    carries: true,
    state: "failed",
    error: invalid("title"),
    retry: () => undefined,
    cancel: noop,
  },
})

function edited(version = 5) {
  const store = draftSteps()
  edit(store, "title", "mine", version)
  return store
}

describe("один запис чернетки", () => {
  it("без спроби й правок — відмова рядка з діями ядра", () => {
    const row = rowRefused()
    expect(draftSteps().view(factsOver(row))).toMatchObject({
      state: "failed",
      error: invalid("title"),
      canSave: false,
      canRetry: true,
      canCancel: true,
      actions: { cancel: noop },
    })
  })

  it("правки без спроби — idle, відмова рядка не показана й не скасовується", () => {
    const view = edited().view(factsOver(rowRefused()))
    expect(view).toMatchObject({
      state: "idle",
      fieldErrors: {},
      canSave: true,
      canRetry: false,
      canCancel: true,
    })
    expect(view.error).toBeUndefined()
    expect(view.actions.cancel).toBeUndefined()
  })

  it("власна спроба старша за відмову рядка; завершена деінде — вже не спроба", () => {
    const facts = (own: DraftFacts["own"]) => factsOver(rowRefused(), { own })
    expect(edited().view(facts(OWN.pending)).state).toBe("saving")
    expect(draftSteps().view(facts(OWN.pending)).state).toBe("saving")
    expect(edited().view(facts(OWN.over)).state).toBe("idle")
    expect(draftSteps().view(facts(OWN.over))).toMatchObject({
      state: "failed",
      error: invalid("title"),
    })
  })

  it.each(["refused", "dropped"] as const)(
    "%s — failed без «Повторити»; «Зберегти» під охороною запису шле ті самі правки",
    (state) => {
      const store = edited()
      const own = OWN[state]
      expect(store.view(factsOver(rowAt(5), { own }))).toMatchObject({
        state: "failed",
        error: own.error,
        canRetry: false,
        canSave: true,
        canCancel: true,
      })
      expect(
        store.view(factsOver(rowAt(5), { own, editable: false })).canSave
      ).toBe(false)
      expect(draftValues(store.now())).toEqual({ title: "mine" })
      expect(store.now().base).toEqual({ version: 5 })
      edit(store, "title", "too long", 5, invalid("title"))
      expect(store.view(factsOver(rowAt(5), { own })).canSave).toBe(false)
    }
  )

  it("«Повторити» — лише без правок і коли ядро дає retry; охорони запису не питає", () => {
    const over = (own: DraftFacts["own"]) =>
      draftSteps().view(factsOver(rowAt(5), { own, editable: false }))
    expect(over(OWN.failed)).toMatchObject({ state: "failed", canRetry: false })
    expect(over(OWN.retryable)).toMatchObject({
      canRetry: true,
      canSave: false,
    })
    // З правками нову спробу дає «Зберегти»: воно шле поточні значення.
    expect(
      edited().view(factsOver(rowAt(5), { own: OWN.retryable }))
    ).toMatchObject({ state: "failed", canRetry: false, canSave: true })
  })

  // Рядок схований: дозвіл той самий, бо чернетка жива.
  it.each<[keyof typeof OWN | "none", boolean]>([
    ["none", true],
    ["queued", false],
    ["pending", false],
    ["succeeded", false],
    ["unknown", false],
    ["failed", true],
    ["conflict", true],
    ["refused", true],
    ["dropped", true],
    ["over", true],
  ])("«Скасувати» над правками, спроба %s — %s", (name, allowed) => {
    const own = name === "none" ? undefined : OWN[name]
    const store = edited()
    for (const row of [rowAt(5), { key: KEY, state: "hidden" } as const])
      expect(store.view(factsOver(row, { own })).canCancel).toBe(allowed)
  })

  it("чиста чернетка без відмови — скасовувати нічого", () => {
    expect(draftSteps().view(factsOver(rowAt(5))).canCancel).toBe(false)
  })

  it("conflict: серверне прочитано, лише коли рядок новіший за базу", () => {
    const read = (store: DraftSteps, version: number) =>
      store.view(factsOver(rowAt(version), { own: conflict })).serverRead
    expect(read(edited(), 5)).toBe(false)
    expect(read(edited(), 6)).toBe(true)
    // Без правок чекати нічого.
    expect(read(draftSteps(), 5)).toBe(true)
  })

  it.each<[keyof typeof OWN | "none", boolean]>([
    ["none", true],
    ["failed", true],
    ["refused", true],
    ["dropped", true],
    ["unknown", true],
    // Версію міг підняти власний запис.
    ["queued", false],
    ["pending", false],
    ["succeeded", false],
    ["conflict", false],
  ])("storeAhead над новішим рядком, спроба %s — %s", (name, ahead) => {
    const own = name === "none" ? undefined : OWN[name]
    const store = edited(5)
    expect(store.view(factsOver(rowAt(6), { own }))).toMatchObject({
      storeAhead: ahead,
      base: { version: 5 },
    })
    expect(store.view(factsOver(rowAt(5), { own })).storeAhead).toBe(false)
  })

  it("без правок бази немає, тож і випереджати нічого", () => {
    expect(draftSteps().view(factsOver(rowAt(6))).storeAhead).toBe(false)
  })

  it("правка, повернута до початкового значення, лишається правкою", () => {
    const store = draftSteps()
    const row = rowAt(5)
    edit(store, "title", "other", 5)
    edit(store, "title", row.values.title, 5)
    expect(store.view(factsOver(row))).toMatchObject({
      edited: new Set(["title"]),
      canSave: true,
    })
    expect(draftValues(store.now())).toEqual({ title: row.values.title })
  })
})

describe("переходи чернетки", () => {
  it("правка після відправлення лишається після успіху — над новою базою", () => {
    const store = draftSteps()
    edit(store, "title", "A", 5)
    edit(store, "notes", "A", 5)
    const answer = send(store)
    edit(store, "title", "B", 5)
    answer(6)
    expect(store.view(factsOver(rowAt(6)))).toMatchObject({
      values: { title: "B" },
      edited: new Set(["title"]),
      base: { version: 6 },
    })
  })

  it("успіх без пізніших правок — чиста чернетка без бази", () => {
    const store = draftSteps()
    edit(store, "title", "A", 5)
    send(store)(6)
    const row = rowAt(6)
    expect(store.view(factsOver(row))).toMatchObject({
      values: row.values,
      edited: new Set(),
      base: undefined,
    })
    // Наступна чернетка починається з версії, яку користувач бачить.
    edit(store, "title", "B", 7)
    expect(store.view(factsOver(rowAt(7))).base).toEqual({ version: 7 })
  })

  it.each<[string, DraftFacts]>([
    ["purged", factsOver(rowAt(5), { purged: true })],
    ["removed", factsOver({ key: KEY, state: "removed" })],
  ])("%s скидає чернетку: рядок, що повернувся, правок не має", (_, gone) => {
    const store = refusedDraft()
    // Хост скидає чернетку за цим станом (контролер форми).
    if (store.view(gone).state === "purged") store.apply({ type: "reset" })
    const row = rowAt(8)
    expect(store.view(factsOver(row))).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: row.values,
      base: undefined,
      fieldErrors: {},
    })
  })

  it("відповідь на спробу до скидання нової чернетки не чіпає", () => {
    const store = draftSteps()
    edit(store, "title", "old", 5)
    const answer = send(store)
    store.apply({ type: "reset" })
    const reset = store.now()
    answer(6)
    expect(store.now()).toBe(reset)
    edit(store, "title", "new", 6)
    answer(6)
    expect(store.view(factsOver(rowAt(6))).edited).toEqual(new Set(["title"]))
  })
})

// Номер порівнянний лише в межах епохи версій (#1176): база — пара.
describe("база чернетки — номер і епоха", () => {
  const E = "e".repeat(64)
  const F = "f".repeat(64)
  const editIn = (
    store: DraftSteps,
    field: string,
    versionEpoch: string | undefined,
    version = 5
  ) => edit(store, field, "mine", version, undefined, versionEpoch)
  /** The draft holds exactly this pair. */
  const expectBase = (
    store: DraftSteps,
    pair: { version: number; versionEpoch?: string }
  ) => expect(store.now().base).toStrictEqual(pair)

  it("початок правки: пара показаного рядка; наступні правки її не рухають", () => {
    const store = draftSteps()
    editIn(store, "title", E)
    editIn(store, "notes", F, 4)
    expect(store.view(factsOver(rowAt(5, undefined, E))).base).toEqual({
      version: 5,
      versionEpoch: E,
    })
    expectBase(store, {
      version: 5,
      versionEpoch: E,
    })
  })

  // Пара рухається цілою: ні новий номер зі старою епохою, ні навпаки.
  it.each<
    [
      string,
      [number | undefined, string | undefined],
      { version: number; versionEpoch?: string },
    ]
  >([
    ["інша епоха", [3, F], { version: 3, versionEpoch: F }],
    ["версія без епохи", [6, undefined], { version: 6 }],
    ["без версії", [undefined, F], { version: 5, versionEpoch: E }],
  ])("власний успіх, %s: база пізнішої правки", (_, answer, expected) => {
    const store = draftSteps()
    editIn(store, "title", E)
    const confirm = send(store)
    editIn(store, "title", E)
    confirm(...answer)
    expectBase(store, expected)
  })

  it("rebase: пара прийнятого рядка, також коли номер той самий чи епохи немає", () => {
    const store = draftSteps()
    editIn(store, "title", E)
    store.apply({ type: "rebase", base: { version: 5, versionEpoch: F } })
    expectBase(store, {
      version: 5,
      versionEpoch: F,
    })
    store.apply({ type: "rebase", base: { version: 6 } })
    expectBase(store, { version: 6 })
  })

  // Значення рядка в усіх випадках ті самі: судить лише пара.
  it.each<[string, string | undefined, number, string | undefined, boolean]>([
    ["той самий номер, інша епоха", E, 5, F, true],
    ["менший номер, інша епоха", E, 4, F, true],
    ["та сама пара", E, 5, E, false],
    ["вищий номер тієї самої епохи", E, 6, E, true],
    ["той самий номер, рядок без епохи", E, 5, undefined, false],
    ["той самий номер, база без епохи", undefined, 5, F, false],
  ])("%s: storeAhead, serverRead", (_, base, v, row, newer) => {
    const store = draftSteps()
    editIn(store, "title", base)
    const facts = (own?: DraftFacts["own"]) =>
      factsOver(rowAt(v, undefined, row), { own })
    expect(store.view(facts())).toMatchObject({
      state: "idle",
      storeAhead: newer,
    })
    expect(store.view(facts(conflict))).toMatchObject({
      state: "conflict",
      storeAhead: false,
      serverRead: newer,
    })
  })
})

const A = "00000000-0000-4000-8000-00000000000a"
const B = "00000000-0000-4000-8000-00000000000b"
const C = "00000000-0000-4000-8000-00000000000c"
const D = "00000000-0000-4000-8000-00000000000d"
const line = (key: string, qty: unknown = 1): DraftLine => ({
  key,
  values: { ref: key, qty },
})
/** The lines the user sees before any edit. */
const SHOWN = [line(A), line(B), line(C)]
const codec = invalid("qty")

const cell = (rowId: string, value: unknown, error?: CommandError) =>
  ({
    type: "cell",
    rowId,
    attribute: "qty",
    value,
    ...(error === undefined ? {} : { error }),
  }) satisfies LineEdit

const editLines = (
  store: DraftSteps,
  edit: LineEdit,
  { section = "lines", lines = SHOWN, version = 5 } = {}
) =>
  store.apply({
    type: "lines",
    section,
    edit,
    lines,
    base: { version },
  })

/** The lines of the draft as `[key, qty]`; `undefined` — the section is not edited. */
const heldLines = (store: DraftSteps, section = "lines") => {
  const { sections } = store.now()
  return Object.hasOwn(sections, section)
    ? sections[section]!.lines.map(({ key, values }) => [key, values.qty])
    : undefined
}

describe("рядки ТЧ у чернетці", () => {
  // Кожна правка над ще не зміненою ТЧ (A, B, C) і над зміненою (B = 7).
  const EDITS: [
    string,
    LineEdit,
    (readonly [string, unknown])[],
    (readonly [string, unknown])[],
  ][] = [
    [
      "клітинка",
      cell(A, 9),
      [
        [A, 9],
        [B, 1],
        [C, 1],
      ],
      [
        [A, 9],
        [B, 7],
        [C, 1],
      ],
    ],
    [
      "новий рядок",
      { type: "add", line: line(D, 4) },
      [
        [A, 1],
        [B, 1],
        [C, 1],
        [D, 4],
      ],
      [
        [A, 1],
        [B, 7],
        [C, 1],
        [D, 4],
      ],
    ],
    [
      "видалений рядок",
      { type: "remove", rowId: A },
      [
        [B, 1],
        [C, 1],
      ],
      [
        [B, 7],
        [C, 1],
      ],
    ],
    [
      "новий порядок",
      { type: "order", rowIds: [C, A, B] },
      [
        [C, 1],
        [A, 1],
        [B, 1],
      ],
      [
        [C, 1],
        [A, 1],
        [B, 7],
      ],
    ],
  ]

  describe.each(EDITS)("%s", (_, change, overShown, overEdited) => {
    it("ТЧ ще не змінена: основа — показані рядки, база — бачена версія", () => {
      const store = draftSteps()
      expect(heldLines(store)).toBeUndefined()
      editLines(store, change)
      expect(heldLines(store)).toEqual(overShown)
      expect(store.now()).toMatchObject({ base: { version: 5 }, fields: {} })
      // Спроба несе всю правку, і успіх прибирає її з базою.
      send(store)(6)
      expect(heldLines(store)).toBeUndefined()
      expect(store.now().base).toBeUndefined()
    })

    it("змінена до посилання: основа — чернетка, а не показані рядки", () => {
      const store = draftSteps()
      editLines(store, cell(B, 7))
      editLines(store, change, { version: 9 })
      expect(heldLines(store)).toEqual(overEdited)
      expect(store.now().base).toEqual({ version: 5 })
      send(store)(6)
      expect(heldLines(store)).toBeUndefined()
    })

    it("змінена після посилання: успіх лишає всю ТЧ над новою базою", () => {
      const store = draftSteps()
      editLines(store, cell(B, 7))
      const answer = send(store)
      const { sent } = store.now()
      editLines(store, change)
      expect(store.now().sections.lines!.revision).toBeGreaterThan(sent)
      answer(6)
      expect(heldLines(store)).toEqual(overEdited)
      expect(store.now().base).toEqual({ version: 6 })
    })
  })

  it.each<[string, LineEdit]>([
    ["клітинка невідомого рядка", cell(D, 9)],
    ["клітинка невідомого рядка з відмовою кодека", cell(D, "x", codec)],
    ["видалення невідомого рядка", { type: "remove", rowId: D }],
    ["новий рядок із наявним ключем", { type: "add", line: line(B, 99) }],
    ["той самий порядок", { type: "order", rowIds: [A, B, C] }],
    ["порядок лише з невідомих", { type: "order", rowIds: [D] }],
  ])("%s нічого не міняє", (_, change) => {
    const untouched = draftSteps()
    const empty = untouched.now()
    editLines(untouched, change)
    expect(untouched.now()).toBe(empty)

    const store = draftSteps()
    editLines(store, cell(B, 7))
    const before = store.now()
    editLines(store, change)
    expect(store.now()).toBe(before)
  })

  it("порядок зі старого стану рядка не губить", () => {
    const store = draftSteps()
    editLines(store, { type: "add", line: line(D) })
    // A названо двічі, невідомий рядок пропущено, B і D не названо.
    const gone = "00000000-0000-4000-8000-0000000000ff"
    editLines(store, { type: "order", rowIds: [C, gone, A, C, A] })
    expect(heldLines(store)?.map(([key]) => key)).toEqual([C, A, B, D])
  })

  it("видалено останній рядок — ТЧ змінена, і порожня", () => {
    const store = draftSteps()
    editLines(store, { type: "remove", rowId: A }, { lines: [line(A)] })
    expect(heldLines(store)).toEqual([])
    expect(store.view(factsOver(rowAt(5)))).toMatchObject({
      unsent: true,
      canCancel: true,
      sections: { lines: { lines: [] } },
    })
    // Показані рядки видаленого не повертають.
    editLines(store, cell(A, 3))
    expect(heldLines(store)).toEqual([])
  })

  it("клітинка, повернута до початкового значення, лишається правкою", () => {
    const store = draftSteps()
    editLines(store, cell(A, 1))
    expect(heldLines(store)).toEqual(SHOWN.map((l) => [l.key, l.values.qty]))
  })

  it("помилки: виправлення знімає лише свою, видалений рядок забирає свої", () => {
    const store = draftSteps()
    const errors = () => store.now().sections.lines!.errors
    const note = (rowId: string, error?: CommandError) =>
      editLines(store, { ...cell(rowId, "x", error), attribute: "note" })
    editLines(store, cell(A, "x", codec))
    note(A, codec)
    editLines(store, cell(B, "x", codec))
    expect(errors()).toEqual({
      [A]: { qty: codec, note: codec },
      [B]: { qty: codec },
    })
    editLines(store, cell(A, 2))
    expect(errors()).toEqual({ [A]: { note: codec }, [B]: { qty: codec } })
    // Інша правка рядків помилок не знімає.
    editLines(store, { type: "order", rowIds: [B] })
    editLines(store, { type: "add", line: line(D) })
    expect(errors()).toEqual({ [A]: { note: codec }, [B]: { qty: codec } })
    editLines(store, { type: "remove", rowId: B })
    expect(errors()).toEqual({ [A]: { note: codec } })
    note(A)
    expect(errors()).toEqual({})
  })

  it.each(["constructor", "__proto__"])(
    "ім'я з прототипу %s — звичайне ім'я ТЧ, рядка й реквізиту",
    (named) => {
      const store = draftSteps()
      editLines(
        store,
        { ...cell(named, "x", codec), attribute: named },
        { section: named, lines: [line(named)] }
      )
      expect(Object.keys(store.now().sections)).toEqual([named])
      expect(store.now().sections[named]).toEqual({
        lines: [{ key: named, values: { ref: named, qty: 1, [named]: "x" } }],
        errors: { [named]: { [named]: codec } },
        revision: 1,
        changed: { any: 1, cells: { [named]: { [named]: 1 } } },
        began: [line(named)],
      })
    }
  )

  it("вхідне не змінено, а його пізніша зміна чернетки не міняє", () => {
    const lines = SHOWN.map((l) => ({ ...l, values: { ...l.values } }))
    const added = { key: D, values: { ref: D, qty: 4 } }
    const rowIds = [D, C]
    const store = draftSteps()
    editLines(store, { type: "add", line: added }, { lines })
    editLines(store, { type: "order", rowIds }, { lines })
    editLines(store, cell(A, 2), { lines })
    expect(lines).toEqual(SHOWN)
    expect(added).toEqual({ key: D, values: { ref: D, qty: 4 } })
    expect(rowIds).toEqual([D, C])
    const now = [
      [D, 4],
      [C, 1],
      [A, 2],
      [B, 1],
    ]
    expect(heldLines(store)).toEqual(now)
    lines.length = 0
    rowIds.reverse()
    added.values.qty = 5
    expect(heldLines(store)).toEqual(now)
  })
})

describe("поля й ТЧ — одне правило переходів", () => {
  /** A field and a section of the same name, one of them edited after the send. */
  function sameName(later: "field" | "section") {
    const store = draftSteps()
    edit(store, "date", "2026-01-01", 5)
    editLines(store, cell(A, 7), { section: "date" })
    const answer = send(store)
    if (later === "field") edit(store, "date", "2026-02-02", 5)
    else editLines(store, cell(A, 8), { section: "date" })
    const { fields, sections, sent } = store.now()
    // Стан досягнуто: обидва є, і посилання між ними.
    expect([
      fields.date!.revision > sent,
      sections.date!.revision > sent,
    ]).toEqual([later === "field", later === "section"])
    return { store, answer }
  }

  it("однойменні поле й ТЧ підтверджуються кожне за своєю ревізією", () => {
    const field = sameName("field")
    field.answer(6)
    expect(draftValues(field.store.now())).toEqual({ date: "2026-02-02" })
    expect(heldLines(field.store, "date")).toBeUndefined()
    expect(field.store.now().base).toEqual({ version: 6 })

    const section = sameName("section")
    section.answer(6)
    expect(draftValues(section.store.now())).toEqual({})
    expect(heldLines(section.store, "date")?.[0]).toEqual([A, 8])
    expect(section.store.now().base).toEqual({ version: 6 })
  })

  it("відповідь на спробу до скидання рядків нової чернетки не чіпає", () => {
    const store = draftSteps()
    editLines(store, cell(A, 7))
    editLines(store, cell(A, 8))
    const answer = send(store)
    store.apply({ type: "reset" })
    expect(store.now().sections).toEqual({})
    editLines(store, cell(B, 9))
    const fresh = store.now()
    answer(6)
    expect(store.now()).toBe(fresh)
  })

  it("rebase рядків не прибирає; drop — лише поле, і база лишається за ТЧ", () => {
    const store = draftSteps()
    edit(store, "date", "2026-01-01", 5)
    editLines(store, cell(A, 7), { section: "date" })
    const { sections } = store.now()
    store.apply({
      type: "rebase",
      base: { version: 6 },
      drop: new Set(["date"]),
    })
    expect(store.now()).toMatchObject({ fields: {}, base: { version: 6 } })
    expect(store.now().sections).toEqual(sections)
  })

  it("друга ТЧ і поле першу не чіпають", () => {
    const store = draftSteps()
    editLines(store, cell(A, 7))
    editLines(store, { type: "remove", rowId: A }, { section: "other" })
    edit(store, "title", "mine", 5)
    expect(heldLines(store)?.[0]).toEqual([A, 7])
    expect(heldLines(store, "other")?.map(([key]) => key)).toEqual([B, C])
    expect(store.now().revision).toBe(3)
  })
})

describe("вигляд чернетки зі зміненою ТЧ", () => {
  function withLines(error?: CommandError) {
    const store = draftSteps()
    editLines(store, cell(A, 7, error))
    return store
  }

  it("ТЧ — окремо від шапки, з помилками клітинок", () => {
    const row = rowAt(5)
    const view = withLines(codec).view(factsOver(row))
    expect(view).toMatchObject({
      state: "idle",
      unsent: true,
      canCancel: true,
      base: { version: 5 },
      values: row.values,
      edited: new Set(),
      fieldErrors: {},
    })
    expect(Object.keys(view.sections)).toEqual(["lines"])
    expect(view.sections.lines).toMatchObject({
      lines: [line(A, 7), line(B), line(C)],
      errors: { [A]: { qty: codec } },
    })
  })

  it("наявний документ: зміненої ТЧ досить, щоб зберегти", () => {
    const facts = factsOver(rowAt(5))
    expect(draftSteps().view(facts).canSave).toBe(false)
    expect(withLines().view(facts).canSave).toBe(true)
    expect(withLines(codec).view(facts).canSave).toBe(false)
  })

  // Новий запис бере `codec` звідси, повз `draftView`.
  it("помилка кодека клітинки забороняє збереження, доки її не виправлено", () => {
    const store = withLines(codec)
    expect(problemsOf(store.now(), undefined, catalogEntry())).toMatchObject({
      codec: true,
      fieldErrors: {},
    })
    editLines(store, cell(A, 7))
    expect(problemsOf(store.now(), undefined, catalogEntry()).codec).toBe(false)
  })

  it("правка однойменної ТЧ відмови поля не знімає", () => {
    const store = draftSteps()
    edit(store, "title", "mine", 5)
    store.apply({ type: "sent" })
    store.apply({ type: "refused" })
    editLines(store, cell(A, 7), { section: "title" })
    expect(
      store.view(factsOver(rowAt(5), { own: failedAt("title") })).fieldErrors
    ).toEqual({ title: invalid("title") })
  })

  // Для шапки сервер дає лише `attributes`, без шляху.
  it.each<CommandError>([
    { code: "command.constraint", kind: "notNull", attributes: ["title"] },
    {
      code: "command.rejected",
      problems: [{ code: "fill.required", path: "title" }],
    },
  ])(
    "$code про поле шапки стоїть біля нього, доки поле не правлено",
    (named) => {
      const error = {
        ...named,
        object: { kind: "Catalog", name: "Task" },
      } as const
      const facts = factsOver(rowAt(5), {
        own: {
          id: "m1",
          state: "failed",
          error,
          retry: undefined,
          cancel: noop,
        },
      })
      const store = draftSteps()
      edit(store, "title", "", 5)
      store.apply({ type: "sent" })
      store.apply({ type: "refused" })
      expect(store.view(facts).fieldErrors).toEqual({ title: error })
      // Хук писав інший об'єкт: його однойменне поле — не поле цієї форми.
      expect(
        store.view({ ...facts, entry: catalogEntry({ name: "Other" }) })
      ).toMatchObject({
        fieldErrors: {},
        error,
      })
      edit(store, "title", "mine", 5)
      expect(store.view(facts)).toMatchObject({ fieldErrors: {} })
      expect(store.view(facts).error).toBeUndefined()
    }
  )

  // Друга причина може місця не мати: лише біля поля вона зникла б мовчки.
  it.each([
    ["обидві з місцем", { code: "b", path: "notes" }],
    ["друга без місця", { code: "b" }],
  ])("кілька причин: поле каже свою, картка — усі: %s", (_, second) => {
    const error = {
      code: "command.rejected",
      problems: [{ code: "a", path: "title" }, second],
    } as CommandError
    const store = draftSteps()
    edit(store, "title", "", 5)
    store.apply({ type: "sent" })
    store.apply({ type: "refused" })
    const at = (problem: object) => ({
      ...{ code: "command.rejected", problems: [problem] },
      reason: "code" in problem ? problem.code : undefined,
    })
    const [first, last] = [{ code: "a", path: "title" }, second]
    expect(problemsOf(store.now(), error, catalogEntry())).toEqual({
      fieldErrors: {
        title: at(first),
        ...("path" in last ? { notes: at(last) } : {}),
      },
      sectionErrors: {},
      codec: false,
      error,
      reasons: [
        { index: 0, refusal: at(first), place: { field: "title" } },
        {
          ...{ index: 1, refusal: at(last) },
          ...("path" in last ? { place: { field: "notes" } } : {}),
        },
      ],
      reasonsTotal: 2,
      reasonsCut: false,
    })
  })

  it("правки рядків — власна робота: відмова рядка не показана, «Повторити» немає", () => {
    const facts = factsOver(rowRefused())
    expect(draftSteps().view(facts)).toMatchObject({
      state: "failed",
      canRetry: true,
    })
    expect(withLines().view(facts)).toMatchObject({
      state: "idle",
      canRetry: false,
      canCancel: true,
    })
    // Власна відмова із `retry`: нову спробу дає лише збереження.
    expect(
      withLines().view(factsOver(rowAt(5), { own: OWN.retryable }))
    ).toMatchObject({ state: "failed", canRetry: false })
  })

  it("рядки спроби — лише для її відмови: чужа мутація рядка каже про всю ТЧ", () => {
    const refused: CommandError = {
      code: "command.rejected",
      fate: "not_applied",
      problems: [{ code: "x", path: "lines.1.qty" }],
    }
    const own = {
      id: "m1",
      state: "failed",
      error: refused,
      retry: undefined,
      cancel: noop,
    } as const
    // Власну відмову вже знято деінде, а рядок показує мутацію іншої картки.
    const settled = {
      id: "m1",
      state: "settled",
      result: { ok: false, error: refused },
    } as const
    const row: ShownRow = {
      ...rowAt(5),
      state: "failed",
      mutation: { ...own, id: "m2", action: "update", carries: true },
    }
    const placeOf = (facts: Partial<DraftFacts>) =>
      draftSteps()
        .view(factsOver(row, { ownLines: { lines: SHOWN }, ...facts }))
        .reasons.map(({ place }) => place)
    expect(placeOf({ own })).toEqual([
      { section: "lines", rowId: B, field: "qty" },
    ])
    expect(placeOf({ own: settled })).toEqual([
      { section: "lines", field: "qty" },
    ])
  })

  it("hidden не показує ТЧ і не стирає її", () => {
    const store = withLines(codec)
    const held = store.now()
    const view = store.view(factsOver({ key: KEY, state: "hidden" }))
    expect(view).toEqual({
      ...NOTHING,
      state: "hidden",
      unsent: true,
      edited: new Set(),
      canCancel: true,
      actions: {},
    })
    expect(store.now()).toBe(held)
    expect(store.view(factsOver(rowAt(5))).sections).toEqual(held.sections)
  })

  it.each<[string, DraftFacts]>([
    ["purged над живим рядком", factsOver(rowAt(5), { purged: true })],
    ["removed", factsOver({ key: KEY, state: "removed" })],
  ])("%s ТЧ не показує", (_, facts) => {
    expect(withLines(codec).view(facts)).toEqual({
      ...NOTHING,
      state: "purged",
      unsent: false,
      edited: new Set(),
      actions: {},
    })
  })
})

// Оракул — журнал самого тесту: правки, версії, які бачила людина, і відповіді
// сервера. Ні ревізій, ні поколінь він не знає, а очікування не бере ні з
// `reduceDraft`, ні з `draftView`, тож помилки модуля в них не повторює.
interface OracleEdit {
  readonly field: string
  readonly value: number
  readonly refused: boolean
  /** Версія, від якої людина знає значення поля чи на яку погодилась. */
  knows: number
  saved: boolean
}

type Own = "none" | "pending" | "failed" | "conflict" | "unknown"

const FIELDS = ["title", "notes", "status"]
const field = fc.constantFrom(...FIELDS)
const step = <T extends string, R extends object = object>(
  weight: number,
  t: T,
  rest: { [K in keyof R]: fc.Arbitrary<R[K]> } = {} as never
) => ({
  weight,
  arbitrary: fc.record({ t: fc.constant(t), ...rest }) as fc.Arbitrary<
    { t: T } & R
  >,
})
const STEP = fc.oneof(
  step<"edit", { fields: string[]; refused: boolean; stale: boolean }>(
    8,
    "edit",
    {
      fields: fc.uniqueArray(field, { minLength: 1, maxLength: 2 }),
      refused: fc.nat(7).map((n) => n === 0),
      stale: fc.nat(3).map((n) => n === 0),
    }
  ),
  step(5, "save"),
  step<"answer", { how: "ok" | "failed" | "conflict" | "unknown" }>(
    6,
    "answer",
    {
      how: fc.constantFrom("ok", "ok", "ok", "failed", "conflict", "unknown"),
    }
  ),
  step(3, "foreign"),
  step(4, "transfer"),
  step(1, "cancel"),
  step(2, "dismiss"),
  step(1, "remember"),
  step(1, "hide"),
  step(1, "purge"),
  step(1, "gap")
)
type Step = typeof STEP extends fc.Arbitrary<infer T> ? T : never

describe("властивості чернетки над випадковими послідовностями", () => {
  it(
    "правки, відмови, база й показ збігаються з журналом тесту на кожному кроці",
    async () => {
      // Скільки разів властивість дійшла до станів, заради яких вона є.
      const seen = {
        laterEdit: 0,
        foreignOverEdits: 0,
        oldGeneration: 0,
        transferred: 0,
        staleChange: 0,
        staleNewField: 0,
        hiddenEdits: 0,
        purgedEdits: 0,
        answeredInGap: 0,
        dismissed: 0,
      }

      const run = async (steps: readonly Step[]) => {
        const reader = fakeReader()
        const writer = fakeWriter()
        const form = createFormController({
          entry: catalogEntry(),
          reader,
          writer,
        })
        let notified = 0
        const listen = () => form.subscribe(() => void notified++)
        let release: (() => void) | undefined = listen()

        let version = 1
        let stamp = 0
        let hidden = false
        let edits: OracleEdit[] = []
        let base: number | undefined
        // Правка зі старого стану була в цій чернетці: точну базу тоді судить
        // лише правило безпеки нижче.
        let mixed = false
        let own: Own = "none"
        let flight:
          | { carries: OracleEdit[]; base: number; draft: OracleEdit[] }
          | undefined
        const snap = () => ({ state: form.getState(), version, blind: hidden })
        let old = snap()

        const held = () => {
          const last = new Map<string, OracleEdit>()
          for (const e of edits) last.set(e.field, e)
          return [...last.values()].filter((e) => !e.saved)
        }
        const show = () => {
          reader.show(hidden ? snapshot(HIDDEN) : snapshot(live(version)))
        }
        const clear = () => {
          edits = []
          base = undefined
          mixed = false
        }

        for (const s of steps) {
          switch (s.t) {
            case "edit": {
              const from = s.stale ? old : snap()
              const changes = s.fields.map((name) => ({
                field: name,
                value: ++stamp,
                ...(s.refused ? { error: invalid(name) } : {}),
              }))
              const before = notified
              const answers = from.state.change(changes)
              // Стан без рядка нового поля не приймає: людина нічого не бачила.
              const takes = changes.map(
                ({ field: name }) =>
                  !hidden &&
                  (!from.blind || held().some((e) => e.field === name))
              )
              expect(answers).toEqual(
                takes.map((yes) => (yes ? "ok" : "hidden"))
              )
              if (release !== undefined)
                expect(notified - before).toBe(takes.includes(true) ? 1 : 0)
              if (!takes.includes(true)) break
              if (s.stale && from.version < version) {
                seen.staleChange++
                mixed = true
              }
              for (const { field: name, value } of changes.filter(
                (_, i) => takes[i]
              )) {
                const known = held().find((e) => e.field === name)
                if (
                  known === undefined &&
                  from.version < version &&
                  held().length > 0
                )
                  seen.staleNewField++
                if (held().length === 0) base = from.version
                edits.push({
                  field: name,
                  value,
                  refused: s.refused,
                  // Поле, вже змінене в чернетці, лишає те, що людина знала.
                  knows: known?.knows ?? from.version,
                  saved: false,
                })
              }
              break
            }
            case "save": {
              const may =
                !hidden &&
                (own === "none" || own === "failed") &&
                held().length > 0 &&
                held().every((e) => !e.refused)
              const before = writer.attempts.length
              expect(form.save()).toBe(may)
              expect(writer.attempts.length - before).toBe(may ? 1 : 0)
              if (!may) break
              const sent = writer.attempts.at(-1)!
              expect(sent.values).toEqual(
                Object.fromEntries(held().map((e) => [e.field, e.value]))
              )
              own = "pending"
              flight = {
                carries: [...edits],
                base: sent.base.expectedVersion,
                draft: edits,
              }
              break
            }
            case "answer": {
              const attempt = writer.attempts.at(-1)
              if (flight === undefined || attempt === undefined) break
              const answered = flight
              flight = undefined
              if (release === undefined) seen.answeredInGap++
              const mine = answered.draft === edits
              if (!mine && held().length > 0) seen.oldGeneration++
              // Сервер пише лише над тією версією, яку несла спроба.
              const how =
                s.how === "ok" && answered.base !== version ? "conflict" : s.how
              if (how === "ok") {
                version++
                show()
                await attempt.succeed(version)
                if (!mine) break
                own = "none"
                for (const e of answered.carries) e.saved = true
                for (const e of held())
                  if (e.knows >= answered.base) e.knows = version
                if (held().length > 0) seen.laterEdit++
                if (held().length === 0) clear()
                else if (!mixed) base = version
              } else {
                await attempt.refuse(how, {
                  code:
                    how === "conflict" ? "command.conflict" : "command.busy",
                  fate: how === "unknown" ? "unknown" : "not_applied",
                })
                if (mine) own = how
              }
              break
            }
            case "foreign":
              version++
              if (held().length > 0) seen.foreignOverEdits++
              show()
              break
            case "transfer": {
              const act = form.getState().transfer
              if (own !== "conflict" || hidden) expect(act).toBeUndefined()
              if (act === undefined) break
              expect(act()).toBe(true)
              seen.transferred++
              own = "none"
              base = version
              mixed = false
              for (const e of held()) e.knows = version
              break
            }
            case "cancel": {
              const act = form.getState().cancel
              if (act === undefined) {
                expect(
                  own === "pending" || own === "unknown" || held().length === 0
                ).toBe(true)
                break
              }
              expect(act()).toBe(true)
              own = "none"
              clear()
              break
            }
            case "dismiss": {
              const act = form.getState().dismiss
              expect(act !== undefined).toBe(own === "unknown")
              if (act === undefined) break
              expect(act()).toBe(true)
              seen.dismissed++
              own = "none"
              break
            }
            case "remember":
              old = snap()
              break
            case "hide":
              hidden = !hidden
              if (hidden && held().length > 0) seen.hiddenEdits++
              show()
              break
            case "purge": {
              if (release === undefined) break
              if (held().length > 0) seen.purgedEdits++
              const before = notified
              reader.show(PURGED)
              expect(notified - before).toBeLessThanOrEqual(1)
              expect(form.getState()).toMatchObject({
                state: "purged",
                values: {},
                edited: new Set(),
                base: undefined,
              })
              own = "none"
              clear()
              hidden = false
              version++
              show()
              old = snap()
              break
            }
            case "gap":
              if (release === undefined) release = listen()
              else {
                release()
                release = undefined
              }
          }

          const now = form.getState()
          const mine = held()
          expect(now.edited).toEqual(new Set(mine.map((e) => e.field)))
          if (hidden) {
            expect(now).toMatchObject({
              state: "hidden",
              values: {},
              fieldErrors: {},
              base: undefined,
              canSave: false,
            })
            continue
          }
          expect(now.values).toEqual({
            ...SERVER,
            ...Object.fromEntries(mine.map((e) => [e.field, e.value])),
          })
          expect(Object.keys(now.fieldErrors).sort()).toEqual(
            mine
              .filter((e) => e.refused)
              .map((e) => e.field)
              .sort()
          )
          if (!mixed)
            expect(now.base).toEqual(
              base === undefined ? undefined : { version: base }
            )
          // Безпека: спроба від поточної версії — лише коли людина знає поточні
          // значення кожного поля, яке вона змінила.
          if (now.base !== undefined && now.base.version >= version)
            for (const e of mine)
              expect(e.knows).toBeGreaterThanOrEqual(version)
        }
        release?.()
      }

      await fc.assert(
        fc.asyncProperty(fc.array(STEP, { minLength: 20, maxLength: 60 }), run),
        propertyRun("ui-draft", { seed: 475, runs: 1000 })
      )
      if (searching) return
      for (const [what, count] of Object.entries(seen))
        expect(count, what).toBeGreaterThanOrEqual(10)
    },
    budgetFor(20_000, 1000)
  )
})
