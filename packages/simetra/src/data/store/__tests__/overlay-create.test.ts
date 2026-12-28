import {
  CommandFailure,
  READ_LIMIT_MAX,
  channelTopic,
  type CatalogEntry,
  type CommandError,
  type RightsRow,
  type RightsSnapshot,
} from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  SCOPE_KIND_ID,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { createWriter } from "../../data-writer"
import { coreInternals, type CoreSession } from "../core"
import { keyId, pairId } from "../epoch"
import { statusSourceOf } from "../mutation-status"
import { QUIET_MS, REJOIN_JITTER_MS } from "../receiver"
import type { ServerPort } from "../source"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { FakeSource } from "../testing/fake-source"
import type {
  CoreLimits,
  Mutation,
  MutationResult,
  RowView,
  Values,
  ViewHandle,
  ViewSpec,
} from "../types"
import {
  MEMBER,
  ORG,
  POSTING_OBJECTS,
  S,
  TASK,
  isCard,
  isKeys,
  key,
  keysOf,
  org,
  orgMember,
  readsOf,
  noFill,
  seed,
  settle,
  setup,
  task,
  taskValues,
  watch,
  type AnyMutationStatus,
} from "./core-support"
import {
  EPOCH as SERVER_EPOCH,
  K,
  OTHER_EPOCH,
  harness as bare,
  keyReads,
} from "./overlay-harness"

/*
 * Власне створення (`docs/architecture/client-write.md`, абзац «`create`»; `docs/architecture/client-data.md` «Стани рядка й правило
 * стабільності»): справжнє
 * ядро над фейковим сервером, порт запису тримає відповідь `run`.
 */

const EPOCH = "e".repeat(64)
const USER = "00000000-0000-4000-8000-0000000000a1"
const T = "00000000-0000-4000-8000-0000000000b2"
const OTHER = "00000000-0000-4000-8000-0000000000c3"
const RELEASE_MS = 10

const readRow = (scope: string): RightsRow => ({
  level: "scope",
  levelId: null,
  scope,
  container: null,
  object: "task",
  action: "read",
  extent: "any",
  dimensionId: null,
})

const snapshotOf = (scopes: readonly string[]): RightsSnapshot => ({
  userId: USER,
  scopeSets: [S, T].map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
  rights: scopes.map(readRow),
  members: [],
  heldContainers: [],
  dimensionValues: [],
})

let versions = 0
/** The fake answers this snapshot from now on, with a new `rightsVersion`. */
function grant(fake: FakeSource, snapshot: RightsSnapshot) {
  fake.rightsSnapshot = snapshot
  fake.rightsVersion = (++versions).toString(16).padStart(64, "0")
}

const taskR: CatalogEntry = { ...task, rights: catalogRights() }
const orgRoot: CatalogEntry = {
  ...org,
  rootCreate: true,
  creatorMembership: orgMember.id,
  rights: catalogRights({ root: {} }),
}

interface Port {
  /** Holds each `run` until {@link release}; the server writes on release. */
  hold: boolean
  /** The server writes at once, the answer waits for {@link release}. */
  holdAnswer: boolean
  readonly requests: Parameters<ServerPort["run"]>[0][]
  /** Refuses each `run` with this error instead of serving it. */
  refuse: CommandError | undefined
  /** Rewrites the raw answer of each served `run`. */
  transform: ((value: Record<string, unknown>) => unknown) | undefined
  release(): void
}

function harness(
  options: { signals?: boolean; limits?: Partial<CoreLimits> } = {}
) {
  const queue: (() => void)[] = []
  const transport = createFakeSignalTransport()
  const port: Port = {
    hold: false,
    holdAnswer: false,
    requests: [],
    refuse: undefined,
    transform: undefined,
    release() {
      for (const go of queue.splice(0)) go()
    },
  }
  const h = setup({
    rightsSnapshot: true,
    epoch: EPOCH,
    objects: [taskR, orgRoot, orgMember],
    ...(options.signals === true ? { signals: transport } : {}),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    server: (fake) => ({
      read: (items) => fake.server.read(items),
      run(request) {
        port.requests.push(request)
        const serve = () =>
          port.refuse === undefined
            ? fake.server
                .run(request)
                .then((value) =>
                  port.transform === undefined
                    ? value
                    : port.transform(value as Record<string, unknown>)
                )
            : Promise.reject(new CommandFailure(port.refuse))
        if (port.holdAnswer) {
          const answer = serve()
          return new Promise((resolve, reject) =>
            queue.push(() => void answer.then(resolve, reject))
          )
        }
        if (!port.hold) return serve()
        return new Promise((resolve, reject) =>
          queue.push(() => void serve().then(resolve, reject))
        )
      },
    }),
  })
  grant(h.fake, snapshotOf([S, T]))
  return { ...h, port, transport }
}
type Harness = ReturnType<typeof harness>

const rowsOf = (core: CoreSession, object = TASK) =>
  coreInternals(core).objects.get(object)!.rows

const keysIn = (rows: readonly RowView[]) => rows.map((r) => r.key)

const full = (where?: Values): ViewSpec => ({
  kind: "full",
  object: TASK,
  ...(where === undefined
    ? {}
    : {
        where: {
          attribute: "title",
          op: "eq",
          value: where.title as string,
        },
      }),
})
const window: ViewSpec = { kind: "window", object: TASK, orderBy: [] }

