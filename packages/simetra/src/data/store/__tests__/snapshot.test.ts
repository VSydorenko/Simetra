import { describe, expect, it } from "vitest"
import {
  equalValue,
  NO_FIELD_MUTATIONS,
  computeRowView,
  createRowViews,
  withRefs,
} from "../snapshot"
import type { FieldMutation, RowMutation, RowView } from "../types"
import { gapMarked } from "./core-support"
import { harness, K1, K2, row } from "./store-support"

const EA = "a".repeat(64)
const EB = "b".repeat(64)

const put = (h: ReturnType<typeof harness>, versionEpoch: string | null) =>
  h.write((s) =>
    h.store.put(
      s,
      { ...row(K1, 1, { notes: "n" }), versionEpoch },
      h.now(),
      true
    )
  )

describe("computeRowView staleFields", () => {
  it("a lazy field read in the epoch of the row is not stale", () => {
    const h = harness()
    put(h, EA)
    const view = computeRowView(K1, h.store.get(K1)!, ["notes"], undefined)
    expect(view).toMatchObject({ staleFields: [] })
  })

  it("a lazy field of an old epoch is stale although its version is not lower", () => {
    const h = harness()
    put(h, EA)
    h.write((s) =>
      h.store.put(s, { ...row(K1, 1), versionEpoch: EB }, h.now(), false)
    )
    const view = computeRowView(K1, h.store.get(K1)!, ["notes"], undefined)
    expect(view).toMatchObject({ version: 1, staleFields: ["notes"] })
  })

  it("a null epoch compares by version as usual", () => {
    const h = harness()
    put(h, null)
    const view = computeRowView(K1, h.store.get(K1)!, ["notes"], undefined)
    expect(view).toMatchObject({ staleFields: [] })
  })
})

/*
 * Відновлення бази: той самий ключ, номер і значення, але інша епоха версій.
 * Старий вигляд лишив би хосту базу, якої на сервері вже немає.
 */
describe("the version epoch of a row view", () => {
  // Епоху міняє сам запис сховища, без позначки `stale`: інакше новий вигляд
  // дала б позначка, а не епоха.
  const entry = (versionEpoch: string | null) => {
    const h = harness()
    put(h, versionEpoch)
    return h.store.get(K1)!
  }

  it("the same values and number in another epoch give a new view, sharing the values", () => {
    const first = computeRowView(K1, entry(EA), [], undefined)
    const next = computeRowView(K1, entry(EB), [], first)
    expect(first).toMatchObject({ version: 1, versionEpoch: EA })
    expect(next).toMatchObject({
      version: 1,
      versionEpoch: EB,
      state: "synced",
      stale: false,
    })
    expect((next as { values: unknown }).values).toBe(
      (first as { values: unknown }).values
    )
    expect(computeRowView(K1, entry(EB), [], next)).toBe(next)
  })

  it("a view with refs follows the epoch of its row too", () => {
    const refs = { owner: null }
    const base = computeRowView(K1, entry(EA), [], undefined)
    const first = withRefs(base, refs, undefined)
    expect(withRefs(base, refs, first)).toBe(first)
    const restored = computeRowView(K1, entry(EB), [], base)
    const next = withRefs(restored, refs, first)
    expect(next).toMatchObject({ version: 1, versionEpoch: EB, refs })
  })

  it("a row without an epoch has no field and stays shared", () => {
    const view = computeRowView(K1, entry(null), [], undefined)
    expect(view).not.toHaveProperty("versionEpoch")
    expect(computeRowView(K1, entry(null), [], view)).toBe(view)
  })
})

