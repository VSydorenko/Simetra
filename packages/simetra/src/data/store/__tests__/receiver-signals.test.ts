import {
  READ_BATCH_MAX,
  ZERO_UUID,
  channelTopic,
  jsonBytes,
  type CatalogEntry,
  type RightsRow,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  SCOPE_KIND_ID,
  catalogEntry,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import {
  MAX_BATCH_MS,
  QUIET_MS,
  REJOIN_JITTER_MS,
  RIGHTS_JITTER_MS,
  SEEN_SIGNALS_MAX,
} from "../receiver"
import { DISCARDS_MAX, DISCARD_PAUSE_MS } from "../session"
import { failurePause } from "../subsets"
import {
  DEFAULT_CORE_LIMITS,
  type CoreLimits,
  type Key,
  type ViewSpec,
  type Writer,
} from "../types"
import {
  TASK,
  isPage,
  key,
  keysIn,
  keysOf,
  org,
  S,
  seed,
  settle,
  setup,
  task,
  taskValues,
  ORG,
} from "./core-support"

/*
 * Приймач сигналів: розбір, пачка й кроки 1–7 (`docs/architecture/realtime.md` «Розбір і пачка»,
 * «Обробка пачки об'єкта»).
 * Фейковий канал і справжнє ядро над фейковим сервером; кожен кейс рахує
 * запити сервера, а не виклики внутрішніх функцій.
 */

const USER = "00000000-0000-4000-8000-0000000000a1"
const OTHER_USER = "00000000-0000-4000-8000-0000000000a2"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const read: RightsRow = {
  level: "scope",
  levelId: null,
  scope: S,
  container: null,
  object: "task",
  action: "read",
  extent: "any",
  dimensionId: null,
}

const channel = channelTopic({
  kind: "changes",
  scopeKindId: SCOPE_KIND_ID,
  scope: S,
  object: task.id,
})

const keysView = (...keys: Key[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys,
})

const S2 = "00000000-0000-4000-8000-0000000000b2"
const channelOf = (scope: string) =>
  channelTopic({
    kind: "changes",
    scopeKindId: SCOPE_KIND_ID,
    scope,
    object: task.id,
  })

function harness(
  server?: NonNullable<Parameters<typeof setup>[0]>["server"],
  scopes: readonly string[] = [S],
  limits?: Partial<CoreLimits>,
  objects?: readonly CatalogEntry[]
) {
  const transport = createFakeSignalTransport()
  const h = setup({
    rightsSnapshot: true,
    signals: transport,
    ...(server === undefined ? {} : { server }),
    ...(limits === undefined ? {} : { limits }),
    ...(objects === undefined ? {} : { objects }),
  })
  h.fake.rightsSnapshot = {
    userId: USER,
    scopeSets: scopes.map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
    rights: scopes.map((scope) => ({ ...read, scope })),
    members: [],
    heldContainers: [],
    dimensionValues: [],
  }
  h.fake.rightsVersion = "1".repeat(64)
  return { ...h, transport }
}
type Harness = ReturnType<typeof harness>

let seq = 0
const change = (
  op: "create" | "update" | "markDeletion" | "delete",
  k: Key,
  rowVer: number,
  id = String(++seq)
) => ({ id, object: task.id, op, keys: { id: k }, row_ver: rowVer })

/** Сигнал каналу змін; пачка закривається після тиші `QUIET_MS`. */
const emit = (h: Harness, payload: unknown, topic = channel) =>
  h.transport.emit(topic, payload)

/** Дає пачці закритись і відповідям осісти. */
const closeBatch = async () => {
  await vi.advanceTimersByTimeAsync(QUIET_MS)
  await settle()
}

const requestsSince = (h: Harness, from: number) => h.fake.requests.slice(from)

/** Рядок у сховищі ядра, не `removed`. */
const held = (h: Harness, object: string, k: Key) => {
  const row = coreInternals(h.core)
    .objects.get(object as `Catalog.${string}`)
    ?.rows.get(k)
  return row !== undefined && row.removed === undefined
}

/** Відкриті на мить виклику читання ключів (запити пачки). */
const keyReadsSince = (h: Harness, from: number) =>
  h.fake.log.filter((r) => r.request >= from && keysOf(r.query).length > 0)

async function open(
  spec: ViewSpec,
  rows = 3,
  server?: Parameters<typeof harness>[0],
  scopes?: readonly string[],
  before?: (fake: Harness["fake"]) => void,
  limits?: Partial<CoreLimits>
) {
  const h = harness(server, scopes, limits)
  seed(h.fake, 1, rows)
  before?.(h.fake)
  const subscribe = vi.spyOn(h.transport, "subscribe")
  const handle = h.core.view(spec)
  const unsubscribe = handle.subscribe(() => {})
  await settle()
  expect(h.transport.subscribed().has(channel)).toBe(true)
  // Прямий виклик обробника: фейк доставляє сигнал лише підписникам каналу.
  const deliver = (topic: string, payload: unknown) =>
    subscribe.mock.calls[0]![1](topic, payload)
  return { ...h, handle, unsubscribe, deliver, from: h.fake.requests.length }
}

describe("signals of the change channel: echo, dedup and batch", () => {
  it("re-reads a changed key once, with its signal batched after QUIET_MS of silence", async () => {
    const h = await open(keysView(key(1), key(2)))
    const version = h.fake.edit(TASK, key(1), { title: "new" })
    emit(h, change("update", key(1), version))
    await vi.advanceTimersByTimeAsync(QUIET_MS - 1)
    expect(requestsSince(h, h.from)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(1)
    expect(h.handle.getSnapshot().rows[0]).toMatchObject({
      values: { title: "new" },
    })
  })

  it("drops an echo: a stored version not below row_ver costs no request", async () => {
    const h = await open(keysView(key(1)))
    const stored = h.fake.row(TASK, key(1))!.version
    emit(h, change("update", key(1), stored))
    emit(h, change("update", key(1), stored - 1))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(0)
  })

  it("drops the echo of an own delete: a key not in the store costs no request", async () => {
    const h = await open(keysView(key(1)))
    emit(h, change("delete", key(9), 5))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(0)
  })

  it("re-reads a foreign delete although its version is below the stored one, and marks removed only on an empty answer", async () => {
    const h = await open(keysView(key(1), key(2)))
    const stored = h.fake.row(TASK, key(1))!.version
    // Серверу рядок ще віддається: `delete` нічого не прибирає.
    emit(h, change("delete", key(1), stored - 1))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(1)
    expect(h.handle.getSnapshot().rows[0]!.state).not.toBe("removed")
    // Тепер сервер справді видалив рядок.
    h.fake.remove(TASK, key(1))
    const from = h.fake.requests.length
    emit(h, change("delete", key(1), stored))
    await closeBatch()
    expect(requestsSince(h, from)).toHaveLength(1)
    expect(h.handle.getSnapshot().rows[0]!.state).toBe("removed")
    expect(h.handle.getSnapshot().rows[1]!.state).not.toBe("removed")
  })

  it("reads a duplicate id once, and at most one extra request once the id left the window", async () => {
    const h = await open(keysView(key(1)))
    // Новий ключ у сховище не пишеться, тож лише `id` відрізняє дублікат.
    const created = h.fake.insert(TASK, taskValues(50))
    emit(h, change("create", key(50), created, "1000"))
    await closeBatch()
    emit(h, change("create", key(50), created, "1000"))
    await closeBatch()
    expect(keyReadsSince(h, h.from)).toHaveLength(1)
    // Вікно дедуплікації витісняє «1000» новішими `id` (відлуння запиту не дають).
    const stored = h.fake.row(TASK, key(1))!.version
    for (let i = 0; i < SEEN_SIGNALS_MAX; i++)
      emit(h, change("update", key(1), stored, String(2000 + i)))
    await closeBatch()
    const from = h.fake.requests.length
    emit(h, change("create", key(50), created, "1000"))
    await closeBatch()
    expect(requestsSince(h, from)).toHaveLength(1)
  })

  it("takes a burst of 1000 signals over the longest window as one request per view per batch, composition and order intact", async () => {
    const h = await open(keysView(key(1), key(2), key(3)))
    const before = h.handle.getSnapshot().rows.map((r) => r.key)
    const burst = 1000
    const step = 3
    for (let i = 0; i < burst; i++) {
      const k = key(1 + (i % 3))
      emit(h, change("update", k, h.fake.edit(TASK, k, { title: `t${i}` })))
      await vi.advanceTimersByTimeAsync(step)
    }
    await closeBatch()
    const batches = Math.ceil((burst * step) / MAX_BATCH_MS) + 1
    const requests = requestsSince(h, h.from)
    expect(requests.length).toBeGreaterThanOrEqual(2)
    expect(requests.length).toBeLessThanOrEqual(batches)
    // Один запит несе один вигляд: ключі вигляду читаються однією частиною.
    for (const parts of requests) expect(parts).toBe(1)
    expect(h.handle.getSnapshot().rows.map((r) => r.key)).toEqual(before)
  })

  it("closes a batch no later than MAX_BATCH_MS from its first signal while signals keep coming", async () => {
    const h = await open(keysView(key(1)))
    for (let elapsed = 0; elapsed < MAX_BATCH_MS - QUIET_MS; elapsed += 40) {
      const version = h.fake.edit(TASK, key(1), { title: `t${elapsed}` })
      emit(h, change("update", key(1), version))
      await vi.advanceTimersByTimeAsync(40)
    }
    expect(requestsSince(h, h.from)).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(QUIET_MS + 40)
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(1)
  })
})

describe("budget: keys and objects of one batch", () => {
  // Ключі, яких у сховищі немає, — крок 5: усі йдуть у читання за ключами.
  const burstOfNewKeys = async (count: number) => {
    const h = await open(keysView(key(1)))
    for (let n = 100; n < 100 + count; n++) {
      const v = h.fake.insert(TASK, taskValues(n))
      emit(h, change("create", key(n), v))
    }
    await closeBatch()
    return h
  }

  it("reads 200 keys of one object by keys in one request", async () => {
    const h = await burstOfNewKeys(200)
    expect(requestsSince(h, h.from)).toHaveLength(1)
    expect(
      keyReadsSince(h, h.from).flatMap((r) => keysOf(r.query))
    ).toHaveLength(200)
  })

  it("reads 201 keys as a revalidate of the visible views and marks the invisible ones needsRefresh, in one request", async () => {
    const h = await open(keysView(key(1)))
    // Невидимий вигляд: утримується без слухача.
    const hidden = h.core.view({ kind: "full", object: TASK })
    void hidden
    await h.core.preload({ kind: "full", object: TASK })
    await settle()
    const from = h.fake.requests.length
    for (let n = 100; n < 301; n++) {
      const v = h.fake.insert(TASK, taskValues(n))
      emit(h, change("create", key(n), v))
    }
    await closeBatch()
    expect(requestsSince(h, from)).toHaveLength(1)
    // Ключів у запиті немає: читався вигляд, а не 201 ключ.
    expect(
      keyReadsSince(h, from).flatMap((r) => keysOf(r.query)).length
    ).toBeLessThanOrEqual(1)
    expect(
      h.core.view({ kind: "full", object: TASK }).getSnapshot()
    ).toMatchObject({
      needsRefresh: true,
    })
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
  })

  it("reads the keys of 16 objects in one request and of 17 in two", async () => {
    const run = async (count: number) => {
      const entries: CatalogEntry[] = Array.from({ length: count }, (_, i) => {
        const entry = catalogEntry({
          id: `00000000-0000-4000-8000-${String(5000 + i).padStart(12, "0")}`,
          name: `Obj${i}`,
          kindLabel: `obj${i}`,
          table: { schema: "public", name: `obj${i}` },
          tabularSections: [],
        })
        return entry
      })
      const transport = createFakeSignalTransport()
      const h = setup({
        rightsSnapshot: true,
        signals: transport,
        objects: [org, ...entries],
      })
      h.fake.rightsSnapshot = {
        userId: USER,
        scopeSets: [{ scopeKind: SCOPE_KIND_ID, scope: S }],
        rights: entries.map((e) => ({ ...read, object: e.kindLabel })),
        members: [],
        heldContainers: [],
        dimensionValues: [],
      }
      h.fake.rightsVersion = "1".repeat(64)
      for (const e of entries) {
        h.fake.insert(`Catalog.${e.name}`, taskValues(1))
        h.core
          .view({
            kind: "keys",
            object: `Catalog.${e.name}`,
            keys: [key(1)],
          })
          .subscribe(() => {})
      }
      await settle()
      const from = h.fake.requests.length
      for (const e of entries) {
        const v = h.fake.insert(`Catalog.${e.name}`, taskValues(2))
        transport.emit(
          channelTopic({
            kind: "changes",
            scopeKindId: SCOPE_KIND_ID,
            scope: S,
            object: e.id,
          }),
          {
            id: String(++seq),
            object: e.id,
            op: "create",
            keys: { id: key(2) },
            row_ver: v,
          }
        )
      }
      await vi.advanceTimersByTimeAsync(QUIET_MS)
      await settle()
      return h.fake.requests.slice(from)
    }
    expect(await run(READ_BATCH_MAX)).toHaveLength(1)
    expect(await run(READ_BATCH_MAX + 1)).toHaveLength(2)
  })

  // Два об'єкти однієї пачки: ключ першого змінено, другий — `invalidate`.
  const mixed = async () => {
    const other = catalogEntry({
      id: "00000000-0000-4000-8000-000000006100",
      name: "Mixed",
      kindLabel: "mixed",
      table: { schema: "public", name: "mixed" },
      tabularSections: [],
    })
    const h = harness(undefined, [S], undefined, [org, task, other])
    h.fake.rightsSnapshot = {
      ...h.fake.rightsSnapshot,
      rights: [read, { ...read, object: other.kindLabel }],
    }
    const OTHER = `Catalog.${other.name}`
    seed(h.fake, 1, 1)
    h.fake.insert(OTHER, taskValues(1))
    const byKeys = h.core.view(keysView(key(1)))
    const whole = h.core.view({ kind: "full", object: OTHER })
    byKeys.subscribe(() => {})
    whole.subscribe(() => {})
    await settle()
    const from = h.fake.requests.length
    const logged = h.log.length
    const signals = [
      () =>
        emit(
          h,
          change("update", key(1), h.fake.edit(TASK, key(1), { title: "new" }))
        ),
      () =>
        emit(
          h,
          { id: String(++seq), object: other.id, op: "invalidate" },
          channelTopic({
            kind: "changes",
            scopeKindId: SCOPE_KIND_ID,
            scope: S,
            object: other.id,
          })
        ),
    ]
    const bursts = () =>
      h.log.slice(logged).filter((e) => e.kind === "revalidate-burst")
    return { h, OTHER, byKeys, whole, from, signals, bursts }
  }

  // Вимогу цілого об'єкта поставлено до читання ключів: вигляди одного об'єкта
  // й ключі іншого — один запит, у якому б порядку сигнали не прийшли.
  it.each(["keys first", "invalidate first"] as const)(
    "reads the keys of one object and the views of an invalidated one in one request: %s",
    async (order) => {
      const { h, byKeys, whole, from, signals, bursts } = await mixed()
      if (order === "invalidate first") signals.reverse()
      for (const signal of signals) signal()
      await closeBatch()
      // Дві частини одного запиту: ключ і вигляд.
      expect(requestsSince(h, from)).toEqual([2])
      expect(byKeys.getSnapshot().rows[0]).toMatchObject({
        values: { title: "new" },
      })
      expect(whole.getSnapshot().staleComposition).toBeUndefined()
      expect(bursts()).toEqual([
        { kind: "revalidate-burst", objects: 2, views: 2 },
      ])
    }
  )

  it("stops the batch when a listener of its requirement closes the session: no late commit", async () => {
    const { h, whole, from, signals } = await mixed()
    whole.subscribe(() => {
      if (whole.getSnapshot().staleComposition) h.core.close("disposed")
    })
    for (const signal of signals) signal()
    await closeBatch()
    expect(requestsSince(h, from)).toEqual([])
    expect(h.log.filter((e) => e.kind === "late-response")).toEqual([])
  })

  // Слухач вимоги ховає вкладку до читання ключів тієї самої пачки: читання
  // шлюз відкладає, тож сигнал мусить лишити вимогу, а не зникнути.
  it("keeps the signal of a key whose read the gate refused because a listener of the batch hid the tab", async () => {
    const { h, OTHER, byKeys, whole, from, signals, bursts } = await mixed()
    const seen: [object: string, views: number][] = []
    h.inspect.watchSignalReads((object, signal) =>
      seen.push([object, signal.views.length])
    )
    let hidden = false
    whole.subscribe(() => {
      if (hidden) return
      hidden = true
      h.core.suspend()
    })
    for (const signal of signals) signal()
    await closeBatch()
    expect(hidden).toBe(true)
    expect(requestsSince(h, from)).toHaveLength(0)
    expect(byKeys.getSnapshot()).toMatchObject({
      staleComposition: true,
      needsRefresh: true,
    })
    // Діагностика ключів — як на прихованій вкладці: без виглядів і сплеску.
    expect(seen).toEqual([
      [OTHER, 1],
      [TASK, 0],
    ])
    expect(bursts()).toEqual([
      { kind: "revalidate-burst", objects: 1, views: 1 },
    ])
    h.core.resume()
    await settle()
    expect(byKeys.getSnapshot().rows[0]).toMatchObject({
      values: { title: "new" },
    })
    expect(byKeys.getSnapshot().staleComposition).toBeUndefined()
  })

  it("keeps the bytes of a batch within 1.1 x useful + 2 KiB", async () => {
    const h = await open(keysView(key(1), key(2), key(3)), 3)
    for (const n of [1, 2, 3]) {
      const v = h.fake.edit(TASK, key(n), { title: `changed ${n}` })
      emit(h, change("update", key(n), v))
    }
    await closeBatch()
    const reads = h.fake.log.filter((r) => r.request >= h.from)
    expect(reads.length).toBeGreaterThan(0)
    const response = reads.reduce((sum, r) => sum + jsonBytes(r.response), 0)
    const useful = [1, 2, 3].reduce(
      (sum, n) => sum + jsonBytes(h.fake.row(TASK, key(n))!.values),
      0
    )
    expect(response).toBeLessThanOrEqual(1.1 * useful + 2048)
  })
})

describe("expected minimum version, new keys, sections and invalidate", () => {
  it("marks stale and re-reads three times with pauses of 500, 1000 and 2000 ms when the answer is below row_ver", async () => {
    const h = await open(keysView(key(1)))
    const served = h.fake.edit(TASK, key(1), { title: "v" })
    emit(h, change("update", key(1), served + 1))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(1)
    expect(h.handle.getSnapshot().rows[0]!.state).toBe("stale")
    for (const [pause, total] of [
      [500, 2],
      [1000, 3],
      [2000, 4],
    ] as const) {
      await vi.advanceTimersByTimeAsync(pause - 1)
      expect(requestsSince(h, h.from)).toHaveLength(total - 1)
      await vi.advanceTimersByTimeAsync(1)
      await settle()
      expect(requestsSince(h, h.from)).toHaveLength(total)
    }
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(4)
    expect(h.handle.getSnapshot().rows[0]!.state).toBe("stale")
  })

  it("stops re-reading once a read confirms the version", async () => {
    const h = await open(keysView(key(1)))
    const served = h.fake.edit(TASK, key(1), { title: "v" })
    emit(h, change("update", key(1), served + 1))
    await closeBatch()
    h.fake.edit(TASK, key(1), { title: "v2" })
    await vi.advanceTimersByTimeAsync(500)
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(2)
    expect(h.handle.getSnapshot().rows[0]!.state).not.toBe("stale")
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(2)
  })

  it("does not mark stale on an ordinary re-read", async () => {
    const h = await open(keysView(key(1)))
    const v = h.fake.edit(TASK, key(1), { title: "v" })
    emit(h, change("update", key(1), v))
    await closeBatch()
    expect(h.handle.getSnapshot().rows[0]!.state).not.toBe("stale")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(requestsSince(h, h.from)).toHaveLength(1)
  })

  it.each(["full", "window"] as const)(
    "never writes a new key to the store and marks hasNewRows only on the %s view whose filter it passes",
    async (kind) => {
      const h = await open(keysView(key(1)))
      const match = h.core.view({
        kind,
        object: TASK,
        where: { attribute: "title", op: "eq", value: "fresh" },
      })
      const other = h.core.view({
        kind,
        object: TASK,
        where: { attribute: "title", op: "eq", value: "nope" },
      })
      match.subscribe(() => {})
      other.subscribe(() => {})
      await settle()
      const rowsBefore = h.inspect.rowCount()
      const v = h.fake.insert(TASK, taskValues(77, { title: "fresh" }))
      emit(h, change("create", key(77), v))
      await closeBatch()
      expect(match.getSnapshot().hasNewRows).toBe(true)
      expect(other.getSnapshot().hasNewRows).toBe(false)
      expect(h.handle.getSnapshot().hasNewRows).toBe(false)
      expect(h.inspect.rowCount()).toBe(rowsBefore)
    }
  )

  // Ключ, похований з початку читання (`purge` ключа), не «новий», як і
  // похована пара: `hasNewRows` виказав би рядок, який сховище прибрало.
  it("does not mark hasNewRows for a new key purged while its signal read is in flight", async () => {
    const h = await open(keysView(key(1)))
    const list = h.core.view({ kind: "full", object: TASK })
    list.subscribe(() => {})
    await settle()
    expect(list.getSnapshot().hasNewRows).toBe(false)
    h.fake.mode = "manual"
    const v = h.fake.insert(TASK, taskValues(78))
    emit(h, change("create", key(78), v))
    await closeBatch()
    expect(h.fake.pending).toHaveLength(1)
    h.core.commit((w) => w.purge(TASK, { keys: [key(78)] }), h.core.token())
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    expect(list.getSnapshot().hasNewRows).toBe(false)
  })

  // Ціна надгробка для приймача: доказ відсутності ключа без запису приймач
  // читає як purge — підказка сигналу, чиє читання старше за доказ, гасне;
  // сигнал, прочитаний після доказу, її ставить.
  it("does not mark hasNewRows for a new key proven absent while its signal read is in flight; the next signal does", async () => {
    const h = await open(keysView(key(1)))
    const list = h.core.view({ kind: "full", object: TASK })
    list.subscribe(() => {})
    await settle()
    h.fake.mode = "manual"
    const v = h.fake.insert(TASK, taskValues(79))
    emit(h, change("create", key(79), v))
    await closeBatch()
    expect(h.fake.pending).toHaveLength(1)
    const { epochs } = coreInternals(h.core)
    h.core.commit(
      (w) =>
        w.apply(TASK, { rows: [], absent: [key(79)] }, epochs.next(), null),
      h.core.token()
    )
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    expect(list.getSnapshot().hasNewRows).toBe(false)
    const again = h.fake.edit(TASK, key(79), { title: "again" })
    emit(h, change("update", key(79), again))
    await closeBatch()
    expect(list.getSnapshot().hasNewRows).toBe(true)
  })

  it("re-reads the section of a mounted owner when the header version grows", async () => {
    const h = await open(keysView(key(1)))
    const lines = [{ ref: key(900), qty: 1, lineNumber: 1 }]
    h.fake.setLines(TASK, key(1), "lines", lines)
    const section = h.core.view({
      kind: "section",
      object: TASK,
      owner: key(1),
      section: "lines",
    })
    section.subscribe(() => {})
    await settle()
    const from = h.fake.requests.length
    const next = [{ ref: key(901), qty: 2, lineNumber: 1 }]
    const version = h.fake.setLines(TASK, key(1), "lines", next)
    emit(h, change("update", key(1), version))
    await closeBatch()
    const requests = requestsSince(h, from)
    // Один запит: читання шапки приймачем, рядки ТЧ і (рядок 22) частина шапки
    // самої ТЧ — число запитів те саме, частин на одну більше.
    expect(requests).toEqual([3])
    expect(JSON.stringify(section.getSnapshot().section?.lines)).toContain(
      key(901)
    )
  })

  it("on invalidate re-reads the visible views of the object in one request and marks the invisible ones needsRefresh", async () => {
    const h = await open(keysView(key(1)))
    await h.core.preload({ kind: "full", object: TASK })
    const lines = [{ ref: key(900), qty: 1, lineNumber: 1 }]
    h.fake.setLines(TASK, key(1), "lines", lines)
    h.core
      .view({ kind: "section", object: TASK, owner: key(1), section: "lines" })
      .subscribe(() => {})
    await settle()
    const from = h.fake.requests.length
    emit(h, {
      id: String(++seq),
      object: task.id,
      op: "invalidate",
    })
    await closeBatch()
    expect(requestsSince(h, from)).toHaveLength(1)
    expect(
      h.core.view({ kind: "full", object: TASK }).getSnapshot()
    ).toMatchObject({
      needsRefresh: true,
    })
  })
})

// `client-data.md` «Ціль і вимога»: `needsRefresh`, поставлений механізмом свіжості невидимому вигляду,
// означає «склад не підтверджено» — перехід у видимість читає вигляд рівно
// раз. Той самий прапор з іншої причини (банер нових рядків, `client-data.md` «Стани рядка й правило стабільності», «Правило стабільності») лишається
// за `refresh()` користувача.
describe("a view marked needsRefresh while invisible", () => {
  const full: ViewSpec = { kind: "full", object: TASK }
  const invisibleFull = async () => {
    const h = await open(keysView(key(1)))
    const handle = h.core.view(full)
    handle.subscribe(() => {})
    h.core.setVisible(full, false)
    await settle()
    return { ...h, handle }
  }

  it("reads once on becoming visible after the receiver marked it", async () => {
    const h = await invisibleFull()
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    const from = h.fake.requests.length
    h.core.setVisible(full, true)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(1)
    h.core.setVisible(full, false)
    h.core.setVisible(full, true)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(1)
  })

  // Вимога одна для всіх виглядів об'єкта: хвіст, якого не взято, бо вигляд
  // тим часом сховали, її не знімає.
  it("keeps the requirement of a view visible at the invalidate that turns invisible before its tail", async () => {
    const h = await open(full)
    h.fake.mode = "manual"
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    // Вигляд у польоті: лише хвіст.
    expect(h.fake.pending).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    h.core.setVisible(full, false)
    h.fake.mode = "auto"
    const from = h.fake.requests.length
    h.fake.take(0).answer()
    await settle()
    expect(requestsSince(h, from)).toHaveLength(0)
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    h.core.setVisible(full, true)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
  })

  it("does not read again on a second transition while the read that lifts the requirement is in flight", async () => {
    const h = await invisibleFull()
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    h.fake.mode = "manual"
    const from = h.fake.requests.length
    h.core.setVisible(full, true)
    await settle()
    h.core.setVisible(full, false)
    h.core.setVisible(full, true)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    expect(requestsSince(h, from)).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
  })

  it("keeps the requirement over a page read: a page confirms only itself", async () => {
    const window: ViewSpec = { kind: "window", object: TASK }
    const h = await open(window, 5, undefined, undefined, undefined, {
      windowPage: 2,
    })
    h.core.setVisible(window, false)
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    const from = h.fake.requests.length
    h.handle.loadAfter()
    await settle()
    expect(requestsSince(h, from)).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    h.core.setVisible(window, true)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(2)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
  })

  it("does not read on becoming visible for needsRefresh of another reason", async () => {
    const h = await invisibleFull()
    const view = h.core.activeViews(TASK).find((v) => v.spec === full)
    // Без вигляду `markViews` позначив би всі.
    expect(view).toBeDefined()
    h.core.commit(
      (w) => w.markViews(TASK, { needsRefresh: true }, view),
      h.core.token()
    )
    const from = h.fake.requests.length
    h.core.setVisible(full, true)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(0)
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
  })
})

// Подія лише ставить вимогу, а коли її читати, вирішує строк вигляду
// (`client-data.md` «Строк і такт»).
describe("an invalidate over a view that must not be read at once", () => {
  const full: ViewSpec = { kind: "full", object: TASK }
  const invalidate = async (h: Harness) => {
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
  }
  const rowReads = (h: Harness, from: number) =>
    h.fake.log.filter((r) => r.request >= from && r.query).length

  // Рядок 28 §5.14 спеки ядра: сигнал чекає паузи збоїв, дія користувача — ні.
  it.each(["the end of the pause", "refresh()"] as const)(
    "in the failure pause it is read only at %s, in one read",
    async (by) => {
      const h = await open(full)
      h.fake.mode = "manual"
      void h.core.revalidate(TASK, { visibleOnly: true })
      await settle()
      h.fake.take(0).fail("command.unavailable")
      h.fake.mode = "auto"
      await settle()
      const pause = failurePause(1, DEFAULT_CORE_LIMITS.revalidateIntervalMs)
      expect(pause).toBeGreaterThan(QUIET_MS)
      const from = h.fake.requests.length
      const logged = h.log.length
      await invalidate(h)
      expect(rowReads(h, from)).toBe(0)
      expect(h.handle.getSnapshot().staleComposition).toBe(true)
      // Сплеск рахує вигляди, яким подія поставила вимогу, у її мить.
      expect(
        h.log.slice(logged).filter((e) => e.kind === "revalidate-burst")
      ).toEqual([{ kind: "revalidate-burst", objects: 1, views: 1 }])
      if (by === "refresh()") h.handle.refresh()
      else {
        await vi.advanceTimersByTimeAsync(pause - QUIET_MS - 1)
        await settle()
        expect(rowReads(h, from)).toBe(0)
        await vi.advanceTimersByTimeAsync(1)
      }
      await settle()
      expect(rowReads(h, from)).toBe(1)
      expect(h.handle.getSnapshot()).toMatchObject({ status: "ready" })
      expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    }
  )

  it("in the pause of discarded answers it is read once per pause, with no error", async () => {
    const [abandoned, current] = ["a".repeat(64), "b".repeat(64)]
    const h = await open(full, 3, undefined, undefined, (fake) => {
      fake.epoch = abandoned
    })
    h.fake.epoch = current
    h.handle.refresh()
    await settle()
    await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.revalidateIntervalMs)
    await settle()
    expect(h.inspect.versionEpochs()).toMatchObject({ current, discards: 0 })
    const statuses: string[] = []
    h.handle.subscribe(() => statuses.push(h.handle.getSnapshot().status))
    h.fake.epoch = abandoned
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.inspect.versionEpochs().discards).toBe(1)
    const from = h.fake.requests.length
    await invalidate(h)
    await vi.advanceTimersByTimeAsync(DISCARD_PAUSE_MS - QUIET_MS - 1)
    await settle()
    expect(rowReads(h, from)).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(rowReads(h, from)).toBe(1)
    h.fake.epoch = current
    await vi.advanceTimersByTimeAsync(2 * DISCARD_PAUSE_MS - 1)
    await settle()
    expect(rowReads(h, from)).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await settle()
    expect(rowReads(h, from)).toBe(2)
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    expect(statuses).not.toContain("error")
  })

  // Сигнал не змінює складу й прокрутки показаного списку (ADR-0080).
  it.each(["during refresh()", "without a load"] as const)(
    "over a shown window %s it keeps the composition: one system re-read, the new row under the banner",
    async (when) => {
      const h = await open({ kind: "window", object: TASK })
      const loading = when === "during refresh()"
      const chains = new Set<number | undefined>()
      h.handle.subscribe(() => chains.add(h.handle.getSnapshot().chain))
      const started: string[] = []
      h.inspect.watchAttempts((event) => {
        if (event.phase === "started") started.push(event.site)
      })
      if (loading) {
        h.fake.hold = (r) => isPage(r)
        h.handle.refresh()
      }
      await settle()
      h.fake.insert(TASK, taskValues(50))
      await invalidate(h)
      if (loading) {
        expect(started).toEqual(["M5"])
        h.fake.hold = undefined
        const load = h.fake.take(isPage)
        load.answer(load.issuedAt)
        await settle()
      }
      const snap = h.handle.getSnapshot()
      expect(started).toEqual(loading ? ["M5", "R13"] : ["R13"])
      expect([...chains].filter((n) => n !== 1)).toEqual(loading ? [2] : [])
      expect(keysIn(snap)).toEqual([key(1), key(2), key(3)])
      expect(snap).toMatchObject({ status: "ready", hasNewRows: true })
      expect(snap.staleComposition).toBeUndefined()
    }
  )

  it("during the first load of a window the load repeats itself once and shows the new row in its place", async () => {
    const h = await open(keysView(key(3)))
    h.fake.hold = (r) => isPage(r)
    const view = h.core.view({ kind: "window", object: TASK })
    const started: string[] = []
    h.inspect.watchAttempts((event) => {
      if (event.phase === "started" && event.kind === "load")
        started.push(event.site)
    })
    view.subscribe(() => {})
    await settle()
    h.fake.insert(TASK, taskValues(0))
    await invalidate(h)
    const load = h.fake.take(isPage)
    h.fake.hold = undefined
    const from = h.fake.log.length
    load.answer(load.issuedAt)
    await settle()
    expect(started).toEqual(["M1", "M7"])
    expect(h.fake.log.slice(from).filter(isPage)).toHaveLength(1)
    expect(keysIn(view.getSnapshot())).toEqual([key(0), key(1), key(2), key(3)])
    expect(view.getSnapshot()).toMatchObject({
      status: "ready",
      hasNewRows: false,
    })
  })
})

