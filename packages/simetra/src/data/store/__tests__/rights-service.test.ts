import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommandFailure,
  type CatalogEntry,
  type CommandError,
  type RightsSnapshot,
} from "simetra/model"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import type { SyncState } from "../core"
import type { ServerPort } from "../source"
import type { FakeSource } from "../testing/fake-source"
import type { ViewSpec } from "../types"
import {
  ORG,
  TASK,
  key,
  org,
  orgMember,
  seed,
  settle,
  setup,
  watch,
} from "./core-support"

/*
 * Службова частина `rights` у `reconcile` і строк знімка в ядрі (`docs/architecture/client-data.md`
 * «Кеш прав клієнта», «Службові частини звірки»). Часом керують
 * фейкові таймери, годинник ядра — `Date.now()`.
 */

const I = 60_000
const USER = "00000000-0000-4000-8000-0000000000a1"
const V1 = "1".repeat(64)
const V2 = "2".repeat(64)
const SNAPSHOT: RightsSnapshot = {
  userId: USER,
  scopeSets: [],
  rights: [],
  members: [],
  heldContainers: [],
  dimensionValues: [],
}
const list: ViewSpec = { kind: "keys", object: TASK, keys: [key(1), key(2)] }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const build = (options: { visible?: boolean } = {}) => {
  const h = setup({
    mode: "auto",
    now: () => Date.now(),
    limits: { revalidateIntervalMs: I },
    rightsSnapshot: true,
    ...options,
  })
  seed(h.fake, 1, 4)
  h.fake.rightsSnapshot = SNAPSHOT
  h.fake.rightsVersion = V1
  return h
}

const open = async (options: { visible?: boolean } = {}) => {
  const h = build(options)
  const view = h.core.view(list)
  const sub = watch(view)
  await settle()
  expect(view.getSnapshot().status).toBe("ready")
  return { ...h, view, sub }
}

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