describe("computeRowView with an own mutation", () => {
  const pending: RowMutation = Object.freeze({ id: "m1", state: "pending" })
  const failed: RowMutation = Object.freeze({
    id: "m1",
    state: "failed" as const,
    action: "update" as const,
    carries: true,
    error: { code: "command.busy" as const },
    cancel: () => true,
  })

  const stored = () => {
    const h = harness()
    put(h, EA)
    return h
  }

  it("takes the state of the mutation and keeps the confirmed values", () => {
    const h = stored()
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined, pending)
    expect(view).toMatchObject({
      state: "pending",
      version: 1,
      values: { title: "t1" },
      mutation: pending,
    })
  })

  it("a mutation state outranks stale", () => {
    const h = stored()
    h.write((s) => h.store.markStale(s, [K1], 5))
    const e = h.store.get(K1)!
    expect(computeRowView(K1, e, [], undefined).state).toBe("stale")
    expect(computeRowView(K1, e, [], undefined, failed).state).toBe("failed")
  })

  it("an epoch mark under failed or conflict shows stale; a read proving the current epoch clears it", () => {
    const conflict: RowMutation = Object.freeze({
      id: "m1",
      state: "conflict" as const,
      error: { code: "command.conflict" as const },
      cancel: () => true,
    })
    const h = harness()
    const accept = (epoch: string) =>
      h.write(() => h.session.acceptEpoch(epoch, h.now()))
    accept(EA)
    put(h, EA)
    accept(EB)
    // Лише епохова половина: нижньої межі версії немає.
    expect(h.store.get(K1)!.stale).toEqual({ epoch: true })
    for (const mutation of [failed, conflict])
      expect(
        computeRowView(K1, h.store.get(K1)!, [], undefined, mutation)
      ).toMatchObject({ state: mutation.state, stale: true })
    h.write((s) =>
      h.store.put(s, { ...row(K1, 1), versionEpoch: EB }, h.now(), false)
    )
    for (const mutation of [failed, conflict]) {
      const view = computeRowView(K1, h.store.get(K1)!, [], undefined, mutation)
      expect(view).toMatchObject({ state: mutation.state, stale: false })
    }
  })

  it("a gap mark under failed is not shown as stale; a read after the join lifts it", () => {
    const h = stored()
    h.session.epochs.hold("c1")
    h.write((s) => h.store.markDisconnected(s, () => "c1"))
    expect(gapMarked(h.store.get(K1))).toBe(true)
    expect(
      computeRowView(K1, h.store.get(K1)!, [], undefined, failed)
    ).toMatchObject({ state: "failed", stale: false })
    h.session.epochs.join("c1")
    h.write((s) => h.store.put(s, h.store.get(K1)!.row!, h.now(), false))
    expect(gapMarked(h.store.get(K1))).toBe(false)
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined, failed)
    expect(view).toMatchObject({ state: "failed", stale: false })
  })

  it("a minimal version mark under failed shows stale; a read started after it lifts it", () => {
    const h = stored()
    h.write((s) => h.store.markStale(s, [K1], 5))
    expect(
      computeRowView(K1, h.store.get(K1)!, [], undefined, failed)
    ).toMatchObject({ state: "failed", stale: true })
    h.write((s) =>
      h.store.put(s, { ...row(K1, 5), versionEpoch: EA }, h.now(), false)
    )
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined, failed)
    expect(view).toMatchObject({ state: "failed", version: 5, stale: false })
  })

  it("a hide-only mark is the variant hidden: no values, no facts of the row", () => {
    const h = stored()
    h.write((s) => h.store.hideKeys(s, [K1]))
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined)
    expect(view).toEqual({ key: K1, state: "hidden" })
    expect(Object.isFrozen(view)).toBe(true)
  })

  it("hidden outranks the mutation state, and the view keeps the mutation", () => {
    const h = stored()
    h.write((s) => h.store.hideKeys(s, [K1]))
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined, failed)
    expect(view).toEqual({ key: K1, state: "hidden", mutation: failed })
  })

  it("a removed row carries the mutation", () => {
    const h = stored()
    h.write((s) => h.store.remove(s, K1, h.now()))
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined, failed)
    expect(view).toEqual({ key: K1, state: "removed", mutation: failed })
    expect(computeRowView(K1, h.store.get(K1)!, [], view, failed)).toBe(view)
    expect(computeRowView(K1, h.store.get(K1)!, [], view)).toEqual({
      key: K1,
      state: "removed",
    })
  })

  it("shares the previous view only while the mutation is the same object", () => {
    const h = stored()
    const e = h.store.get(K1)!
    const first = computeRowView(K1, e, [], undefined, pending)
    expect(computeRowView(K1, e, [], first, pending)).toBe(first)
    const next = computeRowView(K1, e, [], first, failed)
    expect(next).not.toBe(first)
    expect(next).toMatchObject({ state: "failed", mutation: failed })
    // Зняття мутації — новий вигляд без поля `mutation`.
    const settled = computeRowView(K1, e, [], next)
    expect(settled.state).toBe("synced")
    expect("mutation" in settled).toBe(false)
    // Значення ті самі: посилка значень спільна.
    expect(settled).toMatchObject({ values: { title: "t1" } })
    expect((settled as { values: unknown }).values).toBe(
      (next as { values: unknown }).values
    )
  })
})

/*
 * Позначка «вигляд застарів» без ревізії: зміна проєкції (черга
 * ключа) дає новий вигляд у тому ж `commit`, а ревізія, яку `subsets.ts`
 * читає як зміну шапки, лишається.
 */