describe("forward compatibility and topics", () => {
  const invalidated = async (payload: unknown, topic = channel) => {
    const h = await open(keysView(key(1)))
    emit(h, payload, topic)
    await closeBatch()
    return requestsSince(h, h.from).length
  }

  it("treats an unknown op as invalidate of the topic object", async () => {
    expect(
      await invalidated({ ...change("update", key(1), 1), op: "teleport" })
    ).toBe(1)
  })

  it("treats an extra field as invalidate", async () => {
    expect(
      await invalidated({ ...change("update", key(1), 1), extra: 1 })
    ).toBe(1)
  })

  it("treats an unparsable message of a change channel as invalidate, not as a drop", async () => {
    expect(await invalidated("garbage")).toBe(1)
  })

  it("takes a payload for another object as invalidate of the topic object, before judging that object", async () => {
    const other = "00000000-0000-4000-8000-0000000000ff"
    expect(
      await invalidated({ ...change("update", key(1), 1), object: other })
    ).toBe(1)
  })

  it("ignores a rights or user topic and a change topic outside the subscriptions: 0 requests", async () => {
    const h = await open(keysView(key(1)))
    // Строк сигналу прав був би одразу: тиша нижче — не джитер.
    vi.spyOn(Math, "random").mockReturnValue(0)
    // Канали прав, яких ядро не тримає: чужий користувач і скоуп поза знімком.
    h.deliver(`simetra-user:${OTHER_USER}`, { id: "5", op: "rights" })
    h.deliver(
      channelTopic({
        kind: "rights",
        scopeKindId: SCOPE_KIND_ID,
        scope: "00000000-0000-4000-8000-0000000000e1",
      }),
      { id: "6" }
    )
    h.deliver(
      channelTopic({
        kind: "changes",
        scopeKindId: SCOPE_KIND_ID,
        scope: "00000000-0000-4000-8000-0000000000e1",
        object: task.id,
      }),
      change("create", key(60), 9)
    )
    h.deliver("not-a-topic", change("create", key(61), 9))
    await closeBatch()
    await vi.advanceTimersByTimeAsync(RIGHTS_JITTER_MS)
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(0)
  })
})