/** Rights snapshot applied, two tasks seeded, the views mounted and loaded. */
async function opened(h: Harness, specs: readonly ViewSpec[], rows = 2) {
  h.core.requestRights()
  seed(h.fake, 1, rows)
  const views = specs.map((spec) => {
    const handle = h.core.view(spec)
    return { handle, ...watch(handle) }
  })
  await settle()
  expect(h.core.rights()).toBeDefined()
  return views
}

const value = (m: { settled: Promise<MutationResult> }) => m.settled

afterEach(() => {
  vi.useRealTimers()
})

describe("create with a client id (client-write.md «create»)", () => {
  it("sends the client id and the given values only; the row shows nowhere before the answer", async () => {
    const h = harness()
    const [list] = await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const sent = h.port.requests.at(-1)!.operation as Record<string, unknown>
    expect(sent.action).toBe("create")
    const id = sent.id as string
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    // `create` значень не доповнює: лише дані поля (фізичні колонки).
    expect(Object.keys(sent.values as object).sort()).toEqual([
      "org_id",
      "title",
    ])
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    expect(keysIn(list!.handle.getSnapshot().rows)).not.toContain(id)
    h.port.release()
    const result = await value(m)
    expect(result.ok && result.rows[0]?.key).toBe(id)
  })

  it("puts the confirmed row once, first, into every accepting full and window view in one notification; a view whose filter refuses it stays as it was", async () => {
    const h = harness()
    const [all, win, other] = await opened(h, [
      full(),
      window,
      full({ title: "t1" }),
    ])
    const before = other!.handle.getSnapshot()
    const counts = [all!.seen.length, win!.seen.length]
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    h.port.release()
    const result = await value(m)
    await settle()
    const id = result.ok ? result.rows[0]!.key : ""
    expect(keysIn(all!.handle.getSnapshot().rows)).toEqual([id, key(1), key(2)])
    expect(keysIn(win!.handle.getSnapshot().rows)).toEqual([id, key(1), key(2)])
    expect(all!.seen.length - counts[0]!).toBe(1)
    expect(win!.seen.length - counts[1]!).toBe(1)
    expect(all!.handle.getSnapshot().hasNewRows).toBe(false)
    expect(other!.handle.getSnapshot()).toBe(before)
    expect(rowsOf(h.core).get(id)?.owners).toBe(2)
  })

  describe("a sorted view takes the own row first as in place (client-write.md «create»)", () => {
    const byTitle = [{ attribute: "title", direction: "asc" as const }]
    const sorted: readonly [string, ViewSpec][] = [
      ["full", { kind: "full", object: TASK, orderBy: byTitle }],
      ["window", { kind: "window", object: TASK, orderBy: byTitle }],
    ]
    // `t0` стає першим і за порядком, `zz` — лише як власне створення.
    it.each(
      sorted.flatMap(([name, spec]) =>
        ["t0", "zz"].map((title) => [name, title, spec] as const)
      )
    )(
      "%s, own title %s: a system re-read gives no needsRefresh; a foreign move of a sort field still does",
      async (_, title, spec) => {
        const h = harness({ limits: { windowPage: 2 } })
        const [view] = await opened(h, [spec], 4)
        const result = await value(h.core.create(TASK, { org: S, title }))
        const id = result.ok ? result.rows[0]!.key : ""
        await h.core.revalidate(TASK, { visibleOnly: false })
        await settle()
        let snapshot = view!.handle.getSnapshot()
        expect(keysIn(snapshot.rows)[0]).toBe(id)
        expect(snapshot.needsRefresh).toBe(false)
        expect(snapshot.hasNewRows).toBe(false)
        // Контроль: чужа зміна поля сортування рядка складу — `needsRefresh`.
        h.fake.edit(TASK, key(1), { title: "zzz" })
        await h.core.revalidate(TASK, { visibleOnly: false })
        await settle()
        snapshot = view!.handle.getSnapshot()
        expect(snapshot.needsRefresh).toBe(true)
      }
    )
  })

  // Сторінка розміру межі запиту з власним рядком попереду більша за межу:
  // перечитування дочитує її наступним запитом, а не просить понад межу.
  // Власний `t0` за порядком теж перший, тож відповідь межі без нього не
  // покриває останнього ключа сторінки — його дочитує лише продовження.
  it("a re-read of a first page over READ_LIMIT_MAX with the own row put first keeps every query within the limit and reads the page whole", async () => {
    const h = harness({ limits: { windowPage: READ_LIMIT_MAX } })
    const byTitle: ViewSpec = {
      kind: "window",
      object: TASK,
      orderBy: [{ attribute: "title", direction: "asc" }],
    }
    const [win] = await opened(h, [byTitle], 250)
    const page = keysIn(win!.handle.getSnapshot().rows)
    expect(page).toHaveLength(READ_LIMIT_MAX)
    const result = await value(h.core.create(TASK, { org: S, title: "t0" }))
    const id = result.ok ? result.rows[0]!.key : ""
    const from = h.fake.log.length
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    // Межу видно і в запиті, що не пройшов перевірку форми (`wire`).
    const limits = h.fake.log
      .slice(from)
      .flatMap((r) => ("limit" in r.wire ? [r.wire.limit] : []))
    expect(limits.length).toBeGreaterThan(1)
    expect(Math.max(...limits)).toBeLessThanOrEqual(READ_LIMIT_MAX)
    // Сторінку дочитує keyset: жоден її ключ не випадає до читання за ключем.
    expect(h.fake.log.slice(from).filter(isKeys)).toEqual([])
    const snapshot = win!.handle.getSnapshot()
    expect(snapshot.status).not.toBe("error")
    expect(keysIn(snapshot.rows)).toEqual([id, ...page])
    expect(snapshot.hasNewRows).toBe(false)
    expect(snapshot.needsRefresh).toBe(false)
  })

  it("a system re-read after the settle keeps the row once and first, without hasNewRows", async () => {
    const h = harness()
    const [all, win] = await opened(h, [full(), window])
    const m = h.core.create(TASK, { org: S, title: "new" })
    const result = await value(m)
    const id = result.ok ? result.rows[0]!.key : ""
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    for (const view of [all!, win!]) {
      const snapshot = view.handle.getSnapshot()
      expect(keysIn(snapshot.rows)).toEqual([id, key(1), key(2)])
      expect(snapshot.hasNewRows).toBe(false)
    }
  })

  it("a row the user already brought into the view before the answer keeps its place: never a second copy", async () => {
    const h = harness()
    const [all] = await opened(h, [full()])
    h.port.holdAnswer = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    // Відлуння раніше за відповідь (`docs/architecture/client-write.md` «Відомі обмеження»): користувач оновив список сам.
    all!.handle.refresh()
    await settle()
    const shown = keysIn(all!.handle.getSnapshot().rows)
    expect(shown).toContain(id)
    h.port.release()
    await value(m)
    await settle()
    expect(keysIn(all!.handle.getSnapshot().rows)).toEqual(shown)
  })

  it("the signal echo of the same version gives no hasNewRows and no request", async () => {
    vi.useFakeTimers()
    const h = harness({ signals: true })
    const subscribe = vi.spyOn(h.transport, "subscribe")
    const [all] = await opened(h, [full()])
    const m = h.core.create(TASK, { org: S, title: "new" })
    const result = await value(m)
    const row = result.ok ? result.rows[0]! : undefined
    // Хвиля приєднання каналу — своє читання, не відлуння: даємо їй пройти.
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    await settle()
    const from = h.fake.requests.length
    const channel = channelTopic({
      kind: "changes",
      scopeKindId: SCOPE_KIND_ID,
      scope: S,
      object: task.id,
    })
    subscribe.mock.calls[0]![1](channel, {
      id: "1",
      object: task.id,
      op: "create",
      keys: { id: row!.key },
      row_ver: row!.version,
    })
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    await settle()
    expect(h.fake.requests.slice(from)).toHaveLength(0)
    expect(all!.handle.getSnapshot().hasNewRows).toBe(false)
    expect(keysIn(all!.handle.getSnapshot().rows)[0]).toBe(row!.key)
  })

  // Власне створення в парі, забороненій знімком прав після старту
  // спроби, не потрапляє ні в сховище, ні у вигляд.
  it("a pair the rights denied after the start keeps the row out of the store and every view", async () => {
    const h = harness()
    const [all] = await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    grant(h.fake, snapshotOf([T]))
    h.core.requestRights()
    await settle()
    h.port.release()
    const result = await value(m)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    const snapshot = all!.handle.getSnapshot()
    expect(keysIn(snapshot.rows)).not.toContain(id)
    expect(snapshot.hasNewRows).toBe(false)
  })

  // За горизонтом: надгробок пари, витіснений після старту, міг бути
  // забороною — рядок не показується, доки його не підтвердить читання.
  it("a pair tombstone evicted after the start (only the horizon is left) keeps the row out too", async () => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    const [all] = await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    // Надгробок пари S витісняє надгробок іншої пари: лишається лише горизонт.
    h.core.commit((w) => w.purge(TASK, { scope: T }), h.core.token())
    h.port.release()
    const result = await value(m)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    expect(keysIn(all!.handle.getSnapshot().rows)).not.toContain(id)
  })

  // Надгробок ключа без запису (`purgeKeys`), витіснений після старту:
  // лишається лише горизонт кошика ключа, а кошик пари не піднятий — тож
  // рядок тримає поза сховищем саме горизонт ключа.
  it("a key tombstone of the created key evicted after the start (only the key's horizon is left) keeps the row out", async () => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    const [all] = await opened(h, [full()])
    const { epochs } = coreInternals(h.core)
    const before = epochs.now()
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    h.core.commit((w) => w.purge(TASK, { keys: [id] }), h.core.token())
    // Надгробок іншого ключа витісняє надгробок створеного.
    h.core.commit((w) => w.purge(TASK, { keys: [OTHER] }), h.core.token())
    expect(epochs.buriedSince(keyId(TASK, id), before)).toBe(false)
    expect(epochs.evictedSince(keyId(TASK, id), before)).toBe(true)
    expect(epochs.buriedOrEvictedSince(pairId(TASK, S), before)).toBe(false)
    h.port.release()
    const result = await value(m)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    expect(keysIn(all!.handle.getSnapshot().rows)).not.toContain(id)
  })

  // `hide` ключа без запису лишає позначку в епохах (вона переживає запис):
  // власне створення, сховане після старту, не показується до читання.
  it("a hide of the created key after the start keeps the row out", async () => {
    const h = harness()
    const [all] = await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    h.core.commit((w) => w.hide(TASK, [id]), h.core.token())
    h.port.release()
    const result = await value(m)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    expect(keysIn(all!.handle.getSnapshot().rows)).not.toContain(id)
  })

  // Ціна надгробка для власного запису: доказ відсутності ключа без запису (стара
  // репліка), застосований після старту створення, лишає надгробок — власний
  // запис осідає без рядка, а рядок сервера показує наступне читання ключа.
  it("an absence proof of the created key after the start keeps the row out until the next read", async () => {
    const h = harness()
    const [all] = await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    const { epochs } = coreInternals(h.core)
    h.core.commit(
      (w) => w.apply(TASK, { rows: [], absent: [id] }, epochs.next(), null),
      h.core.token()
    )
    h.port.release()
    const result = await value(m)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    expect(keysIn(all!.handle.getSnapshot().rows)).not.toContain(id)
    // Читання після доказу: системне перечитування списку підказує новий
    // рядок, вигляд ключа показує рядок сервера.
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(all!.handle.getSnapshot().hasNewRows).toBe(true)
    const byKey = h.core.view({ kind: "keys", object: TASK, keys: [id] })
    watch(byKey)
    await settle()
    expect(byKey.getSnapshot().rows[0]).toMatchObject({
      key: id,
      state: "synced",
      values: { title: "new" },
    })
  })

  // Версії різних епох не порівнянні (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій»): відповідь іншої епохи версій,
  // ніж поточна епоха сесії, не пишеться й не стає ні в який вигляд
  // (відоме обмеження `docs/architecture/client-write.md` «Відомі обмеження», «Відповідь `create` іншої епохи
  // версій», — рядок покаже наступне читання).
  it("an answer of another version epoch than the session's is placed nowhere", async () => {
    const h = harness()
    const [all] = await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    h.fake.epoch = "f".repeat(64)
    h.port.release()
    const result = await value(m)
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [undefined],
      versionEpoch: undefined,
    })
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    expect(keysIn(all!.handle.getSnapshot().rows)).not.toContain(id)
  })

  // Сховище пам'ятає новішу версію ключа (картку прочитано й закрито до
  // відповіді): старіша версія відповіді не стає рядком.
  it("an answer older than the remembered version of the key is placed nowhere", async () => {
    vi.useFakeTimers()
    const h = harness({ limits: { releaseDelayMs: RELEASE_MS } })
    const [all] = await opened(h, [full()])
    h.port.holdAnswer = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    h.fake.edit(TASK, id, { title: "newer", notes: null })
    const card = h.core.view({ kind: "card", object: TASK, key: id })
    const { unsubscribe } = watch(card)
    await settle()
    expect(card.getSnapshot().rows[0]).toMatchObject({ key: id })
    unsubscribe()
    await vi.advanceTimersByTimeAsync(RELEASE_MS)
    await settle()
    expect(rowsOf(h.core).get(id)).toBeUndefined()
    h.port.release()
    const result = await value(m)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(keysIn(all!.handle.getSnapshot().rows)).not.toContain(id)
  })

  // Ключ результату `create` — id, який згенерував записувач; випадки з відкинутим рядком — вище.
  it("the key of a create is the id the writer generated", async () => {
    const h = harness()
    await opened(h, [full()])
    const result = await value(h.core.create(TASK, { org: S, title: "new" }))
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [expect.objectContaining({ key: id })],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
  })

  // Рядок власного створення об'єкта з позначкою stale-client вставлено й
  // одразу сховано (слот є, значень немає): `rows` підкоряються правилу
  // `RowView`, ключ лишається.
  it("a create hidden by the stale-client mark right after its insert settles with its key and no row", async () => {
    const h = harness()
    await opened(h, [full()])
    h.port.hold = true
    const m = h.core.create(TASK, { org: S, title: "new" })
    await settle()
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    h.core.staleClient(TASK)
    h.port.release()
    const result = await value(m)
    expect(rowsOf(h.core).get(id)?.stale.hidden).toBeDefined()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
  })

  // Вимога знімка й виняток бар'єра — лише для кореня виду скоупу (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня»;
  // `docs/architecture/client-data.md` «Кеш прав клієнта»
  // «Свіжість»): звичайне створення прав не перечитує, а його id не стає
  // скоупом, пари якого знімок не судить.
  it("a non-root create settles with no rights requirement or read and no root exception", async () => {
    const h = harness()
    await opened(h, [full()])
    // Частина `rights`, відправлена до осідання: її відповідь не знімала б
    // винятку, тож виняток для id тримав би пару цього id і після заміни.
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    const reads = h.fake.rightsReads.length
    const result = await value(h.core.create(TASK, { org: S, title: "new" }))
    await settle()
    expect(result.ok).toBe(true)
    const id = result.ok ? result.rows[0]!.key : ""
    expect(h.fake.rightsReads).toHaveLength(reads)
    h.fake.insert(TASK, taskValues(9, { org: id }))
    watch(h.core.view({ kind: "card", object: TASK, key: key(9) }))
    await settle()
    grant(h.fake, snapshotOf([S, T]))
    h.fake.releaseRights()
    await settle()
    expect(h.fake.rightsReads).toHaveLength(reads)
    expect(rowsOf(h.core).get(id)).toBeDefined()
    expect(rowsOf(h.core).get(key(9))).toBeUndefined()
  })

  it("a refusal leaves the mutation failed in the journal and writes nothing", async () => {
    const h = harness()
    await opened(h, [full()])
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    const m = h.core.create(TASK, { org: S, title: "new" })
    const result = await value(m)
    expect(result).toMatchObject({
      ok: false,
      error: { code: "command.forbidden" },
    })
    const [entry] = h.inspect.mutations()
    expect(entry).toMatchObject({ object: TASK, state: "failed" })
    expect(rowsOf(h.core).get(entry!.key)).toBeUndefined()
  })

  it("unknown re-reads the client id by key (client-write.md «Помилки»), writing nothing", async () => {
    const h = harness()
    await opened(h, [full()])
    h.port.refuse = { code: "command.unavailable", fate: "unknown" }
    const m = h.core.create(TASK, { org: S, title: "new" })
    const result = await value(m)
    await settle()
    expect(result.ok).toBe(false)
    const id = (h.port.requests.at(-1)!.operation as { id: string }).id
    const byKey = readsOf(h.fake, TASK).filter(
      (r) =>
        keysOf(r.query).includes(id) ||
        (r.query !== undefined && "id" in r.query && r.query.id === id)
    )
    expect(byKey).toHaveLength(1)
    expect(h.inspect.mutations()).toMatchObject([{ state: "unknown" }])
    expect(rowsOf(h.core).get(id)).toBeUndefined()
  })

  it("a retry refused with exists re-reads the client id, sends nothing by itself and offers only cancel (client-write.md «Помилки»)", async () => {
    const h = harness()
    await opened(h, [full()])
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.create(TASK, { org: S, title: "new" })
    await value(m)
    await settle()
    const status: AnyMutationStatus = statusSourceOf(m)!.status()
    expect(status.state).toBe("failed")
    expect(status.retry).toBeTypeOf("function")
    const id = (h.port.requests[0]!.operation as { id: string }).id
    // Рядок із цим ключем уже є й видимий: тоді ядро відповідає `exists`.
    h.fake.insert(TASK, taskValues(9, { ref: id }))
    h.port.refuse = {
      code: "command.conflict",
      reason: "exists",
      fate: "not_applied",
    }
    const reads = keyReads(h.fake).length
    const again = status.retry!()!
    const result = await value(again)
    await settle()
    expect(result.ok).toBe(false)
    expect(
      h.port.requests.map((r) => (r.operation as { id: string }).id)
    ).toEqual([id, id])
    const reread = keyReads(h.fake).slice(reads)
    expect(reread).toHaveLength(1)
    expect(keysOf(reread[0]!.query)).toEqual([id])
    expect(h.inspect.mutations()).toMatchObject([{ state: "conflict" }])
    expect(statusSourceOf(again)!.status()).toEqual({
      id: again.id,
      state: "conflict",
      error: expect.objectContaining({
        code: "command.conflict",
        reason: "exists",
      }),
      cancel: expect.any(Function),
    })
  })

  it("throws data.creator-member-not-taken for creatorMember on an object that is not a root with a creator", () => {
    const h = harness()
    expect(() =>
      h.core.create(
        TASK,
        { org: S, title: "x" },
        { creatorMember: { user: USER } }
      )
    ).toThrow(
      expect.objectContaining({ code: "data.creator-member-not-taken" })
    )
    expect(h.port.requests).toHaveLength(0)
    // Те саме створення без `creatorMember` викликач уже не помиляється.
    expect(() => h.core.create(TASK, { org: S, title: "x" })).not.toThrow()
  })

  it("names creatorMember and the attributes of the membership object for an unknown name inside it", () => {
    const h = harness()
    let message = ""
    try {
      h.core.create(ORG, {}, { creatorMember: { zzUnknown: 1 } })
    } catch (error) {
      expect(error).toMatchObject({ code: "data.unknown-attribute" })
      message = (error as Error).message
    }
    expect(message).toContain("creatorMember")
    expect(message).toContain(`${orgMember.kind}.${orgMember.name}`)
    expect(message).not.toContain("zzUnknown")
    for (const a of orgMember.attributes) expect(message).toContain(a.name)
  })
})

