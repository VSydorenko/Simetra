import fc from "fast-check"
import { describe, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import {
  createDraftStore,
  draftValues,
  draftView,
  type DraftFacts,
  type DraftStore,
  type ShownRow,
} from "simetra/ui/model"

// Правила чернетки без React і без рантайму: рядок і стан мутації — літерали.
// Проводку до журналу й DOM тримають тести картки.

const KEY = "00000000-0000-4000-8000-000000000001"

const rowAt = (version: number, values = { title: "server" }): ShownRow => ({
  key: KEY,
  state: "synced",
  stale: false,
  version,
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
  error?: CommandError
) => store.dispatch({ type: "edit", field, value, version, error })

/** Sends the draft; the returned function answers this attempt with success. */
function send(store: DraftStore) {
  store.dispatch({ type: "sent" })
  const { generation, sent } = store.getState()
  return (version: number | undefined) =>
    store.dispatch({ type: "confirmed", generation, sent, version })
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
  serverRead: false,
  canOverwrite: false,
  offersRetry: false,
  canRetry: false,
}

describe("вигляд чернетки — єдина перевірка показу", () => {
  it("контроль: над показаним рядком вигляд дає правки, базу й обидві відмови", () => {
    const row = rowAt(5)
    expect(
      draftView(
        refusedDraft().getState(),
        factsOver(row, { own: failedAt("title") })
      )
    ).toMatchObject({
      state: "failed",
      dirty: true,
      shown: row,
      values: { title: "secret", notes: "secret too long" },
      base: 5,
      fieldErrors: { title: invalid("title"), notes: invalid("notes") },
      error: invalid("title"),
    })
  })

  it("hidden — чернетка жива, а вигляд порожній", () => {
    const store = refusedDraft()
    const view = draftView(
      store.getState(),
      factsOver({ key: KEY, state: "hidden" }, { own: failedAt("title") })
    )
    expect(view).toEqual({
      ...NOTHING,
      state: "hidden",
      dirty: true,
      edited: new Set(["title", "notes"]),
    })
    // Рядок знову видно — правки, база й відмова кодека на місці.
    expect(draftView(store.getState(), factsOver(rowAt(5)))).toMatchObject({
      values: { title: "secret", notes: "secret too long" },
      base: 5,
      fieldErrors: { notes: invalid("notes") },
    })
  })

  it.each<[string, DraftFacts]>([
    [
      "removed",
      factsOver({ key: KEY, state: "removed" }, { own: failedAt("title") }),
    ],
    [
      "purged над живим рядком",
      factsOver(rowAt(5), { purged: true, own: failedAt("title") }),
    ],
  ])("%s — вигляд порожній і без правок ще до скидання", (_, facts) => {
    expect(draftView(refusedDraft().getState(), facts)).toEqual({
      ...NOTHING,
      state: "purged",
      dirty: false,
      edited: new Set(),
    })
  })

  // Рядка ще немає, а мутація вже дала `conflict`: серверного значення немає.
  it("conflict без рядка — серверне не прочитане", () => {
    const store = createDraftStore()
    edit(store, "title", "mine", 5)
    expect(
      draftView(store.getState(), factsOver(undefined, { own: conflict }))
    ).toEqual({
      ...NOTHING,
      state: "conflict",
      dirty: true,
      edited: new Set(["title"]),
    })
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
    expect(draftValues(store.getState())).toEqual({ title: "B" })
    expect(store.getState().base).toBe(6)
  })

  it("успіх без пізніших правок — чиста чернетка без бази", () => {
    const store = createDraftStore()
    edit(store, "title", "A", 5)
    send(store)(6)
    expect(draftValues(store.getState())).toEqual({})
    expect(store.getState().base).toBeUndefined()
    // Наступна чернетка починається з версії, яку користувач бачить.
    edit(store, "title", "B", 7)
    expect(store.getState().base).toBe(7)
  })

  it.each<[string, DraftFacts]>([
    ["purged", factsOver(rowAt(5), { purged: true })],
    ["removed", factsOver({ key: KEY, state: "removed" })],
  ])("%s скидає чернетку: рядок, що повернувся, правок не має", (_, gone) => {
    const store = refusedDraft()
    // Хост скидає чернетку за цим станом (`useCardDraft`).
    if (draftView(store.getState(), gone).state === "purged")
      store.dispatch({ type: "reset" })
    const row = rowAt(8)
    expect(draftView(store.getState(), factsOver(row))).toMatchObject({
      state: "idle",
      dirty: false,
      values: row.values,
      base: undefined,
      fieldErrors: {},
    })
  })

  it("знімок сховища стабільний, а слухач чує лише зміну", () => {
    const store = createDraftStore()
    edit(store, "title", "old", 5)
    const answer = send(store)
    store.dispatch({ type: "reset" })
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
  it("правки, відмови й база збігаються з журналом правок на кожному кроці", () => {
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
            const newest = oracle.edits.filter((e) => e.field === field).at(-1)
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
            const { generation, sent } = store.getState()
            attempt(last.carries, (v) =>
              store.dispatch({
                type: "confirmed",
                generation,
                sent,
                version: v,
              })
            )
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
            store.dispatch({ type: "rebase", version })
            oracle.base = version
            rebased = true
            attempt([...oracle.edits], send(store))
            break
          case "reset":
            store.dispatch({ type: "reset" })
            oracle = { edits: [], base: undefined }
            rebased = false
        }

        const expected = [...held().values()]
        const row = rowAt(version)
        const view = draftView(store.getState(), factsOver(row))
        expect({
          values: view.values,
          edited: view.edited,
          refused: Object.keys(view.fieldErrors).sort(),
          base: view.base,
          canSave: view.canSave,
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
          base: oracle.base,
          canSave: expected.length > 0 && expected.every((e) => !e.refused),
        })
      }
    }

    fc.assert(
      fc.property(fc.array(STEP, { minLength: 20, maxLength: 60 }), run),
      {
        seed: 475,
        numRuns: 1000,
      }
    )
    for (const [what, count] of Object.entries(seen))
      expect(count, what).toBeGreaterThanOrEqual(10)
  })
})