describe("flow control", () => {
  it("merges the batches closed while a read is in flight into one request after it settles", async () => {
    const h = await open(keysView(key(1)))
    h.fake.mode = "manual"
    const v1 = h.fake.edit(TASK, key(1), { title: "a" })
    emit(h, change("update", key(1), v1))
    await closeBatch()
    expect(h.fake.pending).toHaveLength(1)
    // Нові ключі: відповідь у польоті їх не покриває, тож відлунням вони не є.
    for (let i = 0; i < 3; i++) {
      const v = h.fake.insert(TASK, taskValues(60 + i))
      emit(h, change("create", key(60 + i), v))
      await closeBatch()
    }
    await vi.advanceTimersByTimeAsync(5000)
    expect(requestsSince(h, h.from)).toHaveLength(1)
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(2)
    expect(
      keyReadsSince(h, h.from).at(-1)!.query &&
        keysOf(keyReadsSince(h, h.from).at(-1)!.query)
    ).toHaveLength(3)
  })

  it("writes the key answer of one object without waiting for the whole re-read of another object of the batch", async () => {
    // Два об'єкти одного скоупу: у пачці — ключ першого й `invalidate` другого.
    // Повний вигляд другого читається сторінками по одному рядку, тож його
    // перечитування триває довше за перший запит пачки.
    const entries = [0, 1].map((i) =>
      catalogEntry({
        id: `00000000-0000-4000-8000-${String(6000 + i).padStart(12, "0")}`,
        name: `Pair${i}`,
        kindLabel: `pair${i}`,
        table: { schema: "public", name: `pair${i}` },
        tabularSections: [],
      })
    )
    const [first, second] = entries as [CatalogEntry, CatalogEntry]
    const transport = createFakeSignalTransport()
    const h = setup({
      rightsSnapshot: true,
      signals: transport,
      objects: [org, ...entries],
      limits: { fullPageSize: 1 },
    })
    h.fake.rightsSnapshot = {
      userId: USER,
      scopeSets: [{ scopeKind: SCOPE_KIND_ID, scope: S }],
      rights: entries.map((e) => ({ ...read, object: e.kindLabel })),
      members: [],
      heldContainers: [],
      dimensionValues: [],
    }
    h.fake.rightsVersion = "1".repeat(64)
    const A = `Catalog.${first.name}`
    const B = `Catalog.${second.name}`
    h.fake.insert(A, taskValues(1))
    h.fake.insert(B, taskValues(1))
    h.fake.insert(B, taskValues(2))
    const view = h.core.view({ kind: "keys", object: A, keys: [key(1)] })
    view.subscribe(() => {})
    h.core.view({ kind: "full", object: B }).subscribe(() => {})
    await settle()
    const topic = (e: CatalogEntry) =>
      channelTopic({
        kind: "changes",
        scopeKindId: SCOPE_KIND_ID,
        scope: S,
        object: e.id,
      })
    h.fake.mode = "manual"
    const v = h.fake.edit(A, key(1), { title: "fresh" })
    transport.emit(topic(first), {
      id: String(++seq),
      object: first.id,
      op: "update",
      keys: { id: key(1) },
      row_ver: v,
    })
    transport.emit(topic(second), {
      id: String(++seq),
      object: second.id,
      op: "invalidate",
    })
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    await settle()
    // Перший запит пачки: ключ першого й перша сторінка другого.
    while (h.fake.pending.length > 0) h.fake.take().answer()
    await settle()
    // Наступна сторінка другого об'єкта ще в польоті.
    expect(h.fake.pending.some((r) => r.object === B)).toBe(true)
    expect(view.getSnapshot().rows[0]).toMatchObject({
      values: { title: "fresh" },
    })
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
  })

  it("sends nothing on a hidden tab, marks needsRefresh and reads once on resume()", async () => {
    const h = await open(keysView(key(1)))
    h.core.suspend()
    const v = h.fake.edit(TASK, key(1), { title: "hidden" })
    emit(h, change("update", key(1), v))
    await closeBatch()
    await vi.advanceTimersByTimeAsync(5000)
    expect(requestsSince(h, h.from)).toHaveLength(0)
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    h.core.resume()
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(1)
    expect(h.handle.getSnapshot().rows[0]).toMatchObject({
      values: { title: "hidden" },
    })
  })

  // Діагностика каже, що пачка читає: на прихованій вкладці — нічого.
  it("reports no re-read and no burst for an invalidate on a hidden tab, and reads once on resume()", async () => {
    const h = await open(keysView(key(1)))
    const seen: number[] = []
    h.inspect.watchSignalReads((_, signal) => seen.push(signal.views.length))
    h.core.suspend()
    const logged = h.log.length
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    expect(seen).toEqual([0])
    expect(
      h.log.slice(logged).filter((e) => e.kind === "revalidate-burst")
    ).toEqual([])
    expect(requestsSince(h, h.from)).toHaveLength(0)
    h.core.resume()
    await settle()
    expect(requestsSince(h, h.from)).toHaveLength(1)
  })

  // `client-data.md` «Ціль і вимога» і спека якості клієнта §5.3: вимога, що лишилась після читання, яке летіло,
  // коли вкладку сховали, — гілка невидимого вигляду: на прихованій вкладці
  // 0 запитів і `needsRefresh`, на `resume()` — одне читання, що її знімає.
  it.each(["system re-read", "first load"] as const)(
    "a %s in flight when a hidden-tab batch raised the requirement: nothing on the hidden tab, one read on resume()",
    async (what) => {
      const h = await open(keysView(key(3)))
      h.fake.mode = "manual"
      const view =
        what === "first load" ? h.core.view(keysView(key(1), key(2))) : h.handle
      if (what === "first load") view.subscribe(() => {})
      else void h.core.revalidate(TASK, { visibleOnly: true })
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      h.core.suspend()
      const v = h.fake.edit(TASK, key(3), { title: "hidden" })
      emit(h, change("update", key(3), v))
      await closeBatch()
      const from = h.fake.requests.length
      h.fake.mode = "auto"
      h.fake.deliverAll()
      await vi.advanceTimersByTimeAsync(5000)
      await settle()
      expect(requestsSince(h, from)).toHaveLength(0)
      expect(view.getSnapshot().needsRefresh).toBe(true)
      expect(view.getSnapshot().staleComposition).toBe(true)
      h.core.resume()
      await settle()
      expect(requestsSince(h, from)).toHaveLength(1)
      expect(view.getSnapshot().staleComposition).toBeUndefined()
      // `needsRefresh` прихованої вкладки — вивід із вимоги: те саме
      // читання знімає обидва.
      expect(view.getSnapshot().needsRefresh).toBe(false)
    }
  )

  it("writes and sends nothing after dispose of the session", async () => {
    const h = await open(keysView(key(1)))
    const v = h.fake.edit(TASK, key(1), { title: "late" })
    emit(h, change("update", key(1), v))
    h.core.close("disposed")
    await closeBatch()
    // Прямий виклик обробника: закритий фейк нікому нічого не доставляє.
    h.deliver(channel, change("update", key(1), v + 1))
    h.deliver(channel, change("create", key(40), 9))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(0)
    expect(h.log.filter((e) => e.kind === "late-response")).toEqual([])
    expect(h.inspect.rowCount()).toBe(0)
  })
})

