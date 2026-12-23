import fc from "fast-check"
import { describe, expect, it } from "vitest"
import type { WritableAnswer } from "simetra/data"
import type { CommandError } from "simetra/model"
import { DataError, what } from "../../../data/errors"
import {
  createDraftStore,
  type DraftFacts,
  type DraftStore,
  type ShownRow,
} from "../draft"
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

const noop = () => {}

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
  store.sent()
  const attempt = store.attempt()
  return (version: number | undefined, versionEpoch?: string) =>
    store.confirmed(attempt, version, versionEpoch)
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
    expect(
      refusedDraft().view(factsOver(row, { own: failedAt("title") }))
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
      expect(store.sent()).toEqual({
        values: { title: "mine" },
        expectedVersion: 5,
      })
      edit(store, "title", "too long", 5, invalid("title"))
      expect(store.view(factsOver(rowAt(5), { own })).canSave).toBe(false)
    }
  )

  it("«Повторити» — лише коли ядро дає retry, і охорони запису не питає", () => {
    const over = (own: DraftFacts["own"]) =>
      edited().view(factsOver(rowAt(5), { own, editable: false }))
    expect(over(OWN.failed)).toMatchObject({ state: "failed", canRetry: false })
    expect(over(OWN.retryable)).toMatchObject({
      canRetry: true,
      canSave: false,
    })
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
    expect(store.sent()?.values).toEqual({ title: row.values.title })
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
    store.sent()
    const attempt = store.attempt()
    expect(Reflect.ownKeys(attempt)).toEqual([])
    const other = edited()
    other.sent()
    const before = store.getState()
    store.confirmed(other.attempt(), 6, undefined)
    expect(store.getState()).toBe(before)
    store.confirmed(attempt, 6, undefined)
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
    expect(store.sent()).toStrictEqual({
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

// Оракул — журнал правок: кожна правка пам'ятає лише, чи її збережено. Ні
// ревізій, ні поколінь він не знає, тож помилки модуля в них не повторює.
interface OracleEdit {
  readonly field: string
  readonly value: number
  readonly refused: boolean
  saved: boolean
}
interface OracleDraft {
  edits: OracleEdit[]
  base: number | undefined
}
interface Attempt {
  readonly of: OracleDraft
  readonly carries: readonly OracleEdit[]
  readonly answer: (version: number | undefined) => void
}

const FIELDS = ["title", "notes", "status"]
const STEP = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constant("edit" as const),
      field: fc.constantFrom(...FIELDS),
      refused: fc.nat(7).map((n) => n === 0),
    }),
  },
  { weight: 4, arbitrary: fc.record({ t: fc.constant("send" as const) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("resend" as const) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("answer" as const),
      which: fc.nat(3),
      carriesRow: fc.nat(4).map((n) => n > 0),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("foreign" as const) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("rebase" as const) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("reset" as const) }) }
)
type Step = typeof STEP extends fc.Arbitrary<infer T> ? T : never

describe("властивості чернетки над випадковими послідовностями", () => {
  it(
    "правки, відмови й база збігаються з журналом правок на кожному кроці",
    () => {
      const seen = {
        laterEdit: 0,
        foreignOverEdits: 0,
        oldGeneration: 0,
        foreignAfterRebase: 0,
      }

      const run = (steps: readonly Step[]) => {
        const store = createDraftStore()
        let version = 1
        let stamp = 0
        let rebased = false
        let oracle: OracleDraft = { edits: [], base: undefined }
        let attempts: Attempt[] = []
        let last: Attempt | undefined

        const held = () =>
          new Map(
            FIELDS.flatMap((field) => {
              const newest = oracle.edits
                .filter((e) => e.field === field)
                .at(-1)
              return newest === undefined || newest.saved
                ? []
                : [[field, newest] as const]
            })
          )
        const attempt = (
          carries: readonly OracleEdit[],
          answer: Attempt["answer"]
        ) => {
          last = { of: oracle, carries, answer }
          attempts.push(last)
        }

        for (const step of steps) {
          const writable =
            held().size > 0 && [...held().values()].every((e) => !e.refused)
          switch (step.t) {
            case "edit": {
              const { field, refused } = step
              const value = ++stamp
              edit(
                store,
                field,
                value,
                version,
                refused ? invalid(field) : undefined
              )
              oracle.base ??= version
              oracle.edits.push({ field, value, refused, saved: false })
              break
            }
            case "send":
              if (writable) attempt([...oracle.edits], send(store))
              break
            case "resend": {
              // «Повторити» журналу: нова спроба зі старими правками.
              if (last === undefined || last.of !== oracle) break
              const mark = store.attempt()
              attempt(last.carries, (v) => store.confirmed(mark, v, undefined))
              break
            }
            case "answer": {
              const answered = attempts[step.which]
              if (answered === undefined) break
              attempts = attempts.filter((a) => a !== answered)
              version++
              const result = step.carriesRow ? version : undefined
              const live = held()
              if (answered.of !== oracle) {
                if (
                  live.size > 0 &&
                  oracle.edits.length <= answered.carries.length
                )
                  seen.oldGeneration++
              } else {
                for (const e of answered.carries) e.saved = true
                rebased = false
                if (held().size > 0) seen.laterEdit++
                oracle.base =
                  held().size === 0 ? undefined : (result ?? oracle.base)
              }
              answered.answer(result)
              break
            }
            case "foreign":
              version++
              if (held().size > 0) {
                seen.foreignOverEdits++
                if (rebased) seen.foreignAfterRebase++
              }
              break
            case "rebase":
              // «Перезаписати»: нова база й одразу нова спроба.
              if (!writable) break
              store.rebase({ version, versionEpoch: undefined })
              oracle.base = version
              rebased = true
              attempt([...oracle.edits], send(store))
              break
            case "reset":
              store.reset()
              oracle = { edits: [], base: undefined }
              rebased = false
          }

          const expected = [...held().values()]
          const row = rowAt(version)
          const view = store.view(factsOver(row))
          expect({
            values: view.values,
            edited: view.edited,
            refused: Object.keys(view.fieldErrors).sort(),
            base: view.base,
            canSave: view.canSave,
            canCancel: view.canCancel,
            storeAhead: view.storeAhead,
          }).toEqual({
            values: {
              ...row.values,
              ...Object.fromEntries(expected.map((e) => [e.field, e.value])),
            },
            edited: new Set(expected.map((e) => e.field)),
            refused: expected
              .filter((e) => e.refused)
              .map((e) => e.field)
              .sort(),
            base:
              oracle.base === undefined ? undefined : { version: oracle.base },
            canSave: expected.length > 0 && expected.every((e) => !e.refused),
            canCancel: expected.length > 0,
            storeAhead: oracle.base !== undefined && version > oracle.base,
          })
        }
      }

      fc.assert(
        fc.property(fc.array(STEP, { minLength: 20, maxLength: 60 }), run),
        propertyRun("ui-draft", { seed: 475, runs: 1000 })
      )
      if (searching) return
      for (const [what, count] of Object.entries(seen))
        expect(count, what).toBeGreaterThanOrEqual(10)
    },
    budgetFor(20_000, 1000)
  )
})