describe("createRowViews invalidate", () => {
  const OBJECT = "catalog.task"
  const stored = () => {
    const h = harness()
    put(h, EA)
    return h
  }

  it("recomputes the cached view and marks the key dirty, the revision stays", () => {
    const h = stored()
    const own: { mutation?: RowMutation } = {}
    const views = createRowViews(() =>
      own.mutation === undefined
        ? undefined
        : { policy: "await", view: own.mutation, fields: NO_FIELD_MUTATIONS }
    )
    views.touch(OBJECT, K1)
    const revision = views.revision(OBJECT, K1)
    views.settle(() => true)
    const first = views.get(OBJECT, K1, h.store.get(K1), [])!
    const mutation: RowMutation = Object.freeze({ id: "m1", state: "pending" })
    own.mutation = mutation
    // Без позначки — той самий кешований вигляд.
    expect(views.get(OBJECT, K1, h.store.get(K1), [])).toBe(first)
    views.invalidate(OBJECT, K1)
    expect(views.dirty().get(OBJECT)?.has(K1)).toBe(true)
    const next = views.get(OBJECT, K1, h.store.get(K1), [])!
    expect(next).not.toBe(first)
    expect(next).toMatchObject({ state: "pending", mutation })
    expect(views.revision(OBJECT, K1)).toBe(revision)
    // Позначка — одна: наступне читання знову з кешу.
    expect(views.get(OBJECT, K1, h.store.get(K1), [])).toBe(next)
    views.settle(() => true)
    expect(views.dirty().size).toBe(0)
  })

  it("a key without an entry drops the mark with its view", () => {
    const h = stored()
    const views = createRowViews()
    views.invalidate(OBJECT, K1)
    views.settle(() => false)
    expect([...views.ids()]).toEqual([])
    expect(views.get(OBJECT, K1, h.store.get(K1), [])).toMatchObject({
      state: "synced",
    })
  })
})

/*
 * Варіант `RowView` за пріоритетом `removed` > `hidden` >
 * `conflict` > `failed` > `unknown` > `pending` > `stale` > `synced`; поля
 * кожного варіанта — рівно ті, що в таблиці.
 */
describe("computeRowView: the variant by the priority", () => {
  const error = { code: "command.busy" } as const
  const mutations = {
    conflict: Object.freeze({
      id: "m1",
      state: "conflict" as const,
      error,
      cancel: () => true,
      overwrite: undefined,
    }),
    failed: Object.freeze({
      id: "m1",
      state: "failed" as const,
      action: "update" as const,
      carries: true,
      error,
      retry: undefined,
      cancel: () => true,
    }),
    unknown: Object.freeze({
      id: "m1",
      state: "unknown" as const,
      error,
      dismiss: () => true,
    }),
    pending: Object.freeze({ id: "m1", state: "pending" as const }),
  }
  const LIVE = [
    "fields",
    "key",
    "staleFields",
    "state",
    "stale",
    "values",
    "version",
    "versionEpoch",
  ]

  const stored = () => {
    const h = harness()
    put(h, EA)
    return h
  }
  const viewOf = (h: ReturnType<typeof harness>, mutation?: RowMutation) =>
    computeRowView(K1, h.store.get(K1)!, [], undefined, mutation)

  it("removed outranks hidden", () => {
    const h = stored()
    h.write((s) => h.store.hideKeys(s, [K1]))
    h.write((s) => h.store.remove(s, K1, h.now()))
    expect(h.store.get(K1)!.stale.hidden).toBeDefined()
    expect(viewOf(h, mutations.conflict)).toEqual({
      key: K1,
      state: "removed",
      mutation: mutations.conflict,
    })
  })

  it.each(Object.keys(mutations) as (keyof typeof mutations)[])(
    "hidden outranks %s and an outdated mark: key, state and mutation only",
    (state) => {
      const h = stored()
      h.write((s) => h.store.markStale(s, [K1], 5))
      h.write((s) => h.store.hideKeys(s, [K1]))
      const view = viewOf(h, mutations[state])
      expect(view).toEqual({
        key: K1,
        state: "hidden",
        mutation: mutations[state],
      })
    }
  )

  it.each(Object.keys(mutations) as (keyof typeof mutations)[])(
    "%s outranks stale: the row shows the mutation, values and the stale fact",
    (state) => {
      const h = stored()
      h.write((s) => h.store.markStale(s, [K1], 5))
      const view = viewOf(h, mutations[state])
      expect(view).toMatchObject({
        key: K1,
        state,
        version: 1,
        values: { title: "t1" },
        stale: true,
        staleFields: [],
        fields: NO_FIELD_MUTATIONS,
        mutation: mutations[state],
      })
      expect(Object.keys(view).sort()).toEqual([...LIVE, "mutation"].sort())
    }
  )

  it("stale outranks synced: an outdated row without a mutation", () => {
    const h = stored()
    h.write((s) => h.store.markStale(s, [K1], 5))
    const view = viewOf(h)
    expect(view).toMatchObject({ state: "stale", stale: true, fields: {} })
    expect(Object.keys(view).sort()).toEqual([...LIVE].sort())
  })

  it("synced: no mark, no mutation, stale false", () => {
    const view = viewOf(stored())
    expect(view).toMatchObject({ state: "synced", stale: false })
    expect(Object.keys(view).sort()).toEqual([...LIVE].sort())
  })
})