describe("purge of a pair", () => {
  const purge = (h: Awaited<ReturnType<typeof open>>, scope: string) =>
    h.core.commit((w) => w.purge(TASK, { scope }), h.core.token())
  const twoScopes = async (limits?: Partial<CoreLimits>) => {
    // Рядки на сервері вже до монтування: `hasNewRows` починається з `false`.
    const h = await open(
      { kind: "full", object: TASK },
      0,
      undefined,
      [S, S2],
      (fake) => {
        fake.insert(TASK, taskValues(1))
        fake.insert(TASK, taskValues(2, { org: S2 }))
      },
      limits
    )
    return { ...h, from: h.fake.requests.length }
  }

  it("drops the unclosed batch of the pair, and still reads a key of another pair of the object", async () => {
    const h = await twoScopes()
    const v1 = h.fake.insert(TASK, taskValues(10))
    const v2 = h.fake.insert(TASK, taskValues(11, { org: S2 }))
    emit(h, change("create", key(10), v1), channelOf(S))
    emit(h, change("create", key(11), v2), channelOf(S2))
    expect(purge(h, S)).toBe(true)
    await closeBatch()
    const keys = keyReadsSince(h, h.from).flatMap((r) => keysOf(r.query))
    expect(keys).toEqual([key(11)])
  })

  it("drops the batch waiting behind a read in flight", async () => {
    const h = await twoScopes()
    h.fake.mode = "manual"
    const v12 = h.fake.insert(TASK, taskValues(12))
    emit(h, change("create", key(12), v12), channelOf(S))
    await closeBatch()
    const v13 = h.fake.insert(TASK, taskValues(13))
    emit(h, change("create", key(13), v13), channelOf(S))
    await closeBatch()
    purge(h, S)
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    const keys = keyReadsSince(h, h.from).flatMap((r) => keysOf(r.query))
    expect(keys).toEqual([key(12)])
    // Ключ 13 пари S не записано й не підказано як новий.
    expect(h.handle.getSnapshot().hasNewRows).toBe(false)
    expect(h.handle.getSnapshot().rows.map((r) => r.key)).not.toContain(key(13))
  })

  it("drops a min-version re-read waiting out its pause: 0 requests after the purge", async () => {
    const h = await twoScopes()
    const served = h.fake.edit(TASK, key(1), { title: "v" })
    emit(h, change("update", key(1), served + 1), channelOf(S))
    await closeBatch()
    const sent = h.fake.requests.length
    purge(h, S)
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(h.fake.requests.length).toBe(sent)
  })

  // Відповідь, що стартувала до purge, лягає, коли вигляд уже знову тримає
  // ключ з новішого читання: правило «0 записів і 0 запитів після purge»
  // стосується й кроку 4 (мінімальна версія), не лише запису рядка.
  // Спільний хід: відповідь на сигнал з версією, якої сервер не має, стартує
  // до `disturb` і лягає після нього.
  const lateMinVersionAnswer = async (
    limits: Partial<CoreLimits> | undefined,
    disturb: (purge: (t: Parameters<Writer["purge"]>[1]) => void) => void
  ) => {
    const h = await twoScopes(limits)
    const served = h.fake.edit(TASK, key(1), { title: "v" })
    h.fake.mode = "manual"
    emit(h, change("update", key(1), served + 1), channelOf(S))
    await closeBatch()
    const old = h.fake.take(
      (r) => keysOf(r.query).length > 0 && keysOf(r.query)[0] === key(1)
    )
    disturb((t) => h.core.commit((w) => w.purge(TASK, t), h.core.token()))
    h.handle.refresh()
    await settle()
    h.fake.deliverAll()
    await settle()
    expect(h.handle.getSnapshot().rows.map((r) => r.key)).toContain(key(1))
    const sent = h.fake.requests.length
    old.answer()
    await settle()
    // Читання, поставлене відповіддю в чергу, чекає ручного режиму.
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    // Лише дрібний зсув: тік планувальника (60 с) не повинен виручати.
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    await settle()
    return { h, served, sent }
  }
  const markOf = (h: Harness) =>
    coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))?.stale.minVersion

  it.each([
    { what: "pair", target: { scope: S } },
    { what: "key", target: { keys: [key(1)] } },
    // Надгробок ключа витіснено, новіший надгробок пари (другий purge) — ні.
    {
      what: "pair with the key tombstone evicted",
      target: { scope: S },
      limits: { tombstonesMax: 2 },
      after: [{ scope: S }, { keys: [key(5)] }],
    },
  ] as const)(
    "a min-version answer that started before a purge of the $what (a tombstone is alive) sets no mark and sends no re-read",
    async (c) => {
      const { h, sent } = await lateMinVersionAnswer(
        "limits" in c ? c.limits : undefined,
        (purge) => {
          purge(c.target)
          for (const t of "after" in c ? (c.after ?? []) : []) purge(t)
        }
      )
      expect(h.fake.requests.length).toBe(sent)
      expect(markOf(h)).toBeUndefined()
      expect(
        h.handle.getSnapshot().rows.find((r) => r.key === key(1))?.state
      ).not.toBe("stale")
    }
  )

  // Лишився тільки горизонт кошиків: надгробка немає, тож «purge» це чи хибний
  // збіг кошика — невідомо. Реакція сховища (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»): сховати значення
  // й перечитати ключ без мінімальної версії; позначка, яку purge зробив би
  // нездійсненною, лишилась би без строку (#374).
  it.each([
    {
      what: "both tombstones of the key and the pair evicted",
      limits: { tombstonesMax: 2 },
      disturb: (purge: (t: Parameters<Writer["purge"]>[1]) => void) => {
        purge({ scope: S })
        purge({ keys: [key(5)] })
        purge({ keys: [key(6)] })
        purge({ keys: [key(7)] })
      },
    },
    // Один кошик: витіснення чужого надгробка піднімає горизонт і ключа 1,
    // хоча його власного надгробка й надгробка його пари ніколи не було.
    {
      what: "a foreign tombstone evicted from the shared bucket (no tombstone of the key or pair)",
      limits: { tombstonesMax: 1, horizonBuckets: 1 },
      disturb: (purge: (t: Parameters<Writer["purge"]>[1]) => void) => {
        purge({ keys: [key(5)] })
        purge({ keys: [key(6)] })
      },
    },
  ])(
    "a min-version answer that started before a horizon-only purge ($what) re-reads the key without a mark and shows the server version before a tick",
    async (c) => {
      const { h, served, sent } = await lateMinVersionAnswer(
        c.limits,
        c.disturb
      )
      expect(markOf(h)).toBeUndefined()
      const reads = keyReadsSince(h, sent)
      // Одне читання ключа: дочитування «хвоста», не повтор сигналу.
      expect(reads.map((r) => keysOf(r.query))).toEqual([[key(1)]])
      expect(requestsSince(h, sent)).toHaveLength(1)
      const row = h.handle.getSnapshot().rows.find((r) => r.key === key(1))
      expect(row?.state).not.toBe("stale")
      expect(row).toMatchObject({ version: served, values: { title: "v" } })
      expect(h.fake.row(TASK, key(1))?.version).toBe(served)
    }
  )
})

