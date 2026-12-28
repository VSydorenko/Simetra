import { channelTopic, type CommandError } from "simetra/model"
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import type { RowViews } from "../snapshot"
import type {
  FieldMutation,
  Mutation,
  RowMutation,
  RowView,
  ViewSpec,
} from "../types"
import {
  ORG,
  S,
  TASK,
  isCard,
  key,
  mutationOf,
  rowGapMarked,
  seed,
  settle,
  task,
  taskValues,
  watch,
} from "./core-support"
import {
  K,
  OTHER_EPOCH,
  cardOf,
  harness,
  holdReads,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "./overlay-harness"

// Ревізію ключа читаємо з тих самих `RowViews`, що й ядро: позначка вигляду
// без ревізії інакше не відрізняється від торкання.
const created = vi.hoisted(() => [] as RowViews[])

vi.mock("../snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../snapshot")>()
  return {
    ...actual,
    createRowViews: (...args: Parameters<typeof actual.createRowViews>) => {
      const views = actual.createRowViews(...args)
      created.push(views)
      return views
    },
  }
})

afterEach(() => {
  vi.useRealTimers()
})

/*
 * Проєкція рядка для хоста: дії мутації рядка
 * за станом і варіантом, мутації полів `RowView.fields`, позначка вигляду без
 * ревізії шапки. Справжнє ядро над фейковим сервером.
 */

// Відмова сервера в транзакції з відкатом — `not_applied`; відповідь, що
// загубилась, — `unknown` (`docs/architecture/client-write.md` «Помилки»).
const BUSY = { code: "command.busy", fate: "not_applied" } as const
const CONFLICT = {
  code: "command.conflict",
  reason: "version",
  fate: "not_applied",
} as const
const UNAVAILABLE = { code: "command.unavailable", fate: "unknown" } as const

/** The keys of an object besides `id`, `state` and `error`, sorted. */
const actions = (m: object | undefined) =>
  Object.keys(m ?? {})
    .filter((name) => name !== "id" && name !== "state" && name !== "error")
    .sort()

const update = (
  h: Harness,
  values: Record<string, unknown>,
  version: number,
  baseValues?: Record<string, unknown>
): Mutation =>
  h.core.update(TASK, K, values, {
    expectedVersion: version,
    ...(baseValues === undefined ? {} : { baseValues }),
  })

/** A mounted card whose one update settled with `error`. */
async function refused(error: CommandError) {
  const h = harness()
  const { card, version } = await mounted(h)
  h.port.refuse = error
  const m = update(h, { title: "a" }, version)
  expect((await m.settled).ok).toBe(false)
  await settle()
  h.port.refuse = undefined
  return { h, card, m }
}

const hide = (h: Harness) =>
  h.core.commit((w) => w.hide(TASK, [K]), h.core.token())

const remove = async (h: Harness, card: { refresh(): void }) => {
  h.fake.setVisibleScopes([])
  card.refresh()
  await settle()
}

