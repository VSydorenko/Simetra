import fc from "fast-check"
import { describe, expect, it } from "vitest"
import type { WritableAnswer } from "simetra/data"
import type { CommandError } from "simetra/model"
import { DataError, what } from "../../../data/errors"
import type { ShownRow } from "../basis"
import { createDraftStore, type DraftFacts, type DraftStore } from "../draft"
import { createFormController } from "simetra/ui/model"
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
  store: DraftStore,
  field: string,
  value: unknown,
  version: number | undefined,
  error?: CommandError,
  versionEpoch?: string
) =>
  store.edit({
    field,
    value,
    version,
    versionEpoch,
    writable: "ok",
    error,
  })

/** Sends the draft; the returned function answers this attempt with success. */
function send(store: DraftStore) {
  const mark = store.sent()?.mark ?? {}
  return (version: number | undefined, versionEpoch?: string) =>
    store.confirmed(mark, version, versionEpoch)
}

/** A draft with an edit that the codec refused, over version 5. */
function refusedDraft() {
  const store = createDraftStore()
  edit(store, "title", "secret", 5)
  edit(store, "notes", "secret too long", 5, invalid("notes"))
  return store
}

/** What a draft that may show nothing gives, besides its state and edits. */
const NOTHING = {
  shown: undefined,
  values: {},
  base: undefined,
  fieldErrors: {},
  error: undefined,
  canSave: false,
  storeAhead: false,
  serverRead: false,
  canOverwrite: false,
  canRetry: false,
  canCancel: false,
}

describe("правка поля, яке ядро не дає писати (#1156, #1157)", () => {
  const editAs = (
    store: DraftStore,
    field: string,
    writable: WritableAnswer,
    version = 6
  ) =>
    store.edit({
      field,
      value: "mine",
      version,
      versionEpoch: undefined,
      writable,
    })
  const over = (store: DraftStore) => store.view(factsOver(rowAt(6)))

  it.each<WritableAnswer>([
    "stale-field",
    "stale-row",
    "stale-client",
    "removed",
    "hidden",
    "needs-refresh",
    "section-incomplete",
  ])("%s: правку не прийнято, причину повернуто, сховище мовчить", (reason) => {
    const store = createDraftStore()
    const before = store.getState()
    let calls = 0
    store.subscribe(() => void calls++)
    expect(editAs(store, "notes", reason)).toBe(reason)
    expect(store.getState()).toBe(before)
    expect(calls).toBe(0)
    expect(editAs(store, "notes", "ok")).toBe("ok")
    expect(over(store)).toMatchObject({
      edited: new Set(["notes"]),
      base: { version: 6 },
    })
  })

  it.each([5, 6])(
    "інше поле в чернетці з базою %i винятку не дає",
    (version) => {
      const store = createDraftStore()
      edit(store, "title", "mine", version)
      expect(editAs(store, "notes", "stale-field")).toBe("stale-field")
      expect(over(store)).toMatchObject({
        edited: new Set(["title"]),
        base: { version: version },
      })
    }
  )

  it("поле, яке чернетка вже тримає, приймається над старою базою", () => {
    const store = createDraftStore()
    edit(store, "notes", "first", 5)
    expect(editAs(store, "notes", "stale-field")).toBe("ok")
    expect(over(store)).toMatchObject({
      values: { notes: "mine" },
      base: { version: 5 },
    })
  })
})