describe("a failed key read", () => {
  it("is not lost: the views of the object are re-read at once without a refresh banner, and the failure is logged", async () => {
    const h = await open(keysView(key(1)))
    h.fake.mode = "manual"
    const v = h.fake.edit(TASK, key(1), { title: "x" })
    emit(h, change("update", key(1), v))
    await closeBatch()
    h.fake.take(0).fail("command.unavailable")
    await settle()
    // Свіжість веде вимога, а не збережений банер: він пережив би й успішне
    // перечитування і тримав би «Зберегти» картки вимкненим.
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    expect(h.log.some((e) => e.kind === "listener-failed")).toBe(true)
    // Склад не підтверджено: вимогу читає строк «зараз», і лише раз — перехід
    // у видимість після успіху нового читання не дає.
    expect(h.fake.pending).toHaveLength(1)
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    const from = h.fake.requests.length
    h.core.setVisible(keysView(key(1)), false)
    h.core.setVisible(keysView(key(1)), true)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(0)
  })
})

const EA = "a".repeat(64)
const EB = "b".repeat(64)

describe("version epochs", () => {
  // Сесія переходить на епоху B через читання іншого ключа: рядок ключа 1
  // лишається в епосі A з позначкою «не доведено».
  async function switched() {
    // Перемикання епохи ставить перечитування виглядів у випадковий момент
    // вікна: тест тримає його далеко, щоб рахувати лише запити сигналу.
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    const h = harness()
    h.fake.epoch = EA
    seed(h.fake, 1, 2)
    const handle = h.core.view(keysView(key(1)))
    handle.subscribe(() => {})
    await settle()
    h.fake.epoch = EB
    h.core.view(keysView(key(2))).subscribe(() => {})
    await settle()
    return { ...h, handle, from: h.fake.requests.length }
  }

  it("does not take a row of another version epoch for an echo, and writes the answer with its own epoch", async () => {
    const h = await switched()
    expect(
      coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))
    ).toMatchObject({ versionEpoch: EA })
    const stored = h.fake.row(TASK, key(1))!.version
    emit(h, change("update", key(1), stored))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(1)
    expect(
      coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))
    ).toMatchObject({ versionEpoch: EB })
  })

  it("does not take a row of the current epoch that waits for the proof after a switch for an echo", async () => {
    const h = await switched()
    // Рядок ключа 2 прочитано в епосі B, але читання почалось до перемикання:
    // позначка перемикання на ньому лишається, тож сигнал його перечитує.
    const stored = h.fake.row(TASK, key(2))!.version
    emit(h, change("update", key(2), stored))
    await closeBatch()
    expect(requestsSince(h, h.from)).toHaveLength(1)
  })

  it("discards the answer of an abandoned epoch that carries no rows: the key is not removed", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    const h = harness()
    h.fake.epoch = EA
    seed(h.fake, 1, 2)
    const handle = h.core.view(keysView(key(1)))
    handle.subscribe(() => {})
    await settle()
    const stored = h.fake.row(TASK, key(1))!.version
    // Читання за ключем летить, сервер уже видалив рядок.
    h.fake.mode = "manual"
    h.fake.remove(TASK, key(1))
    emit(h, change("delete", key(1), stored))
    await closeBatch()
    expect(h.fake.pending).toHaveLength(1)
    const old = h.fake.take(0)
    // Сесія переходить на епоху B іншим читанням.
    h.fake.epoch = EB
    h.core.view(keysView(key(2))).subscribe(() => {})
    await settle()
    h.fake.take(0).answer()
    await settle()
    expect(h.inspect.versionEpochs().current).toBe(EB)
    // Відповідь без рядків із покинутої епохи A.
    h.fake.epoch = EA
    old.answer()
    await settle()
    expect(handle.getSnapshot().rows[0]!.state).not.toBe("removed")
  })

  it("takes a row proved in the current epoch with a version not below row_ver for an echo", async () => {
    const h = await switched()
    // Читання, що почалось після перемикання, доводить рядки поточної епохи.
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const from = h.fake.requests.length
    const stored = h.fake.row(TASK, key(1))!.version
    emit(h, change("update", key(1), stored))
    await closeBatch()
    expect(requestsSince(h, from)).toHaveLength(0)
  })

  // Після перемикання на B кожна відповідь покинутої A відкидається:
  // перечитування доводять сесію до межі відкинутих (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій»).
  async function exhaust(h: Awaited<ReturnType<typeof switched>>) {
    h.fake.epoch = EA
    for (let i = 0; i < 4 * DISCARDS_MAX; i++) {
      if (h.inspect.versionEpochs().unavailable) break
      h.handle.refresh()
      await vi.advanceTimersByTimeAsync(60_000)
      await settle()
    }
    expect(h.inspect.versionEpochs().unavailable).toBe(true)
  }

  it("starts no read by a signal after the discard limit: 0 requests for a key or an invalidate", async () => {
    const h = await switched()
    await exhaust(h)
    const from = h.fake.requests.length
    const version = h.fake.edit(TASK, key(1), { title: "late" })
    emit(h, change("update", key(1), version))
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(0)
  })

  // Зупинка збору — наслідок осідання за межею, а не допуск: читання
  // пачки відмовив би й шлюз, але зупинка береже й не-читальні ефекти пачки —
  // діагностику сигналу, сплеск і вимогу «склад не підтверджено» виглядам.
  it("collects no signal after the discard limit: no signal read, no burst, no requirement", async () => {
    const h = await switched()
    await exhaust(h)
    const seen: string[] = []
    h.inspect.watchSignalReads((object, signal) => {
      if (signal.by === "batch") seen.push(object)
    })
    const logged = h.log.length
    const version = h.fake.edit(TASK, key(1), { title: "late" })
    emit(h, change("update", key(1), version))
    emit(h, { id: String(++seq), object: task.id, op: "invalidate" })
    await closeBatch()
    await settle()
    expect(seen).toEqual([])
    expect(
      h.log.slice(logged).filter((e) => e.kind === "revalidate-burst")
    ).toEqual([])
    expect(
      h.inspect
        .sync()
        .flatMap((state) => state.requirements)
        .filter((r) => r.kind === "composition-unconfirmed")
    ).toEqual([])
  })

  it("drops the batch waiting behind a read in flight once the discard limit is reached", async () => {
    const h = await switched()
    h.fake.mode = "manual"
    h.fake.epoch = EA
    // Межа без одного відкинутого проходу: відкинута відповідь повторюється
    // після паузи, кожен повтор — ще один прохід. Системне перечитування, а не
    // `refresh()`: його повтор — строк планувальника, який межа знімає.
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    for (let i = 0; i < 1000; i++) {
      if (h.inspect.versionEpochs().discards === DISCARDS_MAX - 1) break
      if (h.fake.pending.length > 0) h.fake.take(0).answer()
      else await vi.advanceTimersByTimeAsync(50)
      await settle()
    }
    expect(h.inspect.versionEpochs().discards).toBe(DISCARDS_MAX - 1)
    // Повтор відкинутої відповіді вигляду вже летить.
    const retried = h.fake.pending.length
    // Читання за сигналом у польоті, друга пачка чекає за ним.
    const stored = h.fake.row(TASK, key(1))!.version
    emit(h, change("update", key(1), stored + 1))
    await closeBatch()
    expect(h.fake.pending).toHaveLength(retried + 1)
    emit(h, change("update", key(1), stored + 2))
    await closeBatch()
    expect(h.fake.pending).toHaveLength(retried + 1)
    const from = h.fake.requests.length
    // Відповіді покинутої A — останній відкинутий прохід.
    h.fake.deliverAll()
    await settle()
    expect(h.inspect.versionEpochs().unavailable).toBe(true)
    await vi.advanceTimersByTimeAsync(10_000)
    await settle()
    expect(requestsSince(h, from)).toHaveLength(0)
  })
})