describe("create with the caller's key (client-write.md «create»)", () => {
  const K = "00000000-0000-4000-8000-00000000abcd"
  const lost: CommandError = { code: "command.unavailable", fate: "unknown" }
  const idsOf = (h: Harness) =>
    h.port.requests.map((r) => (r.operation as { id: string }).id)
  /** The keys of the server rows with the title, by a fresh read of the list. */
  const titled = async (h: Harness, list: ViewHandle, title: string) => {
    list.refresh()
    await settle()
    return keysIn(
      list
        .getSnapshot()
        .rows.filter((r) => "values" in r && r.values.title === title)
    )
  }

  it("a lost answer of a create that wrote: the second create with the key gives no second row and takes the unknown out", async () => {
    const h = harness()
    const [list] = await opened(h, [full()])
    // Сервер записав, а відповідь загубилась.
    h.port.transform = () => {
      throw new CommandFailure(lost)
    }
    const first = h.core.create(TASK, { org: S, title: "new" }, { key: K })
    expect((await value(first)).ok).toBe(false)
    await settle()
    expect(h.inspect.mutations()).toMatchObject([{ state: "unknown" }])
    h.port.transform = undefined
    const second = h.core.create(TASK, { org: S, title: "new" }, { key: K })
    expect(await value(second)).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "exists" },
    })
    await settle()
    expect(idsOf(h)).toEqual([K, K])
    expect(await titled(h, list!.handle, "new")).toEqual([K])
    expect(h.inspect.mutations()).toMatchObject([
      { id: second.id, state: "conflict" },
    ])
  })

  it.each<[string, CommandError, string]>([
    ["unknown", lost, "unknown"],
    [
      "refused with nothing written",
      { code: "command.busy", fate: "not_applied" },
      "failed",
    ],
  ])(
    "a settled %s attempt gives way to a create of the key with other fields; a card of the key shows the row",
    async (_, refusal, state) => {
      const h = harness()
      const [list, card] = await opened(h, [
        full(),
        { kind: "card", object: TASK, key: K },
      ])
      h.port.refuse = refusal
      await value(
        h.core.create(TASK, { org: S, title: "first", notes: "n" }, { key: K })
      )
      await settle()
      expect(h.inspect.mutations()).toMatchObject([{ state }])
      h.port.refuse = undefined
      const again = h.core.create(TASK, { org: S, title: "second" }, { key: K })
      expect(h.inspect.mutations()).toMatchObject([{ id: again.id }])
      expect(await value(again)).toMatchObject({ ok: true, key: K })
      await settle()
      expect(h.inspect.mutations()).toEqual([])
      expect(keysIn(list!.handle.getSnapshot().rows)[0]).toBe(K)
      expect(card!.handle.getSnapshot().rows).toMatchObject([
        { key: K, state: "synced", values: { title: "second" } },
      ])
      expect(await titled(h, list!.handle, "first")).toEqual([])
      expect(await titled(h, list!.handle, "second")).toEqual([K])
    }
  )

  it("an attempt of the key not settled yet, cancelled too, refuses the second create and sends nothing", async () => {
    const h = harness()
    h.fake.insert(TASK, taskValues(9, { ref: K }))
    await opened(h, [{ kind: "card", object: TASK, key: K }])
    // «Скасувати» спробу в дорозі пропонує лише слот `removed`: рядок зник, а
    // його створюють знову.
    h.fake.remove(TASK, K)
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    h.port.hold = true
    const first = h.core.create(TASK, { org: S, title: "new" }, { key: K })
    await settle()
    const again = () =>
      h.core.create(TASK, { org: S, title: "new" }, { key: K })
    const busy = expect.objectContaining({ code: "data.create-key-busy" })
    expect(again).toThrow(busy)
    // Інший ключ не чекає.
    expect(() =>
      h.core.create(TASK, { org: S, title: "x" }, { key: key(77) })
    ).not.toThrow()
    const status: AnyMutationStatus = statusSourceOf(first)!.status()
    status.cancel!()
    await settle()
    // Скасована спроба ще летить і може записати.
    expect(again).toThrow(busy)
    expect(idsOf(h)).toEqual([K, key(77)])
    h.port.hold = false
    h.port.release()
    await value(first)
    await settle()
    expect(again).not.toThrow()
  })

  it("a create of the key called while the unknown one is re-read waits for that read and then runs", async () => {
    const h = harness()
    await opened(h, [full()])
    h.port.refuse = lost
    await value(h.core.create(TASK, { org: S, title: "a" }, { key: K }))
    h.port.refuse = undefined
    const again = h.core.create(TASK, { org: S, title: "b" }, { key: K })
    expect(h.inspect.mutations()).toMatchObject([
      { id: again.id, state: "queued" },
    ])
    expect(await value(again)).toMatchObject({ ok: true, key: K })
    expect(idsOf(h)).toEqual([K, K])
  })

  it("a journal at its limit takes the second create in the place of the first; a refusal keeps the first", async () => {
    const h = harness({ limits: { journalMax: 1 } })
    await opened(h, [full()])
    h.port.refuse = lost
    await value(h.core.create(TASK, { org: S, title: "a" }, { key: K }))
    await settle()
    const other = h.core.create(TASK, { org: S, title: "b" }, { key: key(77) })
    expect(await value(other)).toMatchObject({
      ok: false,
      error: { code: "data.journal-full" },
    })
    expect(h.inspect.mutations()).toMatchObject([{ state: "unknown" }])
    h.port.refuse = undefined
    expect(
      await value(h.core.create(TASK, { org: S, title: "a" }, { key: K }))
    ).toMatchObject({ ok: true, key: K })
  })

  it.each([
    ["not a UUID", TASK, "K1"],
    ["not lowercase", TASK, K.toUpperCase()],
    ["for a scope kind root", ORG, K],
  ])("a key %s is a caller error", async (_, object, given) => {
    const h = harness()
    expect(() => h.core.create(object, {}, { key: given })).toThrow(
      expect.objectContaining({ code: "data.create-key-invalid" })
    )
    await settle()
    expect(h.port.requests).toEqual([])
  })

  it("perform takes the key in the target", async () => {
    const h = harness()
    await opened(h, [full()])
    const made = createWriter(h.core, h.fake.index, noFill).perform(
      TASK,
      "create",
      { new: true, key: K },
      { values: { org: S, title: "new" } }
    )
    expect(await value(made)).toMatchObject({ ok: true, key: K })
    expect(idsOf(h)).toEqual([K])
  })
})