describe("вигляд чернетки — єдина перевірка показу", () => {
  it("контроль: над показаним рядком вигляд дає правки, базу й обидві відмови", () => {
    const row = rowAt(5)
    const store = refusedDraft()
    // Відмову сервера дає лише послана спроба.
    store.sent()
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
    const store = createDraftStore()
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
    state: "failed",
    error: invalid("title"),
    retry: () => undefined,
    cancel: noop,
  },
})

function edited(version = 5) {
  const store = createDraftStore()
  edit(store, "title", "mine", version)
  return store
}

describe("один запис чернетки", () => {
  it("без спроби й правок — відмова рядка з діями ядра", () => {
    const row = rowRefused()
    expect(createDraftStore().view(factsOver(row))).toMatchObject({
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
    expect(createDraftStore().view(facts(OWN.pending)).state).toBe("saving")
    expect(edited().view(facts(OWN.over)).state).toBe("idle")
    expect(createDraftStore().view(facts(OWN.over))).toMatchObject({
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
      expect(store.sent()?.write).toEqual({
        values: { title: "mine" },
        expectedVersion: 5,
      })
      edit(store, "title", "too long", 5, invalid("title"))
      expect(store.view(factsOver(rowAt(5), { own })).canSave).toBe(false)
    }
  )

  it("«Повторити» — лише без правок і коли ядро дає retry; охорони запису не питає", () => {
    const over = (own: DraftFacts["own"]) =>
      createDraftStore().view(factsOver(rowAt(5), { own, editable: false }))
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
    expect(createDraftStore().view(factsOver(rowAt(5))).canCancel).toBe(false)
  })

  it("conflict: «Перезаписати» — лише з правками й перечитаним рядком", () => {
    const over = (store: DraftStore, version: number) => {
      const { state, serverRead, canOverwrite } = store.view(
        factsOver(rowAt(version), { own: conflict })
      )
      return { state, serverRead, canOverwrite }
    }
    expect(over(edited(), 5)).toEqual({
      state: "conflict",
      serverRead: false,
      canOverwrite: false,
    })
    expect(over(edited(), 6)).toEqual({
      state: "conflict",
      serverRead: true,
      canOverwrite: true,
    })
    // Без правок чекати нічого й перезаписувати нічого.
    expect(over(createDraftStore(), 5)).toEqual({
      state: "conflict",
      serverRead: true,
      canOverwrite: false,
    })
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
    expect(createDraftStore().view(factsOver(rowAt(6))).storeAhead).toBe(false)
  })

  it("правка, повернута до початкового значення, лишається правкою", () => {
    const store = createDraftStore()
    const row = rowAt(5)
    edit(store, "title", "other", 5)
    edit(store, "title", row.values.title, 5)
    expect(store.view(factsOver(row))).toMatchObject({
      edited: new Set(["title"]),
      canSave: true,
    })
    expect(store.sent()?.write.values).toEqual({ title: row.values.title })
  })
})

describe("переходи чернетки", () => {
  it("правка після відправлення лишається після успіху — над новою базою", () => {
    const store = createDraftStore()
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
    const store = createDraftStore()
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
    // Хост скидає чернетку за цим станом (`useCardDraft`).
    if (store.view(gone).state === "purged") store.reset()
    const row = rowAt(8)
    expect(store.view(factsOver(row))).toMatchObject({
      state: "idle",
      edited: new Set(),
      values: row.values,
      base: undefined,
      fieldErrors: {},
    })
  })

  it("мітка спроби стану чернетки не показує, а чужа мітка нічого не міняє", () => {
    const store = edited()
    const { mark } = store.sent()!
    expect(Reflect.ownKeys(mark)).toEqual([])
    const other = edited()
    const foreign = other.sent()!.mark
    const before = store.getState()
    store.confirmed(foreign, 6, undefined)
    expect(store.getState()).toBe(before)
    store.confirmed(mark, 6, undefined)
    expect(store.view(factsOver(rowAt(6))).edited).toEqual(new Set())
  })

  it("знімок сховища стабільний, а слухач чує лише зміну", () => {
    const store = createDraftStore()
    edit(store, "title", "old", 5)
    const answer = send(store)
    store.reset()
    let calls = 0
    const unsubscribe = store.subscribe(() => calls++)
    const before = store.getState()
    answer(6)
    expect(store.getState()).toBe(before)
    expect(calls).toBe(0)
    edit(store, "title", "new", 6)
    expect(calls).toBe(1)
    unsubscribe()
    edit(store, "title", "newer", 6)
    expect(calls).toBe(1)
  })
})

// Номер порівнянний лише в межах епохи версій (#1176): база — пара.
describe("база чернетки — номер і епоха", () => {
  const E = "e".repeat(64)
  const F = "f".repeat(64)
  const editIn = (
    store: DraftStore,
    field: string,
    versionEpoch: string | undefined,
    version = 5
  ) => edit(store, field, "mine", version, undefined, versionEpoch)
  /** The draft gives the writer exactly this pair. */
  const expectSent = (
    store: DraftStore,
    pair: { expectedVersion: number; versionEpoch?: string }
  ) =>
    expect(store.sent()?.write).toStrictEqual({
      values: expect.anything() as unknown,
      ...pair,
    })

  it("початок правки: пара показаного рядка; наступні правки її не рухають", () => {
    const store = createDraftStore()
    editIn(store, "title", E)
    editIn(store, "notes", F, 4)
    expect(store.view(factsOver(rowAt(5, undefined, E))).base).toEqual({
      version: 5,
      versionEpoch: E,
    })
    expectSent(store, {
      expectedVersion: 5,
      versionEpoch: E,
    })
  })

  // Пара рухається цілою: ні новий номер зі старою епохою, ні навпаки.
  it.each<
    [
      string,
      [number | undefined, string | undefined],
      { expectedVersion: number; versionEpoch?: string },
    ]
  >([
    ["інша епоха", [3, F], { expectedVersion: 3, versionEpoch: F }],
    ["версія без епохи", [6, undefined], { expectedVersion: 6 }],
    ["без версії", [undefined, F], { expectedVersion: 5, versionEpoch: E }],
  ])("власний успіх, %s: база пізнішої правки", (_, answer, expected) => {
    const store = createDraftStore()
    editIn(store, "title", E)
    const confirm = send(store)
    editIn(store, "title", E)
    confirm(...answer)
    expectSent(store, expected)
  })

  it("rebase: пара прийнятого рядка, також коли номер той самий чи епохи немає", () => {
    const store = createDraftStore()
    editIn(store, "title", E)
    store.rebase({ version: 5, versionEpoch: F })
    expectSent(store, {
      expectedVersion: 5,
      versionEpoch: F,
    })
    store.rebase({ version: 6, versionEpoch: undefined })
    expectSent(store, { expectedVersion: 6 })
  })

  // Значення рядка в усіх випадках ті самі: судить лише пара.
  it.each<[string, string | undefined, number, string | undefined, boolean]>([
    ["той самий номер, інша епоха", E, 5, F, true],
    ["менший номер, інша епоха", E, 4, F, true],
    ["та сама пара", E, 5, E, false],
    ["вищий номер тієї самої епохи", E, 6, E, true],
    ["той самий номер, рядок без епохи", E, 5, undefined, false],
    ["той самий номер, база без епохи", undefined, 5, F, false],
  ])(
    "%s: storeAhead, serverRead і «Перезаписати»",
    (_, base, v, row, newer) => {
      const store = createDraftStore()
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
        canOverwrite: newer,
      })
    }
  )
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
        const form = createFormController({ reader, writer })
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