describe("computeRowView: fields", () => {
  const carried = (id: string): FieldMutation =>
    Object.freeze({ id, state: "pending" as const, value: id })
  const stored = () => {
    const h = harness()
    put(h, EA)
    return h
  }
  const mutation: RowMutation = Object.freeze({ id: "m1", state: "pending" })

  it("the same field mutations keep the record and the view shared", () => {
    const h = stored()
    const e = h.store.get(K1)!
    const a = carried("m1")
    const first = computeRowView(K1, e, [], undefined, mutation, "await", {
      title: a,
    })
    expect(first).toMatchObject({ fields: { title: a } })
    const again = computeRowView(K1, e, [], first, mutation, "await", {
      title: a,
    })
    expect(again).toBe(first)
  })

  it("another field mutation, the row otherwise unchanged, gives a new view", () => {
    const h = stored()
    const e = h.store.get(K1)!
    const first = computeRowView(K1, e, [], undefined, mutation, "await", {
      title: carried("m1"),
    })
    const b = carried("m2")
    const next = computeRowView(K1, e, [], first, mutation, "await", {
      title: carried("m1"),
      notes: b,
    })
    expect(next).not.toBe(first)
    expect(next).toMatchObject({ fields: { notes: b } })
    expect((next as { values: unknown }).values).toBe(
      (first as { values: unknown }).values
    )
  })

  it("no field mutation is the shared empty record", () => {
    const h = stored()
    const view = computeRowView(K1, h.store.get(K1)!, [], undefined, mutation)
    expect((view as { fields: unknown }).fields).toBe(NO_FIELD_MUTATIONS)
    expect(
      (
        computeRowView(
          K1,
          h.store.get(K1)!,
          [],
          undefined,
          mutation,
          "await",
          {}
        ) as {
          fields: unknown
        }
      ).fields
    ).toBe(NO_FIELD_MUTATIONS)
  })
})

describe("withRefs", () => {
  const target: RowView = Object.freeze({ key: K2, state: "hidden" as const })

  it("adds no refs to a hidden or removed row", () => {
    for (const base of [
      Object.freeze({ key: K1, state: "hidden" as const }),
      Object.freeze({ key: K1, state: "removed" as const }),
    ] satisfies RowView[])
      expect(withRefs(base, { org: target }, undefined)).toBe(base)
  })

  it("shares prev only while fields are the same object", () => {
    const h = harness()
    put(h, EA)
    const e = h.store.get(K1)!
    const mutation: RowMutation = Object.freeze({ id: "m1", state: "pending" })
    const base = computeRowView(K1, e, [], undefined, mutation)
    const prev = withRefs(base, { org: target }, undefined)
    expect(withRefs(base, { org: target }, prev)).toBe(prev)
    const carried: FieldMutation = Object.freeze({
      id: "m2",
      state: "queued" as const,
      value: "b",
    })
    const next = computeRowView(K1, e, [], base, mutation, "await", {
      notes: carried,
    })
    const shown = withRefs(next, { org: target }, prev)
    expect(shown).not.toBe(prev)
    expect(shown).toMatchObject({
      fields: { notes: carried },
      refs: { org: target },
    })
  })
})

// Виняток звірки посеред `commit` зірвав би перечитування.
describe("equalValue", () => {
  it("a value nested past the stack equals nothing and does not throw", () => {
    const deep = () =>
      JSON.parse('{"a":'.repeat(50_000) + "1" + "}".repeat(50_000)) as unknown
    expect(equalValue(deep(), deep())).toBe(false)
    expect(equalValue({ a: [1] }, { a: [1] })).toBe(true)
  })
})