describe("create of a scope kind root (client-write.md «create», ruling 05.12)", () => {
  const rootFull: ViewSpec = { kind: "full", object: ORG }

  it("sends no id; the host learns the server's id from the answer, and the row joins the root's views", async () => {
    const h = harness()
    const [roots] = await opened(h, [rootFull])
    h.port.hold = true
    const m = h.core.create(ORG, {}, { creatorMember: { user: USER } })
    await settle()
    const sent = h.port.requests.at(-1)!.operation as Record<string, unknown>
    expect(sent).not.toHaveProperty("id")
    expect(sent.creatorMember).toBeDefined()
    // До відповіді id немає ніде: ні в сховищі, ні в мутації.
    expect([...rowsOf(h.core, ORG).keys()]).toEqual([])
    expect(Object.keys(m)).toEqual(["id", "settled"])
    // Знімок вимоги осідання чекає: до нього рядок R тримає виняток бар'єра.
    h.fake.holdRights = true
    h.port.release()
    const result = await value(m)
    await settle()
    const id = result.ok ? result.rows[0]!.key : ""
    expect(h.fake.row(ORG, id)).toBeDefined()
    expect(keysIn(roots!.handle.getSnapshot().rows)).toEqual([id])
    expect(h.inspect.mutations()).toEqual([])
    // Членство творця дає R у знімку після осідання (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня»): рядок
    // лишається й після зняття винятку.
    const before = snapshotOf([S, T])
    grant(h.fake, {
      ...before,
      scopeSets: [...before.scopeSets, { scopeKind: SCOPE_KIND_ID, scope: id }],
      rights: [...before.rights, { ...readRow(id), object: "organization" }],
    })
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot.scopeSets).toHaveLength(3)
    expect(keysIn(roots!.handle.getSnapshot().rows)).toEqual([id])
  })

  it.each([
    [
      "a refusal",
      { code: "command.forbidden", fate: "not_applied" } as const,
      "failed",
    ],
    [
      "unknown",
      { code: "command.unavailable", fate: "unknown" } as const,
      "unknown",
    ],
  ])(
    "%s leaves nothing in the store under the local slot key and re-reads no key",
    async (_, refusal, state) => {
      const h = harness()
      await opened(h, [rootFull])
      const reads = readsOf(h.fake, ORG).filter(
        (r) => isKeys(r) || isCard(r)
      ).length
      h.port.refuse = refusal
      const m = h.core.create(ORG, {})
      const result = await value(m)
      await settle()
      expect(result.ok).toBe(false)
      const [entry] = h.inspect.mutations()
      expect(entry).toMatchObject({ object: ORG, state })
      expect([...rowsOf(h.core, ORG).keys()]).toEqual([])
      expect(
        readsOf(h.fake, ORG).filter((r) => isKeys(r) || isCard(r))
      ).toHaveLength(reads)
    }
  )

  it("a purge of another root's pair keeps the values of a root create in flight: retry after a refusal", async () => {
    const h = harness()
    await opened(h, [rootFull])
    h.port.hold = true
    const m = h.core.create(ORG, {})
    await settle()
    h.core.commit((w) => w.purge(ORG, { scope: T }), h.core.token())
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    h.port.release()
    await value(m)
    await settle()
    expect(h.inspect.mutations()).toMatchObject([
      { state: "failed", erased: false },
    ])
    const status: AnyMutationStatus = statusSourceOf(m)!.status()
    expect(status.retry).toBeTypeOf("function")
  })

  // Ключ результату кореня — id єдиної
  // зміни `create` об'єкта кореня у відповіді: `create` іншого об'єкта й
  // `update` кореня не рахуються, а двох таких змін ключ не має.
  const rootAnswer =
    (h: Harness, extra: (change: Record<string, unknown>) => unknown[]) =>
    async () => {
      let created: unknown
      h.port.transform = (value) => {
        const [change] = value.changes as Record<string, unknown>[]
        created = change!.id
        return {
          ...value,
          changes: [
            {
              object: orgMember.id,
              id: OTHER,
              version: 1,
              operation: "create",
            },
            { ...change, id: T, operation: "update" },
            change,
            ...extra(change!),
          ],
        }
      }
      const result = await value(h.core.create(ORG, {}))
      return { result, created }
    }

  it("the key of a root create is the id of the one create change of the root object", async () => {
    const h = harness()
    await opened(h, [rootFull])
    const { result, created } = await rootAnswer(h, () => [])()
    expect(typeof created).toBe("string")
    expect(result).toEqual({
      ok: true,
      key: created,
      rows: [expect.objectContaining({ key: created })],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
  })

  it("a root create whose answer has two create changes of the root object has no key", async () => {
    const h = harness()
    await opened(h, [rootFull])
    const { result, created } = await rootAnswer(h, (change) => [
      { ...change, id: OTHER },
    ])()
    expect(result).toEqual({
      ok: true,
      key: undefined,
      rows: [expect.objectContaining({ key: created })],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
  })

  // Слот рядка кореня — за ключем рядка відповіді, а не за локальним ключем
  // слота журналу.
  it("a root create hidden by the stale-client mark right after its insert settles with its key and no row", async () => {
    const h = harness()
    await opened(h, [rootFull])
    h.port.hold = true
    const m = h.core.create(ORG, {})
    await settle()
    h.core.staleClient(ORG)
    h.port.release()
    const result = await value(m)
    const [id] = [...rowsOf(h.core, ORG).keys()]
    expect(rowsOf(h.core, ORG).get(id!)?.stale.hidden).toBeDefined()
    expect(result).toEqual({
      ok: true,
      key: id,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
  })

  it("takes creatorMember only from a root with a creator", () => {
    const h = harness()
    expect(h.fake.index.byRef.get(MEMBER)).toBeDefined()
    expect(() =>
      h.core.create(ORG, {}, { creatorMember: { user: USER } })
    ).not.toThrow()
  })
})

describe("defaults (client-write.md «create»)", () => {
  const titled = catalogEntryAttribute({
    name: "title",
    defaultValue: "untitled",
  })
  const withDefaults: CatalogEntry = {
    ...taskR,
    attributes: [
      ...taskR.attributes.filter((a) => a.name !== "title"),
      titled,
      catalogEntryAttribute({
        name: "count",
        column: "count",
        type: "Integer",
        defaultValue: 3,
      }),
      catalogEntryAttribute({
        name: "tags",
        column: "tags",
        defaultValue: { empty: true },
      }),
      catalogEntryAttribute({
        name: "meta",
        column: "meta",
        type: "Json",
        defaultValue: { empty: "object" },
      }),
      catalogEntryAttribute({ name: "author", column: "author_id" }),
      catalogEntryAttribute({ name: "region", column: "region_id" }),
    ],
    rights: catalogRights({
      ownership: [
        { carrier: { attribute: "author" }, owner: { users: true } },
        { carrier: { attribute: "region" }, owner: { scopeKind: "region" } },
        { carrier: { key: true }, owner: { users: true } },
      ],
    }),
  }

  function withCatalog() {
    const h = setup({
      rightsSnapshot: true,
      epoch: EPOCH,
      objects: [withDefaults, org],
    })
    grant(h.fake, snapshotOf([S]))
    return h
  }

  it("gives the literals, empty and the user carrier from the rights snapshot; fill stays the database's", async () => {
    const h = withCatalog()
    h.core.requestRights()
    await settle()
    const writer = createWriter(h.core, h.fake.index, noFill)
    expect(writer.defaults(TASK)).toEqual({
      title: "untitled",
      count: 3,
      tags: [],
      meta: {},
      author: USER,
    })
    // Свіжий об'єкт на кожен виклик: форма може його змінювати.
    expect(writer.defaults(TASK)).not.toBe(writer.defaults(TASK))
  })

  it("gives no field the create does not write: neither the author the server fills nor a literal", async () => {
    const byServer = { required: false, insert: false, update: false }
    const h = setup({
      rightsSnapshot: true,
      epoch: EPOCH,
      objects: [
        {
          ...taskR,
          attributes: [
            ...taskR.attributes,
            catalogEntryAttribute({
              ...{ name: "createdBy", column: "created_by_id", type: "UUID" },
              ...byServer,
            }),
            catalogEntryAttribute({
              ...{ name: "total", column: "total", type: "Integer" },
              ...{ ...byServer, defaultValue: 7 },
            }),
            catalogEntryAttribute({ name: "author", column: "author_id" }),
          ],
          rights: catalogRights({
            ownership: ["createdBy", "author"].map((attribute) => ({
              carrier: { attribute },
              owner: { users: true },
            })),
          }),
        },
        org,
      ],
    })
    grant(h.fake, snapshotOf([S]))
    h.core.requestRights()
    await settle()
    // Другий носій доводить, що знімок прав уже є.
    expect(createWriter(h.core, h.fake.index, noFill).defaults(TASK)).toEqual({
      author: USER,
    })
  })

  it("leaves the user carrier empty without a rights snapshot", () => {
    const h = withCatalog()
    expect(
      createWriter(h.core, h.fake.index, noFill).defaults(TASK)
    ).not.toHaveProperty("author")
  })

  it("throws data.unknown-object for a name outside the catalog", () => {
    const h = withCatalog()
    expect(h.core.defaults(TASK)).toBeDefined()
    expect(() => h.core.defaults("Catalog.Nope")).toThrow(
      expect.objectContaining({ code: "data.unknown-object" })
    )
  })
})

describe("the first act of a session: no read gave a version epoch yet (#1548)", () => {
  const started = () => {
    const h = bare({}, { objects: POSTING_OBJECTS })
    h.fake.insert(TASK, taskValues(1, { posted: false, deletionMark: false }))
    const epoch = () => h.inspect.versionEpochs().current
    expect(epoch()).toBeNull()
    return { ...h, epoch }
  }
  const over = (h: ReturnType<typeof started>) => ({
    key: K,
    expectedVersion: h.fake.row(TASK, K)!.version,
  })

  it.each<[string, (h: ReturnType<typeof started>) => Mutation]>([
    [
      "create",
      (h) => h.core.create(TASK, { org: S, title: "new" }, { key: key(9) }),
    ],
    [
      "update",
      (h) =>
        h.core.perform(TASK, "update", over(h), { values: { title: "n" } }),
    ],
    [
      "post",
      (h) => h.core.perform(TASK, "post", over(h), { values: { title: "n" } }),
    ],
  ])(
    "%s knows the version it left with the epoch of the answer; the session takes neither the epoch nor the row",
    async (_, act) => {
      const h = started()
      const result = await act(h).settled
      if (!result.ok) throw new Error("refused")
      expect(result.versionEpoch).toBe(SERVER_EPOCH)
      expect(result.writtenVersions.at(-1)).toBe(
        h.fake.row(TASK, result.key!)!.version
      )
      expect(h.epoch()).toBeNull()
      expect(h.inspect.rowCount()).toBe(0)
    }
  )

  it("a read that brings another epoch before the answer leaves no version", async () => {
    const h = started()
    h.port.hold = true
    h.port.transform = (value) => ({ ...value, epoch: OTHER_EPOCH })
    const m = h.core.create(TASK, { org: S, title: "new" }, { key: key(9) })
    h.core.view({ kind: "card", object: TASK, key: K }).subscribe(() => {})
    await settle()
    expect(h.epoch()).toBe(SERVER_EPOCH)
    h.port.release()
    expect(await m.settled).toMatchObject({
      ok: true,
      writtenVersions: [undefined],
      versionEpoch: undefined,
    })
  })

  it("a mark waiting in the queue keeps the version of its caller", async () => {
    const h = started()
    const target = over(h)
    h.port.hold = true
    void h.core.perform(TASK, "update", target, { values: { title: "n" } })
    void h.core.perform(TASK, "markDeletion", target, { mark: true })
    await settle()
    h.port.release()
    await settle()
    expect(h.port.requests.at(-1)!.operation).toMatchObject({
      action: "markDeletion",
      expectedVersion: target.expectedVersion,
    })
  })
})