describe("RowMutation: the actions of each state in each row variant", () => {
  it.each([
    ["failed", BUSY, ["action", "cancel", "carries", "retry"]],
    ["conflict", CONFLICT, ["cancel", "overwrite"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)("live %s: %j", async (state, error, expected) => {
    const { card, m } = await refused(error)
    const row = rowOf(card)
    expect(row.state).toBe(state)
    const mutation = mutationOf(row)!
    expect(mutation).toMatchObject({ id: m.id, state, error })
    expect(actions(mutation)).toEqual(expected)
    if (state === "failed") expect(mutation.retry).toBeTypeOf("function")
    // До #813 «Перезаписати» поля немає.
    if (state === "conflict") expect(mutation.overwrite).toBeUndefined()
  })

  it("live pending: no action", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = update(h, { title: "a" }, version)
    await settle()
    expect(rowOf(card)).toMatchObject({
      state: "pending",
      mutation: { id: m.id, state: "pending" },
    })
    expect(actions(mutationOf(rowOf(card)))).toEqual([])
    h.port.release()
    await m.settled
  })

  it.each([
    ["failed", BUSY, ["cancel"]],
    ["conflict", CONFLICT, ["cancel"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)(
    "hidden %s: %j, never retry or overwrite",
    async (state, error, expected) => {
      const { h, card } = await refused(error)
      holdReads(h.fake)
      hide(h)
      const row = rowOf(card)
      expect(row).toMatchObject({ state: "hidden", mutation: { state } })
      expect(actions(mutationOf(row))).toEqual(expected)
    }
  )

  it.each([
    ["failed", BUSY, ["cancel"]],
    ["conflict", CONFLICT, ["cancel"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)(
    "removed %s: %j, never retry or overwrite",
    async (state, error, expected) => {
      const { h, card } = await refused(error)
      await remove(h, card)
      const row = rowOf(card)
      expect(row).toMatchObject({ state: "removed", mutation: { state } })
      expect(actions(mutationOf(row))).toEqual(expected)
    }
  )

  it("hidden pending: no action", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    holdReads(h.fake)
    const m = update(h, { title: "a" }, version)
    await settle()
    hide(h)
    expect(rowOf(card)).toEqual({
      key: K,
      state: "hidden",
      mutation: { id: m.id, state: "pending" },
    })
    h.port.release()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await m.settled
  })

  it("removed pending: cancel; a mutation waiting for the key queue — cancel undefined", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    await settle()
    await remove(h, card)
    const row = rowOf(card)
    expect(row).toMatchObject({
      state: "removed",
      mutation: { id: first.id, state: "pending" },
    })
    const pending = mutationOf(row)!
    expect(actions(pending)).toEqual(["cancel"])
    expect(pending.cancel).toBeTypeOf("function")
    // Ключ тримає спроба в польоті: новий запис чекає черги ключа.
    const second = update(h, { notes: "b" }, version)
    pending.cancel!()
    await settle()
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [second.id, "queued"],
    ])
    const queued = rowOf(card)
    expect(queued).toMatchObject({
      state: "removed",
      mutation: { id: second.id, state: "pending" },
    })
    expect(actions(mutationOf(queued))).toEqual(["cancel"])
    expect(mutationOf(queued)!.cancel).toBeUndefined()
    h.port.release()
    await settle()
  })
})

describe("RowMutation<S>: the type carries only the actions of its variant", () => {
  type In<S extends "live" | "hidden" | "removed", M> = Extract<
    RowMutation<S>,
    { state: M }
  >

  it("live: failed has retry, conflict has overwrite", () => {
    expectTypeOf<In<"live", "failed">>().toHaveProperty("retry")
    expectTypeOf<In<"live", "conflict">>().toHaveProperty("overwrite")
  })

  it("hidden: no retry, no overwrite", () => {
    expectTypeOf<In<"hidden", "failed">>().not.toHaveProperty("retry")
    expectTypeOf<In<"hidden", "conflict">>().not.toHaveProperty("overwrite")
  })

  it("removed: no retry, no overwrite", () => {
    expectTypeOf<In<"removed", "failed">>().not.toHaveProperty("retry")
    expectTypeOf<In<"removed", "conflict">>().not.toHaveProperty("overwrite")
  })
})

describe("RowView.fields: the field mutations of the key queue", () => {
  const fieldsOf = (row: RowView) =>
    "fields" in row ? row.fields : ({} as Record<string, FieldMutation>)

  it("a row without a mutation has the shared empty record", async () => {
    const h = harness()
    const { card } = await mounted(h)
    const row = rowOf(card)
    expect(fieldsOf(row)).toEqual({})
    expect(Object.isFrozen(fieldsOf(row))).toBe(true)
  })

  // Імена реквізитів `constructor`, `toString` дозволені схемою: словник без
  // прототипу не дає хосту успадкованої функції замість «мутації немає».
  it("has no prototype: an attribute named constructor or toString has no inherited member", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const empty = fieldsOf(rowOf(card))
    expect(Object.getPrototypeOf(empty)).toBeNull()
    expect(empty["constructor"]).toBeUndefined()
    expect(empty["toString"]).toBeUndefined()
    h.port.hold = true
    const m = update(h, { title: "a" }, version)
    await settle()
    const carried = fieldsOf(rowOf(card))
    expect(carried.title).toMatchObject({ id: m.id })
    expect(Object.getPrototypeOf(carried)).toBeNull()
    expect(carried["constructor"]).toBeUndefined()
    expect(carried["toString"]).toBeUndefined()
    h.port.release()
    await m.settled
  })

  it("queued and pending carry id, state and value; the newest entry owns the field", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a", notes: "n" }, version)
    const second = update(h, { title: "b" }, version)
    await settle()
    expect(fieldsOf(rowOf(card))).toEqual({
      title: { id: second.id, state: "queued", value: "b" },
      notes: { id: first.id, state: "pending", value: "n" },
    })
    h.port.release()
    await settle()
    h.port.release()
    await second.settled
  })

  it.each([
    ["failed", BUSY, ["cancel", "retry"]],
    ["conflict", CONFLICT, ["cancel", "overwrite", "server"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)(
    "resolve field (%s): an update with baseValues of one field gives the actions of the row mutation",
    async (state, error, expected) => {
      const h = harness()
      const { card, version } = await mounted(h)
      h.port.refuse = error
      const m = update(h, { title: "a" }, version, { title: "t1" })
      await m.settled
      await settle()
      const row = rowOf(card)
      const field = fieldsOf(row).title!
      expect(field).toMatchObject({
        id: m.id,
        state,
        value: "a",
        error,
        resolve: "field",
      })
      expect(
        actions(field).filter((name) => name !== "value" && name !== "resolve")
      ).toEqual(expected)
      // Ті самі замикання, що й у мутації рядка.
      const shown = mutationOf(row)!
      for (const name of ["retry", "cancel", "dismiss"] as const)
        if (name in field) expect(Reflect.get(field, name)).toBe(shown[name])
      if (state === "conflict")
        expect(field).toMatchObject({ server: undefined, overwrite: undefined })
    }
  )

  it.each([
    ["failed", BUSY, []],
    ["conflict", CONFLICT, ["server"]],
    ["unknown", UNAVAILABLE, []],
  ] as const)(
    "resolve row (%s): several fields, no field actions",
    async (state, error, expected) => {
      const h = harness()
      const { card, version } = await mounted(h)
      h.port.refuse = error
      const m = update(h, { title: "a", notes: "n" }, version, {
        title: "t1",
        notes: "body 1",
      })
      await m.settled
      await settle()
      const field = fieldsOf(rowOf(card)).notes!
      expect(field).toMatchObject({ id: m.id, state, error, resolve: "row" })
      expect(
        actions(field).filter((name) => name !== "value" && name !== "resolve")
      ).toEqual(expected)
    }
  )

  it("an update without baseValues resolves by the row", async () => {
    const { card } = await refused(BUSY)
    expect(fieldsOf(rowOf(card)).title).toMatchObject({ resolve: "row" })
  })

  it("an erased entry carries no field", async () => {
    const { h, card, m } = await refused(BUSY)
    // `removed` стирає поля черги ключа; рядок повертається з тією самою
    // відмовою без полів.
    await remove(h, card)
    h.fake.setVisibleScopes(undefined)
    card.refresh()
    await settle()
    const row = rowOf(card)
    expect(mutationOf(row)).toMatchObject({ id: m.id, state: "failed" })
    expect(mutationOf(row)!.retry).toBeUndefined()
    expect(fieldsOf(row)).toEqual({})
  })

  it("hidden and removed rows carry no fields", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = BUSY
    await update(h, { title: "a" }, version).settled
    await settle()
    holdReads(h.fake)
    hide(h)
    expect(Object.keys(rowOf(card)).sort()).toEqual([
      "key",
      "mutation",
      "state",
    ])
  })
})

describe("a non-head entry of the key queue: new fields, the same header revision", () => {
  const revision = () => created.at(-1)!.revision(TASK, K)

  it("card: the view changes, the revision stays", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    await settle()
    const before = rowOf(card)
    const at = revision()
    const frames = seen.seen.length
    const second = update(h, { notes: "b" }, version)
    const after = rowOf(card)
    expect(after).not.toBe(before)
    expect(after).toMatchObject({
      state: "pending",
      mutation: { id: first.id },
      fields: { notes: { id: second.id, state: "queued", value: "b" } },
    })
    expect(seen.seen.length).toBe(frames + 1)
    expect(revision()).toBe(at)
    h.port.release()
    await settle()
    h.port.release()
    await second.settled
  })

  it("a row with include: the view with refs changes, the revision stays", async () => {
    const h = harness()
    h.fake.insert(ORG, { ref: key(10_001) })
    h.fake.insert(TASK, taskValues(1, { org: key(10_001) }))
    const spec: ViewSpec = { kind: "full", object: TASK, include: ["org"] }
    const list = h.core.view(spec)
    watch(list)
    await settle()
    const version = (rowOf(list) as { version: number }).version
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    await settle()
    const before = rowOf(list)
    expect(before).toMatchObject({ refs: { org: { key: key(10_001) } } })
    const at = revision()
    const second = update(h, { notes: "b" }, version)
    const after = rowOf(list)
    expect(after).not.toBe(before)
    expect(after).toMatchObject({
      mutation: { id: first.id },
      fields: { notes: { id: second.id } },
      refs: { org: { key: key(10_001) } },
    })
    expect(revision()).toBe(at)
    h.port.release()
    await settle()
    h.port.release()
    await second.settled
  })
})

describe("an include target in refs carries no values when hidden", () => {
  it.each(["full", "window"] as const)(
    "%s: the hidden target with its own refused mutation is key, state and mutation",
    async (kind) => {
      const h = harness()
      const target = key(10_001)
      h.fake.insert(ORG, { ref: target })
      h.fake.insert(TASK, taskValues(1, { org: target }))
      const spec: ViewSpec = { kind, object: TASK, include: ["org"] }
      const list = h.core.view(spec)
      watch(list)
      await settle()
      const ref = () => {
        const row = rowOf(list)
        return "refs" in row ? row.refs?.org : undefined
      }
      const version = (ref() as { version: number }).version
      h.port.refuse = BUSY
      const m = h.core.markDeletion(ORG, target, true, {
        expectedVersion: version,
      })
      expect((await m.settled).ok).toBe(false)
      await settle()
      expect(ref()).toMatchObject({ state: "failed", mutation: { id: m.id } })
      holdReads(h.fake)
      h.core.commit((w) => w.hide(ORG, [target]), h.core.token())
      expect(ref()).toEqual({
        key: target,
        state: "hidden",
        mutation: mutationOf(ref()!),
      })
      expect(Object.keys(ref()!).sort()).toEqual(["key", "mutation", "state"])
    }
  )
})

describe("CoreSession.writable reads the facts of the store entry", () => {
  it("removed > stale-row > hidden, whatever the variant shows", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    holdReads(h.fake)
    expect(h.core.writable(TASK, K)).toBe("ok")
    hide(h)
    expect(h.core.writable(TASK, K)).toBe("hidden")
    // Схований і застарілий рядок — `stale-row`, хоча варіант `hidden` без `stale`.
    h.core.commit((w) => w.markStale(TASK, [K], version + 1), h.core.token())
    expect(rowOf(card).state).toBe("hidden")
    expect(h.core.writable(TASK, K)).toBe("stale-row")
    h.fake.hold = undefined
    await remove(h, card)
    expect(h.core.writable(TASK, K)).toBe("removed")
  })

  // Розрив каналу не каже, що є новіше: правки й показу він не судить
  // (`realtime.md` «Відмова й розрив»).
  it("a signal gap forbids no edit and is not shown as stale", async () => {
    const h = harness()
    const { card } = await mounted(h)
    h.core.commit((w) => {
      w.holdChannel(
        channelTopic({
          kind: "changes",
          scopeKindId: SCOPE_KIND_ID,
          scope: S,
          object: task.id,
        })
      )
      w.markDisconnected()
    }, h.core.token())
    expect(rowGapMarked(h.core, TASK, K)).toBe(true)
    expect(h.core.writable(TASK, K)).toBe("ok")
    expect(h.core.writable(TASK, K, "title")).toBe("ok")
    expect(rowOf(card)).toMatchObject({ state: "synced", stale: false })
  })

  it("a switch of the version epoch alone is stale-row", async () => {
    const h = harness()
    const { card } = await mounted(h)
    h.fake.insert(ORG, { ref: key(2) })
    // Відповідь іншого об'єкта приносить нову епоху; перечитування рядка
    // затримане, тож позначку епохи ще ніщо не зняло.
    h.fake.epoch = OTHER_EPOCH
    h.fake.hold = (read) => read.object !== ORG
    watch(h.core.view({ kind: "keys", object: ORG, keys: [key(2)] }))
    await settle()
    expect(coreInternals(h.core).objects.get(TASK)!.rows.get(K)!.stale).toEqual(
      { epoch: true }
    )
    expect(h.core.writable(TASK, K)).toBe("stale-row")
    expect(rowOf(card)).toMatchObject({ state: "stale", stale: true })
  })

  // Рядок списку лінивих полів не несе: до читання картки на їхньому місці
  // порожньо, а на сервері може бути значення (#1157).
  it.each([
    ["a text", "body 1"],
    ["null", null],
  ])(
    "a lazy field not read yet is stale-field, read as %s — ok",
    async (_, notes) => {
      const h = harness()
      h.fake.insert(TASK, taskValues(1, { notes }))
      watch(h.core.view({ kind: "full", object: TASK }))
      await settle()
      h.fake.hold = isCard
      const card = cardOf(h.core)
      watch(card)
      await settle()
      const listed = shown(rowOf(card))
      expect(Object.hasOwn(listed.values, "notes")).toBe(false)
      expect(listed.staleFields).toEqual([])
      expect(h.core.writable(TASK, K, "notes")).toBe("stale-field")
      expect(h.core.writable(TASK, K, "title")).toBe("ok")
      expect(h.core.writable(TASK, K)).toBe("ok")
      h.fake.hold = undefined
      h.fake.take(isCard).answer()
      await settle()
      expect(shown(rowOf(card)).values).toMatchObject({ notes })
      expect(h.core.writable(TASK, K, "notes")).toBe("ok")
    }
  )

  it("the read of the card failed: the unread field stays stale-field, the rest is ok", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    watch(h.core.view({ kind: "full", object: TASK }))
    await settle()
    h.fake.hold = isCard
    const card = cardOf(h.core)
    watch(card)
    await settle()
    h.fake.take(isCard).fail("command.internal")
    await settle()
    expect(card.getSnapshot().status).toBe("error")
    expect(h.core.writable(TASK, K, "notes")).toBe("stale-field")
    expect(h.core.writable(TASK, K, "title")).toBe("ok")
    expect(h.core.writable(TASK, K)).toBe("ok")
  })
})

describe("the type keeps the values of a hidden row out of reach", () => {
  // Параметр, а не константа: інакше TypeScript звузив би тип за присвоєнням.
  const check = (view: RowView) => {
    // @ts-expect-error `values` є лише у варіантах зі значеннями.
    expect(view.values).toBeUndefined()
    if (view.state !== "hidden" && view.state !== "removed") {
      expectTypeOf(view.values).toEqualTypeOf<
        Readonly<Record<string, unknown>>
      >()
      expectTypeOf(view.stale).toEqualTypeOf<boolean>()
    }
  }

  it("values, version, fields and refs need narrowing", () => {
    check(Object.freeze({ key: K, state: "hidden" as const }))
  })

  // Кожен варіант окремо: перевірка над `hidden | removed` пройшла б, навіть
  // якби член мав лише один із них.
  it("hidden has none of the members of values", () => {
    type Hidden = Extract<RowView, { state: "hidden" }>
    expectTypeOf<Hidden>().not.toHaveProperty("values")
    expectTypeOf<Hidden>().not.toHaveProperty("version")
    expectTypeOf<Hidden>().not.toHaveProperty("fields")
    expectTypeOf<Hidden>().not.toHaveProperty("staleFields")
    expectTypeOf<Hidden>().not.toHaveProperty("refs")
    expectTypeOf<Hidden>().not.toHaveProperty("stale")
  })

  it("removed has none of the members of values", () => {
    type Removed = Extract<RowView, { state: "removed" }>
    expectTypeOf<Removed>().not.toHaveProperty("values")
    expectTypeOf<Removed>().not.toHaveProperty("version")
    expectTypeOf<Removed>().not.toHaveProperty("fields")
    expectTypeOf<Removed>().not.toHaveProperty("staleFields")
    expectTypeOf<Removed>().not.toHaveProperty("refs")
    expectTypeOf<Removed>().not.toHaveProperty("stale")
  })
})

/*
 * `retry` лише за `not_applied` і кодом таблиці повторюваних кодів
 * T0 (client-data.md «Дії мутації в рядку») — у мутації рядка й у мутації поля (та сама функція й умова).
 * Повторюваний код з долею `applied` чи `unknown` — стан `unknown` без
 * `retry`; неповторюваний з `not_applied` — `failed` з `retry: undefined`.
 */
describe("retry by the fate and the retryable code", () => {
  it.each([
    [
      "applied, unavailable",
      { code: "command.unavailable", fate: "applied" },
      "unknown",
      false,
    ],
    [
      "unknown, retry-exhausted",
      { code: "command.retry-exhausted", fate: "unknown" },
      "unknown",
      false,
    ],
    [
      "not_applied, invalid",
      {
        code: "command.invalid",
        path: "title",
        pathKind: "attribute",
        fate: "not_applied",
      },
      "failed",
      false,
    ],
    [
      "not_applied, unavailable",
      { code: "command.unavailable", fate: "not_applied" },
      "failed",
      true,
    ],
  ] as const)(
    "%s: the row and the field mutation are %s, retry %s",
    async (_, error, state, retry) => {
      const h = harness()
      const { card, version } = await mounted(h)
      h.port.refuse = error
      const m = update(h, { title: "a" }, version, { title: "t1" })
      await m.settled
      await settle()
      const row = rowOf(card)
      const shown = mutationOf(row)!
      const field = ("fields" in row ? row.fields : {}).title!
      expect(shown).toMatchObject({ id: m.id, state })
      expect(field).toMatchObject({ id: m.id, state })
      expect(Reflect.get(shown, "retry") !== undefined).toBe(retry)
      expect(Reflect.get(field, "retry")).toBe(Reflect.get(shown, "retry"))
      // Поле дії `failed` є й без дії (`client-data.md` «Стани рядка й правило стабільності», «Дії за станом»).
      if (state === "failed") expect("retry" in shown).toBe(true)
    }
  )
})