describe("own mutation in the journal", () => {
  it("keeps the queue and the state of the key when a signal re-reads it", async () => {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = await open(keysView(key(1)), 3, (fake) => ({
      ...fake.server,
      run: async (request) => {
        await held
        return fake.server.run(request)
      },
    }))
    const m = h.core.update(
      TASK,
      key(1),
      { title: "mine" },
      { expectedVersion: h.fake.row(TASK, key(1))!.version }
    )
    await settle()
    const v = h.fake.edit(TASK, key(1), { title: "theirs" })
    emit(h, change("update", key(1), v))
    await closeBatch()
    // Показується підтверджене значення з сервера, а мутація лишається в черзі.
    expect(h.handle.getSnapshot().rows[0]).toMatchObject({
      state: "pending",
      values: { title: "theirs" },
      mutation: { id: m.id },
    })
    expect(h.inspect.mutations()).toHaveLength(1)
    release()
    await settle()
  })
})

// Несумісний об'єкт у пачці (`docs/architecture/client-data.md` «Звірка
// сумісності й контракт сесії»): ключі відмовляє шлюз (K1, K2), а гілки
// прихованої вкладки й цілого об'єкта стереже іменована перевірка приймача — ні
// позначок виглядів, ні діагностики, ні сплеску (рішення архітекторки
// 25.11). Контроль — та сама пачка над сумісним об'єктом.
describe("a stale-client object in a signal batch", () => {
  it.each([
    ["on a hidden tab", "hidden"],
    ["invalidated whole", "whole"],
    ["of changed keys", "keys"],
  ] as const)(
    "a batch %s: nothing for the stale object, the effects for the live one",
    async (_, branch) => {
      for (const stale of [false, true]) {
        const h = await open(keysView(key(1)))
        const seen: string[] = []
        h.inspect.watchSignalReads((object, signal) => {
          if (signal.by === "batch") seen.push(object)
        })
        if (stale) h.core.staleClient(TASK)
        await settle()
        if (branch === "hidden") h.core.suspend()
        const logged = h.log.length
        const from = h.fake.log.length
        const v = h.fake.edit(TASK, key(1), { title: "changed" })
        emit(
          h,
          branch === "whole"
            ? { id: String(++seq), object: task.id, op: "invalidate" }
            : change("update", key(1), v)
        )
        await closeBatch()
        const bursts = h.log
          .slice(logged)
          .filter((e) => e.kind === "revalidate-burst")
        const taskReads = h.fake.log
          .slice(from)
          .filter((r) => r.query?.object.name === "Task")
        const label = `${branch}, stale: ${stale}`
        if (stale) {
          expect(seen, label).toEqual([])
          expect(bursts, label).toEqual([])
          expect(taskReads, label).toEqual([])
          expect(h.handle.getSnapshot().needsRefresh, label).toBe(false)
        } else {
          expect(seen, label).toEqual([TASK])
          if (branch === "hidden") {
            expect(taskReads, label).toEqual([])
            expect(h.handle.getSnapshot().needsRefresh, label).toBe(true)
          } else {
            expect(bursts, label).toHaveLength(1)
            expect(taskReads, label).toHaveLength(1)
          }
        }
      }
    }
  )
})