describe("the rights deadline of the snapshot", () => {
  it("revokes by I: the tick re-reads the view and carries rights with known in one request", async () => {
    const h = await open()
    expect(h.fake.rightsReads).toEqual([undefined])
    h.fake.rightsSnapshot = { ...SNAPSHOT, scopeSets: [] }
    h.fake.rightsVersion = V2
    const from = h.fake.requests.length
    await advance(I)
    // Одне читання виду й одна частина `rights`: 2 частини в 1 запиті.
    expect(h.fake.requests.slice(from)).toEqual([2])
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    expect(h.core.rights()!.rightsVersion).toBe(V2)
  })

  it("views and rights sent 50 ms apart are still one request after I: views with rights", async () => {
    const h = await open()
    await advance(50)
    h.core.requestRights()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    const from = h.fake.requests.length
    await advance(I - 50)
    // Строк виду настав, строк знімка — через 50 мс, у вікні 0,1 × I.
    expect(h.fake.requests.slice(from)).toEqual([2])
    expect(h.fake.rightsReads).toEqual([undefined, V1, V1])
  })

  it("a tab with no visible views: a rights-only request, lastTickAt does not move", async () => {
    const h = await open()
    h.core.setVisible(list, false)
    const at = h.core.freshness.lastTickAt()
    const from = h.fake.requests.length
    await advance(I)
    expect(h.fake.requests.slice(from)).toEqual([1])
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    expect(h.core.freshness.lastTickAt()).toBe(at)
    // Строк рахується від відправки: наступна частина — ще через I.
    await advance(I - 1)
    expect(h.fake.rightsReads).toHaveLength(2)
    await advance(1)
    expect(h.fake.rightsReads).toEqual([undefined, V1, V1])
    expect(h.fake.requests.slice(from)).toEqual([1, 1])
  })

  it("while the part is in flight there is no deadline: 1 s of ticks is none, 0 timers", async () => {
    const h = await open()
    h.core.setVisible(list, false)
    h.fake.holdRights = true
    await advance(I)
    expect(h.fake.rightsReads).toHaveLength(2)
    expect(h.inspect.serviceSizes().schedulerTimers).toBe(0)
    // Єдиний таймер — межа часу самого запиту (`limits.readTimeoutMs`).
    expect(vi.getTimerCount()).toBe(1)
    const from = h.fake.requests.length
    await advance(1000)
    expect(h.fake.requests.length).toBe(from)
    expect(h.fake.rightsReads).toHaveLength(2)
    h.fake.releaseRights()
    await settle()
    // Відповідь повертає строк: від відправки, тож `rightsAt + I` ще попереду.
    expect(h.inspect.serviceSizes().schedulerTimers).toBe(1)
  })

  it("counts the deadline from the actual sending, not from the queue of read slots", async () => {
    const h = setup({
      mode: "auto",
      now: () => Date.now(),
      // Слот тримає довге читання: межа часу читання тут не судиться.
      limits: {
        revalidateIntervalMs: I,
        readParallel: 1,
        readTimeoutMs: 10 * I,
      },
      rightsSnapshot: true,
    })
    seed(h.fake, 1, 4)
    h.fake.rightsSnapshot = SNAPSHOT
    h.fake.rightsVersion = V1
    const view = h.core.view(list)
    watch(view)
    await settle()
    h.core.setVisible(list, false)
    // Єдиний слот читань зайнято довше за I: частина `rights` чекає в черзі.
    h.fake.hold = () => true
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.hold = undefined
    h.core.requestRights()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    await advance(I + 1000)
    h.fake.take().answer()
    await settle()
    // Частина пішла лише тепер: строк — через I від цієї миті.
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    await advance(1000)
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    await advance(I - 1000)
    expect(h.fake.rightsReads).toEqual([undefined, V1, V1])
  })

  it("an empty store has no deadline: 0 timers, 0 requests over 10 intervals", async () => {
    const h = build()
    h.core.requestRights()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    expect(h.inspect.serviceSizes().schedulerTimers).toBe(0)
    await advance(10 * I)
    expect(h.fake.rightsReads).toEqual([undefined])
    expect(h.fake.requests).toEqual([1])
  })

  it("a hidden tab: 0 requests over 10 intervals, 0 timers", async () => {
    const h = await open()
    h.core.suspend()
    const from = h.fake.requests.length
    await advance(10 * I)
    expect(h.fake.requests.length).toBe(from)
    expect(h.fake.rightsReads).toEqual([undefined])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("resume() after a hidden stretch sends version and rights with known in one request", async () => {
    const h = await open()
    h.core.suspend()
    await advance(5 * I)
    const from = h.fake.requests.length
    h.core.resume()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    // `version`, `rights` и перечитування виду — один запит.
    expect(h.fake.requests.slice(from)).toEqual([3])
  })

  it("a failed version sets no deadline, repeats nothing and leaves rights in the shared request", async () => {
    let broken = false
    let versions = 0
    // Рядки й службові частини читає та сама функція, інакше вони не їхали б
    // одним запитом.
    let shared: ServerPort["read"] | undefined
    const readOf = (fake: FakeSource): ServerPort["read"] =>
      (shared ??= async (items, options) => {
        const answer = await fake.server.read(items, options)
        if (!items.some((item) => item.type === "version")) return answer
        versions++
        if (broken) throw new CommandFailure({ code: "command.unavailable" })
        return answer
      })
    const h = setup({
      mode: "auto",
      now: () => Date.now(),
      limits: { revalidateIntervalMs: I },
      rightsSnapshot: true,
      adapter: (fake) => ({
        capabilities: fake.adapter.capabilities,
        read: readOf(fake),
      }),
      server: (fake) => ({
        run: (request) => fake.server.run(request),
        read: readOf(fake),
      }),
    })
    seed(h.fake, 1, 4)
    h.fake.rightsSnapshot = SNAPSHOT
    h.fake.rightsVersion = V1
    watch(h.core.view(list))
    await settle()
    const due = h.inspect.schedulerDueAt()
    expect(due).toBeDefined()
    broken = true
    h.core.requestVersion()
    await settle()
    expect(versions).toBe(1)
    expect(h.inspect.schedulerDueAt()).toBe(due)
    const from = h.fake.requestParts.length
    await advance(I)
    // Такт версії не просить; права їдуть з рядками, як без збою.
    expect(versions).toBe(1)
    expect(
      h.fake.requestParts.slice(from).map((parts) => parts.map((p) => p.type))
    ).toEqual([["rights", "query"]])
  })

  it("dispose() leaves 0 timers, nothing is sent after it", async () => {
    const h = await open()
    expect(vi.getTimerCount()).toBe(1)
    h.core.close("disposed")
    expect(vi.getTimerCount()).toBe(0)
    await advance(3 * I)
    expect(h.fake.rightsReads).toEqual([undefined])
  })

  it("sends no rights part, and no deadline, without rightsSnapshot", async () => {
    const h = setup({
      mode: "auto",
      now: () => Date.now(),
      limits: { revalidateIntervalMs: I },
    })
    seed(h.fake, 1, 4)
    watch(h.core.view(list))
    await settle()
    h.core.resume()
    await advance(I)
    expect(h.fake.rightsReads).toEqual([])
  })
})

// Спека ядра §5.8, `docs/architecture/client-data.md` «Кеш прав клієнта»
// «Свіжість»: утримувач `can` — інтерес службової цілі.
describe("the interest of a can holder", () => {
  it("an empty store with a holder keeps the interval; without it, none", async () => {
    const h = build()
    h.core.requestRights()
    await settle()
    const off = h.core.onRightsChange(() => {})
    await advance(I)
    expect(h.fake.rightsReads).toEqual([undefined, V1])
    await advance(I)
    expect(h.fake.rightsReads).toEqual([undefined, V1, V1])
    off()
    await settle()
    expect(h.inspect.serviceSizes().schedulerTimers).toBe(0)
    await advance(10 * I)
    expect(h.fake.rightsReads).toHaveLength(3)
  })

  it("the first holder without a snapshot reads it at once, on a hidden tab too", async () => {
    const h = build({ visible: false })
    h.core.onRightsChange(() => {})
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    expect(h.fake.requests).toEqual([1])
    expect(h.core.rights()?.rightsVersion).toBe(V1)
  })

  it("holders added, dropped and added again while the first read flies: one read", async () => {
    const h = build()
    h.fake.holdRights = true
    const off = h.core.onRightsChange(() => {})
    h.core.onRightsChange(() => {})
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    off()
    const offAll = h.core.onRightsChange(() => {})
    h.fake.releaseRights()
    await settle()
    offAll()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    expect(h.fake.requests).toEqual([1])
  })

  it("a holder while the first data packet carries rights: one read", async () => {
    const h = build()
    h.fake.holdRights = true
    watch(h.core.view(list))
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    h.core.onRightsChange(() => {})
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.rightsVersion).toBe(V1)
    expect(h.fake.rightsReads).toEqual([undefined])
  })

  // Бюджет запитів (`client-data.md` «Швидкодія»): утримувач поруч із першим читанням даних не додає
  // ні запиту, ні частини — порядок підписки й вигляду не важить.
  it.each([
    ["view, then holder", true],
    ["holder, then view", false],
  ])("%s in one tick: the packet of a view alone", async (_, viewFirst) => {
    const alone = build()
    watch(alone.core.view(list))
    await settle()
    const h = build()
    if (viewFirst) watch(h.core.view(list))
    h.core.onRightsChange(() => {})
    if (!viewFirst) watch(h.core.view(list))
    await settle()
    expect(h.fake.requests).toEqual(alone.fake.requests)
    expect(h.fake.rightsReads).toEqual([undefined])
  })

  it("a first holder while a rights read flies: its success is the one read", async () => {
    const h = build()
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    h.core.onRightsChange(() => {})
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.rightsVersion).toBe(V1)
    await advance(10_000)
    expect(h.fake.rightsReads).toEqual([undefined])
  })

  it.each([
    ["visible", true],
    ["hidden", false],
  ])(
    "a first holder while a rights read flies that fails: retried by the failure pause (%s tab)",
    async (_, visible) => {
      const h = build({ visible })
      h.fake.rightsError = { code: "command.unavailable" }
      h.fake.holdRights = true
      h.core.requestRights()
      await settle()
      h.core.onRightsChange(() => {})
      h.fake.releaseRights()
      await settle()
      expect(h.core.rights()).toBeUndefined()
      expect(h.fake.rightsReads).toHaveLength(1)
      h.fake.rightsError = undefined
      h.fake.holdRights = false
      await advance(500)
      expect(h.fake.rightsReads).toHaveLength(2)
      expect(h.core.rights()?.rightsVersion).toBe(V1)
    }
  )

  it("a holder with a snapshot sets no requirement", async () => {
    const h = build()
    h.core.requestRights()
    await settle()
    h.core.onRightsChange(() => {})
    await advance(I - 1)
    expect(h.fake.rightsReads).toEqual([undefined])
  })

  it("a holder of a closed core reads nothing and starts no timer", async () => {
    const h = build()
    h.core.close("disposed")
    h.core.onRightsChange(() => {})
    await advance(3 * I)
    expect(h.fake.requests).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("the service parts of endHydration", () => {
  it("version and rights without known, with the views, in one request", async () => {
    const source = setup()
    seed(source.fake, 1, 4)
    watch(source.core.view(list))
    await settle()
    const snapshot = JSON.parse(JSON.stringify(source.core.dehydrate()))

    const h = build()
    h.core.hydrate(snapshot)
    watch(h.core.view(list))
    h.core.endHydration()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    // `version`, `rights` і перечитування виду.
    expect(h.fake.requests).toEqual([3])
  })

  /** A server core with rights and a ready view, dehydrated as JSON. */
  const rendered = async (snapshot: RightsSnapshot = SNAPSHOT) => {
    const server = build()
    server.fake.rightsSnapshot = snapshot
    watch(server.core.view(list))
    await settle()
    expect(server.core.rights()?.snapshot).toEqual(snapshot)
    return JSON.parse(JSON.stringify(server.core.dehydrate()))
  }

  it("the rights snapshot the server rendered with hydrates; the check sends it as known (client-data.md «SSR-гідратація»)", async () => {
    const snapshot = await rendered()
    expect(snapshot.rights).toEqual({ rightsVersion: V1, snapshot: SNAPSHOT })
    const h = build()
    let calls = 0
    h.core.onRightsChange(() => calls++)
    // Перший утримувач без знімка ставить вимогу — це теж сповіщення.
    expect(calls).toBe(1)
    h.core.hydrate(snapshot)
    expect(h.core.rights()).toMatchObject({
      snapshot: SNAPSHOT,
      rightsVersion: V1,
    })
    expect(calls).toBe(2)
    watch(h.core.view(list))
    h.core.endHydration()
    await settle()
    expect(h.fake.rightsReads).toEqual([V1])
    expect(h.fake.requests).toEqual([3])
  })

  it("a snapshot of another user than the held one is refused whole: no rows, no rights", async () => {
    const snapshot = await rendered({
      ...SNAPSHOT,
      userId: "00000000-0000-4000-8000-0000000000a2",
    })
    const h = build()
    h.core.requestRights()
    await settle()
    const held = h.core.rights()
    expect(() => h.core.hydrate(snapshot)).toThrow(
      expect.objectContaining({ code: "data.snapshot-subject-mismatch" })
    )
    expect(h.core.rights()).toBe(held)
    expect(h.inspect.rowCount()).toBe(0)
  })

  it("a core without rightsSnapshot takes the rows and ignores the rights part", async () => {
    const snapshot = await rendered()
    const h = setup({ mode: "auto" })
    h.core.hydrate(snapshot)
    expect(h.core.rights()).toBeUndefined()
    expect(h.inspect.rowCount()).toBeGreaterThan(0)
  })

  it("a malformed rights part is refused whole", async () => {
    const snapshot = await rendered()
    const h = build()
    expect(() =>
      h.core.hydrate({ ...snapshot, rights: { rightsVersion: V1 } })
    ).toThrow(expect.objectContaining({ code: "data.snapshot-invalid" }))
    expect(h.core.rights()).toBeUndefined()
    expect(h.inspect.rowCount()).toBe(0)
  })

  it("a can holder subscribed before endHydration adds no request", async () => {
    const source = setup()
    seed(source.fake, 1, 4)
    watch(source.core.view(list))
    await settle()
    const snapshot = JSON.parse(JSON.stringify(source.core.dehydrate()))

    const h = build()
    h.core.hydrate(snapshot)
    watch(h.core.view(list))
    h.core.onRightsChange(() => {})
    h.core.endHydration()
    await settle()
    expect(h.fake.rightsReads).toEqual([undefined])
    expect(h.fake.requests).toEqual([3])
  })
})

describe("the rights requirement after a root create settles (client-data «Кеш прав клієнта» «Свіжість»)", () => {
  const orgRoot: CatalogEntry = {
    ...org,
    rootCreate: true,
    creatorMembership: orgMember.id,
    rights: catalogRights({ root: {} }),
  }
  const roots: ViewSpec = { kind: "full", object: ORG }
  const UNCONFIRMED = {
    reason: "requirement",
    requirement: "rights-unconfirmed",
  }

  /** Rights snapshot applied, the roots' view loaded; `run` refuses with `refuse`. */
  const opened = async () => {
    const port: { refuse: CommandError | undefined } = { refuse: undefined }
    const h = setup({
      mode: "auto",
      now: () => Date.now(),
      limits: { revalidateIntervalMs: I },
      rightsSnapshot: true,
      // Власний запис фейк відповідає лише з епохою версій.
      epoch: "e".repeat(64),
      objects: [orgRoot, orgMember],
      server: (fake) => ({
        read: (items) => fake.server.read(items),
        run: (request) =>
          port.refuse === undefined
            ? fake.server.run(request)
            : Promise.reject(new CommandFailure(port.refuse)),
      }),
    })
    h.fake.rightsSnapshot = SNAPSHOT
    h.fake.rightsVersion = V1
    watch(h.core.view(roots))
    await settle()
    expect(h.core.rights()).toBeDefined()
    return { ...h, port }
  }
  type Opened = Awaited<ReturnType<typeof opened>>

  const rightsState = (h: Opened): SyncState =>
    h.inspect
      .sync()
      .find(
        (s) => s.target.kind === "service" && s.target.service === "rights"
      )!
  const requirement = (h: Opened) =>
    rightsState(h).requirements.find((r) => r.kind === "rights-unconfirmed")

  const createRoot = async (h: Opened) => {
    const result = await h.core.create(ORG, {}).settled
    await settle()
    return result
  }

  it.each([
    ["committed", undefined],
    ["a refusal", { code: "command.forbidden", fate: "not_applied" } as const],
    ["unknown", { code: "command.unavailable", fate: "unknown" } as const],
  ])(
    "%s: the settle asks for the snapshot at once, and its answer lifts the requirement",
    async (_, refuse) => {
      const h = await opened()
      h.port.refuse = refuse
      h.fake.holdRights = true
      const reads = h.fake.rightsReads.length
      const result = await createRoot(h)
      expect(result.ok).toBe(refuse === undefined)
      // Без руху годинника: читання дала вимога, а не строк знімка.
      expect(h.fake.rightsReads).toHaveLength(reads + 1)
      expect(requirement(h)).toMatchObject({ attempt: 0 })
      h.fake.releaseRights()
      await settle()
      expect(requirement(h)).toBeUndefined()
    }
  )

  it("a hidden tab: the settle's snapshot read is admitted (kernel spec §5.2)", async () => {
    const h = await opened()
    h.core.suspend()
    const reads = h.fake.rightsReads.length
    await createRoot(h)
    expect(h.fake.rightsReads).toHaveLength(reads + 1)
    expect(requirement(h)).toBeUndefined()
  })

  it("a failed read is retried after 500, 1000 and 2000 ms; past the budget the interval read lifts it", async () => {
    const h = await opened()
    h.fake.rightsError = { code: "command.unavailable" }
    const reads = h.fake.rightsReads.length
    await createRoot(h)
    expect(h.fake.rightsReads).toHaveLength(reads + 1)
    for (const [pause, attempt] of [
      [500, 1],
      [1000, 2],
      [2000, 3],
    ] as const) {
      expect(requirement(h)).toMatchObject({ attempt })
      expect(rightsState(h).due).toBe(Date.now() + pause)
      await advance(pause - 1)
      expect(h.fake.rightsReads).toHaveLength(reads + attempt)
      await advance(1)
      expect(h.fake.rightsReads).toHaveLength(reads + attempt + 1)
    }
    // Бюджет вичерпано: вимога стоїть без власного строку, строк знімка —
    // лише інтервал від останньої відправки.
    const sentAt = Date.now()
    expect(requirement(h)).toMatchObject({ attempt: 3 })
    expect(rightsState(h).due).toBe(sentAt + I)
    await advance(10_000)
    expect(h.fake.rightsReads).toHaveLength(reads + 4)
    h.fake.rightsError = undefined
    await advance(I - 10_000)
    expect(h.fake.rightsReads).toHaveLength(reads + 5)
    expect(requirement(h)).toBeUndefined()
  })

  it("a hidden tab: the retries go by the requirement's due without resume(); past the budget the interval waits for resume() (#571)", async () => {
    const h = await opened()
    h.core.suspend()
    h.fake.rightsError = { code: "command.unavailable" }
    const reads = h.fake.rightsReads.length
    await createRoot(h)
    expect(h.fake.rightsReads).toHaveLength(reads + 1)
    // Вимогу знімка шлюз допускає на прихованій вкладці (спека ядра §5.2), тож її строк —
    // таймер планувальника й там.
    for (const [pause, attempt] of [
      [500, 1],
      [1000, 2],
      [2000, 3],
    ] as const) {
      expect(requirement(h)).toMatchObject({ attempt })
      await advance(pause - 1)
      expect(h.fake.rightsReads).toHaveLength(reads + attempt)
      await advance(1)
      expect(h.fake.rightsReads).toHaveLength(reads + attempt + 1)
    }
    // За бюджетом лишається інтервал знімка: його прихована вкладка відкладає.
    await advance(2 * I)
    expect(h.fake.rightsReads).toHaveLength(reads + 4)
    expect(h.inspect.serviceSizes().schedulerTimers).toBe(0)
    h.fake.rightsError = undefined
    h.core.resume()
    await settle()
    expect(h.fake.rightsReads).toHaveLength(reads + 5)
    expect(requirement(h)).toBeUndefined()
  })

  it("a part sent before the settle does not lift it; the read queued by the settle does", async () => {
    const h = await opened()
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    const reads = h.fake.rightsReads.length
    await createRoot(h)
    expect(rightsState(h).queued).toEqual([
      { kind: "service", cause: UNCONFIRMED },
    ])
    // Строк вимоги в польоті не крутить таймера: політ дасть свій наслідок.
    expect(rightsState(h).due).toBeUndefined()
    await advance(1000)
    expect(rightsState(h).due).toBeUndefined()
    h.fake.releaseRights()
    await settle()
    expect(requirement(h)).toBeDefined()
    expect(h.fake.rightsReads).toHaveLength(reads + 1)
    h.fake.releaseRights()
    await settle()
    expect(requirement(h)).toBeUndefined()
  })

  it("without a root create a failed rights read is not retried", async () => {
    const h = await opened()
    h.fake.rightsError = { code: "command.unavailable" }
    const reads = h.fake.rightsReads.length
    h.core.requestRights()
    await settle()
    expect(h.fake.rightsReads).toHaveLength(reads + 1)
    await advance(10_000)
    expect(h.fake.rightsReads).toHaveLength(reads + 1)
    expect(requirement(h)).toBeUndefined()
  })
})