describe("signals of the rights channels", () => {
  const scopeRights = channelTopic({
    kind: "rights",
    scopeKindId: SCOPE_KIND_ID,
    scope: S,
  })
  const globalRights = channelTopic({
    kind: "rights",
    scopeKindId: ZERO_UUID,
    scope: ZERO_UUID,
  })
  const userChannel = channelTopic({ kind: "user", userId: USER })
  const rightsReads = (h: Harness) => h.fake.rightsLog.length
  const rightsRequirement = (h: Harness) =>
    h.inspect
      .sync()
      .find((s) => s.target.kind === "service" && s.target.service === "rights")
      ?.requirements.find((r) => r.kind === "rights-unconfirmed")
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }
  // Права на S зникли: сервер віддає знімок без скоупу.
  const revoke = (h: Harness) => {
    h.fake.rightsSnapshot = {
      ...h.fake.rightsSnapshot,
      scopeSets: [],
      rights: [],
    }
    h.fake.rightsVersion = "2".repeat(64)
  }

  it.each([
    [0, 0],
    [0.9999, RIGHTS_JITTER_MS - 1],
  ])(
    "random %s: the first rights read comes %s ms after the signal, a requirement and no own timer",
    async (random, at) => {
      const h = await open(keysView(key(1)))
      vi.spyOn(Math, "random").mockReturnValue(random)
      const before = rightsReads(h)
      emit(h, { id: "r1" }, scopeRights)
      await settle()
      if (at > 0) {
        await advance(at - 1)
        expect(rightsReads(h)).toBe(before)
        await advance(1)
      }
      expect(rightsReads(h)).toBe(before + 1)
      // Лише знімок: рядків сигнал прав не читає.
      expect(keyReadsSince(h, h.from)).toHaveLength(0)
    }
  )

  it("a stream of signals every 500 ms for 10 s: the first rights read is not later than RIGHTS_JITTER_MS after the first signal", async () => {
    const h = await open(keysView(key(1)))
    vi.spyOn(Math, "random").mockReturnValue(0.9999)
    const before = rightsReads(h)
    let first: number | undefined
    for (let t = 0; t <= 10_000; t += 500) {
      emit(h, { id: `s${t}` }, scopeRights)
      for (let step = 0; step < 500; step += 100) {
        await advance(100)
        if (first === undefined && rightsReads(h) > before)
          first = t + step + 100
      }
    }
    expect(first).toBeDefined()
    expect(first!).toBeLessThanOrEqual(RIGHTS_JITTER_MS)
  })

  it("1 000 signals within the window — 1 rights request", async () => {
    const h = await open(keysView(key(1)))
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const before = rightsReads(h)
    for (let i = 0; i < 1000; i++)
      emit(h, { id: `n${i}` }, i % 2 === 0 ? scopeRights : globalRights)
    await advance(RIGHTS_JITTER_MS)
    expect(rightsReads(h)).toBe(before + 1)
    expect(requestsSince(h, h.from)).toHaveLength(1)
  })

  it("an unparsable rights message is a signal too", async () => {
    const h = await open(keysView(key(1)))
    vi.spyOn(Math, "random").mockReturnValue(0)
    const before = rightsReads(h)
    emit(h, "garbage", globalRights)
    await settle()
    expect(rightsReads(h)).toBe(before + 1)
  })

  it("a hidden tab: a scope signal reads the snapshot within RIGHTS_JITTER_MS and hides the rows without resume()", async () => {
    // Задача з контрактом прав: знімок без скоупу S її пару забороняє.
    const h = harness(undefined, [S], undefined, [
      { ...task, rights: catalogRights() },
      org,
    ])
    seed(h.fake, 1, 1)
    h.core.view(keysView(key(1))).subscribe(() => {})
    await settle()
    expect(h.inspect.rowCount()).toBe(1)
    h.core.suspend()
    await settle()
    vi.spyOn(Math, "random").mockReturnValue(0.9999)
    const before = rightsReads(h)
    revoke(h)
    emit(h, { id: "h1" }, scopeRights)
    await advance(RIGHTS_JITTER_MS - 2)
    expect(rightsReads(h)).toBe(before)
    await advance(1)
    expect(rightsReads(h)).toBe(before + 1)
    expect(h.inspect.rowCount()).toBe(0)
  })

  it("a signal on a visible tab, then hidden inside the window: the read comes within RIGHTS_JITTER_MS without resume()", async () => {
    const h = harness(undefined, [S], undefined, [
      { ...task, rights: catalogRights() },
      org,
    ])
    seed(h.fake, 1, 1)
    h.core.view(keysView(key(1))).subscribe(() => {})
    await settle()
    expect(h.inspect.rowCount()).toBe(1)
    vi.spyOn(Math, "random").mockReturnValue(0.9999)
    const before = rightsReads(h)
    revoke(h)
    emit(h, { id: "v1" }, scopeRights)
    await settle()
    // Таймер вимоги поставлено на видимій вкладці; `suspend()` його знімає й
    // мусить поставити знову — строк допущено й на прихованій.
    h.core.suspend()
    await advance(RIGHTS_JITTER_MS - 2)
    expect(rightsReads(h)).toBe(before)
    await advance(1)
    expect(rightsReads(h)).toBe(before + 1)
    expect(h.inspect.rowCount()).toBe(0)
  })

  it("a user signal renews the channel tokens exactly once per flight; a scope signal does not", async () => {
    const h = await open(keysView(key(1)))
    const refresh = vi.spyOn(h.transport, "refreshTokens")
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    for (let i = 0; i < 3; i++) emit(h, { id: `u${i}` }, userChannel)
    await advance(RIGHTS_JITTER_MS)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect([...refresh.mock.calls[0]![0]!].sort()).toEqual(
      [...h.transport.subscribed().keys()].sort()
    )
    emit(h, { id: "s1" }, scopeRights)
    await advance(RIGHTS_JITTER_MS)
    expect(refresh).toHaveBeenCalledTimes(1)
    emit(h, { id: "u3" }, userChannel)
    await advance(RIGHTS_JITTER_MS)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it("a rights flight already in the air does not take the mark: its tail does", async () => {
    const h = await open(keysView(key(1)))
    const refresh = vi.spyOn(h.transport, "refreshTokens")
    vi.spyOn(Math, "random").mockReturnValue(0)
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    emit(h, { id: "u1" }, userChannel)
    await advance(10)
    expect(refresh).not.toHaveBeenCalled()
    h.fake.releaseRights()
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    h.fake.holdRights = false
    h.fake.releaseRights()
    await advance(REJOIN_JITTER_MS)
  })

  it("the flight that executes the marked requirement takes the mark: its tail does not renew the tokens again", async () => {
    const h = await open(keysView(key(1)))
    const refresh = vi.spyOn(h.transport, "refreshTokens")
    vi.spyOn(Math, "random").mockReturnValue(0)
    h.fake.holdRights = true
    emit(h, { id: "u1" }, userChannel)
    await settle()
    expect(refresh).toHaveBeenCalledTimes(1)
    // Сигнал скоупу під час польоту — хвіст без позначки.
    emit(h, { id: "s1" }, scopeRights)
    await settle()
    h.fake.releaseRights()
    await settle()
    h.fake.holdRights = false
    h.fake.releaseRights()
    await advance(RIGHTS_JITTER_MS)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("a rights tick on a hidden tab leaves a deferred re-read to resume()", async () => {
    const h = await open(keysView(key(1)))
    h.core.suspend()
    await settle()
    // Строк перечитування на прихованій вкладці шлюз не допускає: його бере
    // `resume()`, а не такт знімка прав.
    const since = coreInternals(h.core).epochs.next()
    h.core.commit(
      (w) => w.markViews(TASK, { unconfirmedSince: since }),
      h.core.token()
    )
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    vi.spyOn(Math, "random").mockReturnValue(0)
    const before = rightsReads(h)
    emit(h, { id: "t1" }, scopeRights)
    await advance(10)
    expect(rightsReads(h)).toBe(before + 1)
    const from = h.fake.requests.length
    h.core.resume()
    await settle()
    expect(keyReadsSince(h, from).length).toBeGreaterThan(0)
  })

  it("a rights tick on a hidden tab leaves the retry of a discarded answer to resume()", async () => {
    const h = await open(keysView(key(1)), 3, undefined, undefined, (fake) => {
      fake.epoch = EA
    })
    // Перемикання на B ставить перечитування виглядів у кінець вікна:
    // кейс рахує лише повтор відкинутої відповіді.
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    h.fake.epoch = EB
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    // Відповідь покинутої епохи A відкинуто: повтор — строк після паузи.
    h.fake.epoch = EA
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    h.core.suspend()
    await settle()
    h.fake.epoch = EB
    // Пауза повтору (100 мс) минула: строк настав, але шлюз прихованої
    // вкладки його не допускає.
    await advance(200)
    vi.spyOn(Math, "random").mockReturnValue(0)
    const before = rightsReads(h)
    emit(h, { id: "t2" }, scopeRights)
    await advance(10)
    expect(rightsReads(h)).toBe(before + 1)
    const from = h.fake.requests.length
    h.core.resume()
    await settle()
    expect(keyReadsSince(h, from).length).toBeGreaterThan(0)
  })

  it("an auth refusal of a scope rights channel purges the pairs of the scope and reads the snapshot without jitter", async () => {
    const h = await open(keysView(key(1)))
    vi.spyOn(Math, "random").mockReturnValue(0.9999)
    const before = rightsReads(h)
    expect(h.inspect.rowCount()).toBe(1)
    h.transport.fail({ kind: "auth", channel: scopeRights })
    await settle()
    expect(h.inspect.rowCount()).toBe(0)
    expect(rightsReads(h)).toBe(before + 1)
    expect(h.transport.subscribed().has(scopeRights)).toBe(false)
  })

  it("an auth refusal of a scope rights channel purges exactly that scope of every object of its kind: the root without a change channel too, not another scope, not another kind", async () => {
    const OTHER_KIND = "00000000-0000-4000-8000-0000000000c9"
    const OTHER = "Catalog.Other"
    const other: CatalogEntry = {
      ...task,
      id: "00000000-0000-4000-8000-0000000000d9",
      name: "Other",
      kindLabel: "other",
      table: { schema: "public", name: "other" },
      scopeKindId: OTHER_KIND,
      tabularSections: [],
    }
    // Корінь без сигналу змін: каналу змін у нього немає, рядки тримає
    // власний вигляд.
    const quietRoot: CatalogEntry = { ...org, signal: false }
    const h = harness(undefined, [S, S2], undefined, [task, quietRoot, other])
    // Той самий UUID скоупу S і в іншому виді: фільтр за видом обов'язковий.
    h.fake.rightsSnapshot = {
      ...h.fake.rightsSnapshot,
      scopeSets: [
        { scopeKind: SCOPE_KIND_ID, scope: S },
        { scopeKind: SCOPE_KIND_ID, scope: S2 },
        { scopeKind: OTHER_KIND, scope: S },
      ],
    }
    h.fake.epoch = "a".repeat(64)
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(ORG, { ref: S2 })
    h.fake.insert(TASK, taskValues(1, { status: null, subject: null }))
    h.fake.insert(TASK, taskValues(2, { org: S2, status: null, subject: null }))
    h.fake.insert(OTHER, taskValues(3, { status: null, subject: null }))
    h.core.view(keysView(key(1), key(2))).subscribe(() => {})
    h.core
      .view({ kind: "keys", object: ORG, keys: [S, S2] })
      .subscribe(() => {})
    h.core
      .view({ kind: "keys", object: OTHER, keys: [key(3)] })
      .subscribe(() => {})
    await settle()
    const rows = () => ({
      task: [key(1), key(2)].filter((k) => held(h, TASK, k)),
      org: [S, S2].filter((k) => held(h, ORG, k)),
      other: [key(3)].filter((k) => held(h, OTHER, k)),
    })
    expect(rows()).toEqual({
      task: [key(1), key(2)],
      org: [S, S2],
      other: [key(3)],
    })
    expect(
      [...h.transport.subscribed().keys()].some((c) => c.endsWith(org.id))
    ).toBe(false)
    h.transport.fail({ kind: "auth", channel: scopeRights })
    await settle()
    expect(rows()).toEqual({ task: [key(2)], org: [S2], other: [key(3)] })
  })

  it("a hidden tab hidden longer than I: a rights signal sends the rights part only", async () => {
    const h = await open(keysView(key(1)))
    h.core.suspend()
    await settle()
    const hidden = h.fake.requests.length
    await advance(2 * 60_000)
    // Вкладка в спокої: за 2 × I — жодного запиту.
    expect(requestsSince(h, hidden)).toHaveLength(0)
    const from = h.fake.requests.length
    const before = rightsReads(h)
    const tickAt = h.core.freshness.lastTickAt()
    vi.spyOn(Math, "random").mockReturnValue(0)
    emit(h, { id: "late-hidden" }, scopeRights)
    await advance(RIGHTS_JITTER_MS)
    expect(rightsReads(h)).toBe(before + 1)
    expect(requestsSince(h, from)).toEqual([1])
    expect(keyReadsSince(h, from)).toHaveLength(0)
    // Такт, що прочитав лише знімок, виглядів не брав: `lastTickAt` стоїть.
    expect(h.core.freshness.lastTickAt()).toBe(tickAt)
  })

  it.each([
    ["the user channel", userChannel],
    ["the global rights channel", globalRights],
  ])(
    "an auth refusal of %s asks for the version and the snapshot at once and purges nothing",
    async (_, refused) => {
      const h = await open(keysView(key(1)))
      vi.spyOn(Math, "random").mockReturnValue(0.9999)
      const before = rightsReads(h)
      h.transport.fail({ kind: "auth", channel: refused })
      await settle()
      expect(rightsReads(h)).toBe(before + 1)
      expect(requestsSince(h, h.from)).toEqual([2])
      expect(h.inspect.rowCount()).toBe(1)
    }
  )

  it("the first join of a rights channel joins the wave: version and snapshot after the jitter, no row read", async () => {
    const h = await open(keysView(key(1)))
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const before = rightsReads(h)
    h.transport.join(scopeRights, false)
    await advance(REJOIN_JITTER_MS)
    expect(rightsReads(h)).toBe(before + 1)
    expect(requestsSince(h, h.from)).toEqual([2])
    expect(keyReadsSince(h, h.from)).toHaveLength(0)
  })

  it("a rejoin of a rights channel without recovered on a hidden tab: the snapshot is read within RIGHTS_JITTER_MS, without resume()", async () => {
    const h = await open(keysView(key(1)))
    h.transport.join(scopeRights, false)
    await advance(REJOIN_JITTER_MS)
    h.core.suspend()
    await settle()
    vi.spyOn(Math, "random").mockReturnValue(0.9999)
    const before = rightsReads(h)
    const from = h.fake.requests.length
    h.transport.join(scopeRights, false)
    await advance(RIGHTS_JITTER_MS - 2)
    expect(rightsReads(h)).toBe(before)
    await advance(1)
    expect(rightsReads(h)).toBe(before + 1)
    expect(requestsSince(h, from)).toEqual([1])
  })

  it("a rejoin of a rights channel with recovered and a transport gap set nothing: 0 requests", async () => {
    const h = await open(keysView(key(1)))
    h.transport.join(scopeRights, false)
    await advance(REJOIN_JITTER_MS)
    vi.spyOn(Math, "random").mockReturnValue(0)
    const from = h.fake.requests.length
    h.transport.fail({ kind: "transport", channel: scopeRights })
    h.transport.join(scopeRights, true)
    await advance(RIGHTS_JITTER_MS)
    expect(requestsSince(h, from)).toHaveLength(0)
  })

  it.each(["disposed", "session-changed"] as const)(
    "after close (%s) a late rights or user signal writes nothing: no request, no token renewal, no requirement, the epoch unchanged",
    async (reason) => {
      const h = await open(keysView(key(1)))
      const refresh = vi.spyOn(h.transport, "refreshTokens")
      vi.spyOn(Math, "random").mockReturnValue(0)
      h.core.close(reason)
      const epoch = coreInternals(h.core).epochs.now()
      h.deliver(userChannel, { id: "late1" })
      h.deliver(scopeRights, { id: "late2" })
      expect(coreInternals(h.core).epochs.now()).toBe(epoch)
      expect(rightsRequirement(h)).toBeUndefined()
      await advance(RIGHTS_JITTER_MS)
      expect(requestsSince(h, h.from)).toHaveLength(0)
      expect(refresh).not.toHaveBeenCalled()
      expect(coreInternals(h.core).epochs.now()).toBe(epoch)
    }
  )
})
