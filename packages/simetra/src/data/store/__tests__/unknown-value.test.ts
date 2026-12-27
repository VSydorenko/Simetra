import { describe, expect, it, vi } from "vitest"
import { catalogIndex, type CatalogEntry } from "simetra/model"
import { createCore, inspectCore } from "../core"
import { createCoreSource, createReadLimiter, type ServerPort } from "../source"
import { createFakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type CoreLimits,
  type CoreSnapshot,
  type ViewHandle,
  type ViewSpec,
} from "../types"
import {
  ORG,
  S,
  TASK,
  isCard,
  isValued,
  key,
  readsOf,
  settle,
  watch,
} from "./core-support"
import { EPOCH } from "./overlay-harness"
import {
  KNOWN,
  NEW_OBJECTS,
  OLD_OBJECTS,
  UNKNOWN,
  knownTask,
  type UnknownField,
} from "./unknown-support"

/*
 * Значення, прислане, але невідоме каталогу клієнта (#1467). Сервер має новий
 * каталог, ядро — старий. Втрата мовчазна, тож кожен випадок спершу доводить,
 * що в сховищі стояло старе значення, а після відповіді — що його там немає.
 */

const K = key(1)
const READS_MAX = 40
const FIELDS = Object.keys(UNKNOWN) as UnknownField[]
const EAGER = FIELDS.filter((field) => field !== "stage")

const CARD: ViewSpec = { kind: "card", object: TASK, key: K }
const LIST: ViewSpec = {
  kind: "window",
  object: TASK,
  orderBy: [{ attribute: "title", direction: "asc" }],
}
const WITH_ORG: ViewSpec = {
  kind: "card",
  object: TASK,
  key: K,
  include: ["org"],
}
const LINES: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: K,
  section: "lines",
}

function coreOver(
  fake: ReturnType<typeof createFakeSource>,
  objects: readonly CatalogEntry[],
  limits?: Partial<CoreLimits>
) {
  const index = catalogIndex(objects)
  const port = { runs: 0, before: undefined as (() => void) | undefined }
  const server: ServerPort = {
    read: fake.server.read,
    async run(request) {
      port.runs++
      port.before?.()
      return fake.server.run(request)
    },
  }
  const core = createCore({
    subject: "u1",
    sortLanguage: "en-US",
    timezone: "UTC",
    source: createCoreSource(
      () => fake.adapter,
      index,
      createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
      server
    ),
    index,
    log: () => {},
    ...(limits === undefined ? {} : { limits }),
  })
  return { core, port, inspect: inspectCore(core) }
}

function setup(epoch: string | null = EPOCH, limits?: Partial<CoreLimits>) {
  const fake = createFakeSource({ objects: NEW_OBJECTS, epoch })
  // Коло читань лінивого поля йде мікрозадачами й завісило б прогін: читання
  // понад межу не дістає відповіді, і тест падає перевіркою.
  fake.hold = () => fake.log.length > READS_MAX
  fake.insert(ORG, { ref: S, ...without(KNOWN, "stage") })
  fake.insert(TASK, knownTask(1))
  return { fake, ...coreOver(fake, OLD_OBJECTS, limits) }
}

const without = (values: Record<string, unknown>, name: string) =>
  Object.fromEntries(Object.entries(values).filter(([k]) => k !== name))

/** The values the first row of the view shows; `undefined` without a row. */
const valuesOf = (handle: ViewHandle) => {
  const row = handle.getSnapshot().rows[0]
  return isValued(row) ? row.values : undefined
}
/** The values of the include target of the first row. */
const targetOf = (handle: ViewHandle) => {
  const row = handle.getSnapshot().rows[0]
  const target = isValued(row) ? row.refs?.org : undefined
  return target != null && isValued(target) ? target.values : undefined
}

/** Own `undefined`: neither a missing key nor `null`. */
const expectUnknown = (
  values: Readonly<Record<string, unknown>> | undefined,
  field: string
) => {
  expect(values).toBeDefined()
  expect(Object.hasOwn(values!, field)).toBe(true)
  expect(values![field]).toBeUndefined()
}

const versionOf = (handle: ViewHandle) => {
  const row = handle.getSnapshot().rows[0]
  if (!isValued(row)) throw new Error("no row")
  return row.version
}

describe("an unknown value replaces the old one in the store", () => {
  const places: {
    place: string
    spec: ViewSpec
    fields: readonly UnknownField[]
    object: string
    key: string
    read: (handle: ViewHandle) => Readonly<Record<string, unknown>> | undefined
  }[] = [
    {
      place: "card",
      spec: CARD,
      fields: FIELDS,
      object: TASK,
      key: K,
      read: valuesOf,
    },
    {
      place: "list",
      spec: LIST,
      fields: EAGER,
      object: TASK,
      key: K,
      read: valuesOf,
    },
    {
      place: "include",
      spec: WITH_ORG,
      fields: EAGER,
      object: ORG,
      key: S,
      read: targetOf,
    },
  ]
  const cases = places.flatMap(({ fields, ...place }) =>
    fields.flatMap((field) =>
      (["newer", "equal"] as const).map((version) => ({
        ...place,
        field,
        version,
      }))
    )
  )
  it.each(cases)(
    "$place, $field, $version version",
    async ({ spec, object, key: k, read, field, version }) => {
      // Без епохи версій ядро не шле `known`, тож за рівної версії сервер
      // віддає повний рядок, а не маркер, який значень не несе.
      const { fake, core } = setup(version === "equal" ? null : EPOCH)
      const handle = core.view(spec)
      watch(handle)
      await settle()
      expect(read(handle)).toHaveProperty(field, KNOWN[field])
      const before = fake.row(object, k)!.version
      if (version === "newer") fake.edit(object, k, { [field]: UNKNOWN[field] })
      else fake.restore(null, object, k, { [field]: UNKNOWN[field] })
      expect(fake.row(object, k)!.version > before).toBe(version === "newer")
      handle.refresh()
      await settle()
      expectUnknown(read(handle), field)
    }
  )

  it.each(EAGER)("the answer of an own write: %s", async (field) => {
    const { fake, core, port } = setup()
    const card = core.view(CARD)
    watch(card)
    await settle()
    expect(valuesOf(card)).toHaveProperty(field, KNOWN[field])
    // Чужий запис стає між показом і власним: поля різні, тож сервер приймає.
    port.before = () => fake.edit(TASK, K, { [field]: UNKNOWN[field] })
    // Лише write-back: перечитування дало б те саме значення саме.
    fake.hold = () => true
    const m = core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: versionOf(card), baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject({ ok: true })
    expect(valuesOf(card)).toHaveProperty("title", "mine")
    expectUnknown(valuesOf(card), field)
    expect(fake.row(TASK, K)!.values).toMatchObject({ [field]: UNKNOWN[field] })
  })

  it("a line of a tabular section", async () => {
    const { fake, core } = setup()
    fake.setLines(TASK, K, "lines", [
      { ref: key(901), status: "Open", lineNumber: 1 },
    ])
    const handle = core.view(LINES)
    watch(handle)
    await settle()
    const line = () => handle.getSnapshot().section!.lines[0]!.values
    expect(line()).toHaveProperty("status", "Open")
    fake.setLines(TASK, K, "lines", [
      { ref: key(901), status: "Fresh", lineNumber: 1 },
    ])
    handle.refresh()
    await settle()
    expectUnknown(line(), "status")
  })

  it("null stays empty and a value that became known replaces the unknown one", async () => {
    const { fake, core } = setup()
    const card = core.view(CARD)
    watch(card)
    await settle()
    for (const [sent, shown] of [
      ["Fresh", undefined],
      [null, null],
      ["Fresh", undefined],
      ["Closed", "Closed"],
    ] as const) {
      fake.edit(TASK, K, { status: sent })
      card.refresh()
      await settle()
      expect(valuesOf(card)).toHaveProperty("status", shown)
      expect(core.writable(TASK, K, "status")).toBe(
        shown === undefined ? "stale-client" : "ok"
      )
    }
  })
})

describe("an unknown value and the freshness of a row", () => {
  it("an unknown lazy field counts as read: the card does not read it again", async () => {
    const { fake, core } = setup()
    fake.edit(TASK, K, { stage: "Fresh" })
    const card = core.view(CARD)
    watch(card)
    await settle()
    expectUnknown(valuesOf(card), "stage")
    const reads = readsOf(fake, TASK).filter(isCard).length
    expect(reads).toBe(1)
    // Кожен новий утримувач і видимість питають, чи картка застаріла.
    core.setVisible(CARD, false)
    core.setVisible(CARD, true)
    watch(core.view(CARD))
    await settle()
    expect(readsOf(fake, TASK).filter(isCard)).toHaveLength(reads)
    expect(card.getSnapshot().status).toBe("ready")
    expect(core.writable(TASK, K, "stage")).toBe("stale-client")
  })

  it("a known marker over a row with an unknown value confirms it", async () => {
    const { fake, core } = setup()
    fake.edit(TASK, K, { status: "Fresh" })
    const list = core.view(LIST)
    watch(list)
    await settle()
    const from = fake.log.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const again = fake.log.slice(from)
    expect(again.map((r) => r.known?.keys)).toEqual([[K]])
    expect(again[0]!.response).toMatchObject({ rows: [0] })
    expectUnknown(valuesOf(list), "status")
  })
})

describe("writable of a field with an unknown value", () => {
  it("stale-client for this field only; the row and its other fields stay ok", async () => {
    const { fake, core } = setup()
    fake.edit(TASK, K, { status: "Fresh" })
    const card = core.view(CARD)
    watch(card)
    await settle()
    expect(card.getSnapshot().isStale).not.toBe(true)
    expect(core.writable(TASK, K)).toBe("ok")
    expect(core.writable(TASK, K, "status")).toBe("stale-client")
    for (const field of ["title", "notes", "subject", "labels", "stage"])
      expect(core.writable(TASK, K, field)).toBe("ok")
  })

  it("an unsent lazy field stays stale-field", async () => {
    const { core } = setup()
    watch(core.view(LIST))
    await settle()
    expect(core.writable(TASK, K, "stage")).toBe("stale-field")
  })
})

describe("a write over a base the client no longer knows", () => {
  const conflict = {
    ok: false,
    error: { code: "command.conflict", reason: "fields", fate: "not_applied" },
  }

  it.each(EAGER)(
    "%s: the old cell against the stored unknown value is a conflict without a run",
    async (field) => {
      const { fake, core, port } = setup()
      const card = core.view(CARD)
      watch(card)
      await settle()
      const expectedVersion = versionOf(card)
      fake.edit(TASK, K, { [field]: UNKNOWN[field] })
      card.refresh()
      await settle()
      const m = core.update(
        TASK,
        K,
        { [field]: null },
        { expectedVersion, baseValues: { [field]: KNOWN[field] } }
      )
      expect(await m.settled).toMatchObject(conflict)
      expect(port.runs).toBe(0)
      expect(fake.row(TASK, K)!.values).toMatchObject({
        [field]: UNKNOWN[field],
      })
    }
  )

  // `undefined` у клітинці — те, що дало б автозбереження, яке взяло базу з
  // показаного рядка: два невідомих не доводять, що це те саме значення.
  it.each([
    ["the stored row", true],
    ["the row a re-read answered", false],
  ])(
    "an undefined cell never equals an unknown value of %s",
    async (_, held) => {
      const { fake, core, port } = setup()
      fake.edit(TASK, K, { status: "Fresh" })
      if (held) {
        watch(core.view(CARD))
        await settle()
        expectUnknown(valuesOf(core.view(CARD)), "status")
      }
      const m = core.update(
        TASK,
        K,
        { status: "Closed" },
        {
          expectedVersion: fake.row(TASK, K)!.version,
          baseValues: { status: undefined },
        }
      )
      const from = readsOf(fake, TASK).length
      expect(await m.settled).toMatchObject(conflict)
      if (!held) expect(readsOf(fake, TASK).length).toBeGreaterThan(from)
      expect(port.runs).toBe(0)
      expect(fake.row(TASK, K)!.values).toMatchObject({ status: "Fresh" })
    }
  )

  it("an undefined cell against a known value is a conflict too", async () => {
    const { fake, core, port } = setup()
    const card = core.view(CARD)
    watch(card)
    await settle()
    const m = core.update(
      TASK,
      K,
      { status: "Closed" },
      { expectedVersion: versionOf(card), baseValues: { status: undefined } }
    )
    expect(await m.settled).toMatchObject(conflict)
    expect(port.runs).toBe(0)
    expect(fake.row(TASK, K)!.values).toMatchObject({ status: "Open" })
  })
})

describe("an unknown value survives the commands of an old client", () => {
  it.each([
    ["markDeletion", { posted: false }, { mark: true }, { deletionMark: true }],
    ["post", { posted: false }, {}, { posted: true }],
    ["unpost", { posted: true }, {}, { posted: false }],
  ] as const)("%s", async (action, before, payload, after) => {
    const { fake, core, port } = setup()
    fake.edit(TASK, K, { ...UNKNOWN, ...before })
    const card = core.view(CARD)
    watch(card)
    await settle()
    for (const field of FIELDS) expectUnknown(valuesOf(card), field)
    const m = core.perform(
      TASK,
      action,
      { key: K, expectedVersion: versionOf(card) },
      payload
    )
    expect(await m.settled).toMatchObject({ ok: true })
    await settle()
    expect(port.runs).toBe(1)
    expect(fake.row(TASK, K)!.values).toMatchObject({ ...UNKNOWN, ...after })
    for (const field of FIELDS) expectUnknown(valuesOf(card), field)
  })
})

describe("an unknown value in the SSR snapshot", () => {
  /** What the browser gets: the snapshot goes through JSON, as through HTML. */
  const through = (snapshot: CoreSnapshot): CoreSnapshot =>
    JSON.parse(JSON.stringify(snapshot)) as CoreSnapshot

  async function served() {
    const made = setup()
    const { fake, core } = made
    fake.setLines(TASK, K, "lines", [
      { ref: key(901), status: "Fresh", lineNumber: 1 },
      { ref: key(902), status: "Open", lineNumber: 2 },
    ])
    fake.edit(ORG, S, without(UNKNOWN, "stage"))
    fake.edit(TASK, K, { ...UNKNOWN, constructor: "Fresh" })
    for (const spec of [WITH_ORG, LIST, LINES]) watch(core.view(spec))
    await settle()
    return { ...made, snapshot: through(core.dehydrate()) }
  }

  it("every field, target and line keeps its three states before the first read", async () => {
    const { fake, snapshot } = await served()
    expect(snapshot.format).toBe(1)
    // Читання стоять: повне перечитування вернуло б загублений ключ саме.
    fake.hold = () => true
    const { core } = coreOver(fake, OLD_OBJECTS)
    core.hydrate(snapshot)
    const card = core.view(WITH_ORG)
    for (const field of [...FIELDS, "constructor"]) {
      expectUnknown(valuesOf(card), field)
      expect(core.writable(TASK, K, field)).toBe("stale-client")
    }
    for (const field of EAGER) {
      expectUnknown(targetOf(card), field)
      expectUnknown(valuesOf(core.view(LIST)), field)
    }
    const [first, second] = core.view(LINES).getSnapshot().section!.lines
    expectUnknown(first!.values, "status")
    expect(second!.values).toHaveProperty("status", "Open")
  })

  it("a field nobody read stays without a key", async () => {
    const { fake, core } = setup()
    watch(core.view(LIST))
    await settle()
    const snapshot = through(core.dehydrate())
    expect(JSON.stringify(snapshot)).not.toContain('"unknown"')
    fake.hold = () => true
    const next = coreOver(fake, OLD_OBJECTS)
    next.core.hydrate(snapshot)
    expect(valuesOf(next.core.view(LIST))).not.toHaveProperty("stage")
    expect(next.core.writable(TASK, K, "stage")).toBe("stale-field")
  })

  it.each<[string, unknown]>([
    ["not a list", "status"],
    ["a name outside the object", ["nothing"]],
    ["the key", ["ref"]],
    ["a field the slot has a value of", ["title"]],
  ])("refuses a list of unknown fields: %s", async (_, unknown) => {
    const { fake, snapshot } = await served()
    const edited = structuredClone(snapshot) as unknown as {
      objects: Record<string, { slots: [unknown, Record<string, unknown>][] }>
    }
    edited.objects[TASK]!.slots[0]![1].unknown = unknown
    const { core } = coreOver(fake, OLD_OBJECTS)
    expect(() => core.hydrate(edited as unknown as CoreSnapshot)).toThrow(
      expect.objectContaining({ code: "data.snapshot-invalid" }) as Error
    )
  })
})

/*
 * Сортування за переліком, якого клієнт уже не знає цілком (#1023): назвати
 * серверу невідоме значення нічим, а прийняте за порожнє воно мовчки обірвало б
 * список на межі сторінки.
 */
describe("a page past an unknown value of the sort", () => {
  // Порядок сервера: Open, Closed, Fresh, порожнє.
  const STATUSES = ["Open", "Closed", "Fresh", "Fresh", null, "Open"]
  const byStatus = (
    kind: "window" | "full",
    direction: "asc" | "desc"
  ): ViewSpec => ({
    kind,
    object: TASK,
    orderBy: [{ attribute: "status", direction, nulls: "last" }],
  })
  const started = (limits: Partial<CoreLimits>) => {
    const o = setup(EPOCH, limits)
    STATUSES.forEach((status, i) => {
      if (i === 0) o.fake.edit(TASK, key(1), { status })
      else o.fake.insert(TASK, { ...knownTask(i + 1), status })
    })
    return o
  }
  const shown = (handle: ViewHandle) =>
    handle.getSnapshot().rows.map((row) => Number(row.key.slice(-2)))

  it("a window keeps its rows, says it with an error, sends nothing and stays writable", async () => {
    const { fake, core, inspect } = started({ windowPage: 2 })
    const list = core.view(byStatus("window", "asc"))
    watch(list)
    await settle()
    list.loadAfter()
    await settle()
    expect(shown(list)).toEqual([1, 6, 2, 3])
    const sent = fake.log.length
    list.loadAfter()
    await settle()
    expect(list.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.stale-client" },
      atEnd: false,
    })
    // Липкої позначки об'єкта немає: рядки не сховано, і писати можна.
    expect(list.getSnapshot().isStale).toBeUndefined()
    expect(shown(list)).toEqual([1, 6, 2, 3])
    expect(fake.log).toHaveLength(sent)
    const row = list.getSnapshot().rows[0]
    if (!isValued(row)) throw new Error("no row")
    const saved = core.update(
      TASK,
      key(1),
      { title: "mine" },
      { expectedVersion: row.version }
    )
    expect(await saved.settled).toMatchObject({ ok: true })
    expect(inspect.rowCount()).toBeGreaterThan(3)
  })

  it("a system re-read of the shown rows keeps the refusal; a page that succeeds lifts it", async () => {
    vi.useFakeTimers()
    try {
      const { fake, core } = started({ windowPage: 2 })
      const list = core.view(byStatus("window", "asc"))
      watch(list)
      const tick = () => vi.advanceTimersByTimeAsync(0)
      await tick()
      list.loadAfter()
      await tick()
      list.loadAfter()
      await tick()
      const refused = {
        status: "error",
        error: { code: "command.stale-client" },
        atEnd: false,
      }
      expect(list.getSnapshot()).toMatchObject(refused)
      const sent = fake.log.length
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      // Перечитування було, а край той самий.
      expect(fake.log.length).toBeGreaterThan(sent)
      expect(list.getSnapshot()).toMatchObject(refused)

      fake.edit(TASK, key(3), { status: "Closed" })
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      list.loadAfter()
      await tick()
      expect(list.getSnapshot().status).toBe("ready")
      expect(shown(list)).toContain(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it("a full list over one page fails whole, without the mark of the object", async () => {
    const { core } = started({ fullPageSize: 4 })
    const list = core.view(byStatus("full", "asc"))
    watch(list)
    await settle()
    expect(list.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.stale-client" },
    })
    expect(list.getSnapshot().isStale).toBeUndefined()
  })

  /**
   * Вікно, чиє останнє читання принесло лише вже показані рядки, а останній із
   * них сервер тим часом перевів у невідоме значення: курсор пам'ятає саме вікно.
   */
  const stuck = async () => {
    const o = setup(EPOCH, { windowPage: 2 })
    const statuses = [
      "Open",
      "Open",
      "Closed",
      "Closed",
      "Fresh",
      "Fresh",
      null,
    ]
    statuses.forEach((status, i) => {
      if (i === 0) o.fake.edit(TASK, key(1), { status })
      else o.fake.insert(TASK, { ...knownTask(i + 1), status })
    })
    const spec = byStatus("window", "asc")
    const list = o.core.view(spec)
    watch(list)
    await settle()
    list.loadAfter()
    await settle()
    for (const n of [1, 2]) o.fake.edit(TASK, key(n), { status: "Fresh" })
    list.loadAfter()
    await settle()
    expect(shown(list)).toEqual([1, 2, 3, 4])
    expect(list.getSnapshot()).toMatchObject({ status: "ready", atEnd: false })
    return { ...o, list, spec }
  }

  it("a cursor the window remembers stays unknown through the SSR snapshot", async () => {
    const { fake, core, spec } = await stuck()
    const snapshot = JSON.parse(
      JSON.stringify(core.dehydrate())
    ) as CoreSnapshot
    const next = coreOver(fake, OLD_OBJECTS, { windowPage: 2 })
    next.core.hydrate(snapshot)
    const list = next.core.view(spec)
    watch(list)
    list.loadAfter()
    await settle()
    expect(list.getSnapshot()).toMatchObject({
      error: { code: "command.stale-client" },
      atEnd: false,
    })
    expect(shown(list)).not.toContain(7)
  })

  it("a full list keeps the order of an unknown value through the SSR snapshot", async () => {
    const { fake, core } = started({})
    const spec = byStatus("full", "asc")
    const list = core.view(spec)
    watch(list)
    await settle()
    // Open, Closed, невідоме, порожнє.
    expect(shown(list)).toEqual([1, 6, 2, 3, 4, 5])
    const snapshot = JSON.parse(
      JSON.stringify(core.dehydrate())
    ) as CoreSnapshot
    fake.hold = () => true
    const next = coreOver(fake, OLD_OBJECTS)
    next.core.hydrate(snapshot)
    const held = next.core.view(spec)
    watch(held)
    await settle()
    expect(shown(held)).toEqual([1, 6, 2, 3, 4, 5])
  })

  it("the window goes on once the row has a known value again", async () => {
    const { fake, core, list } = await stuck()
    list.loadAfter()
    await settle()
    expect(list.getSnapshot().status).toBe("error")
    for (const n of [1, 2]) {
      fake.edit(TASK, key(n), { status: "Closed" })
      watch(core.view({ kind: "card", object: TASK, key: key(n) }))
    }
    await settle()
    // Перша сторінка — уже показані 3 і 4, друга — рядки за ними.
    for (let i = 0; i < 2; i++) {
      list.loadAfter()
      await settle()
    }
    expect(list.getSnapshot().status).toBe("ready")
    expect(shown(list)).toEqual(expect.arrayContaining([5, 6]))
  })

  it("a loaded full list goes on updating when the new value stands inside the order", async () => {
    vi.useFakeTimers()
    try {
      const inside = NEW_OBJECTS.map((o) => ({
        ...o,
        attributes: o.attributes.map((a) => {
          if (a.enumValues === undefined) return a
          const [open, closed, fresh] = a.enumValues
          return { ...a, enumValues: [open!, fresh!, closed!] }
        }),
      }))
      const fake = createFakeSource({ objects: inside, epoch: EPOCH })
      const statuses = ["Open", "Fresh", "Fresh", "Closed", "Closed"]
      statuses.forEach((status, i) =>
        fake.insert(TASK, { ...knownTask(i + 1), status })
      )
      const { core } = coreOver(fake, OLD_OBJECTS, { fullPageSize: 4 })
      const list = core.view(byStatus("full", "asc"))
      watch(list)
      await vi.advanceTimersByTimeAsync(0)
      expect(list.getSnapshot().status).toBe("ready")
      fake.edit(TASK, key(1), { title: "theirs" })
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      expect(list.getSnapshot().status).toBe("ready")
      expect(valuesOf(list)).toMatchObject({ title: "theirs" })
    } finally {
      vi.useRealTimers()
    }
  })

  it("an empty value on the edge is still a cursor", async () => {
    const { core } = started({ windowPage: 2 })
    const list = core.view({
      kind: "window",
      object: TASK,
      orderBy: [{ attribute: "status", direction: "desc", nulls: "first" }],
      where: { attribute: "title", op: "in", value: ["t5", "t2", "t1", "t6"] },
    })
    watch(list)
    await settle()
    expect(shown(list)).toEqual([5, 2])
    list.loadAfter()
    await settle()
    expect(shown(list)).toEqual([5, 2, 1, 6])
  })
})

/*
 * Значення переставили, а вкладка тримає старий порядок (відоме обмеження):
 * місця рядків можуть різнитись до перезавантаження, але зайвих читань бути не
 * сміє. Міра — та сама робота, коли порядок спільний.
 */
describe("the server has another order of the values", () => {
  const reversed = NEW_OBJECTS.map((o) => ({
    ...o,
    attributes: o.attributes.map((a) =>
      a.enumValues === undefined
        ? a
        : { ...a, enumValues: [...a.enumValues].reverse() }
    ),
  }))
  const readsOver = async (
    objects: readonly CatalogEntry[],
    kind: "window" | "full"
  ) => {
    vi.useFakeTimers()
    try {
      const fake = createFakeSource({ objects, epoch: EPOCH })
      const statuses = ["Open", "Closed", "Open", "Closed", "Open", "Closed"]
      statuses.forEach((status, i) =>
        fake.insert(TASK, { ...knownTask(i + 1), status })
      )
      const { core } = coreOver(fake, OLD_OBJECTS, {
        windowPage: 2,
        fullPageSize: 2,
      })
      const list = core.view({
        kind,
        object: TASK,
        orderBy: [{ attribute: "status", direction: "asc" }],
      })
      watch(list)
      await vi.advanceTimersByTimeAsync(0)
      list.loadAfter()
      await vi.advanceTimersByTimeAsync(0)
      const row = list.getSnapshot().rows[0]
      if (!isValued(row)) throw new Error("no row")
      // Власний запис переносить рядок в інший кінець порядку.
      const saved = core.update(
        TASK,
        row.key,
        { status: row.values.status === "Open" ? "Closed" : "Open" },
        { expectedVersion: row.version }
      )
      await vi.advanceTimersByTimeAsync(0)
      expect(await saved.settled).toMatchObject({ ok: true })
      /** Читання за одну хвилину: строк звірки вигляду. */
      const minute = async () => {
        const before = fake.log.length
        await vi.advanceTimersByTimeAsync(60_000)
        return fake.log.length - before
      }
      const first = await minute()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      return { first, later: await minute() }
    } finally {
      vi.useRealTimers()
    }
  }

  // `full` звіряє сторінки за своїми межами, і чужий порядок їх не підтверджує:
  // тоді список читається ще раз цілим.
  it.each(["window", "full"] as const)(
    "%s: one check a minute, not reading in a circle",
    async (kind) => {
      const shared = await readsOver(NEW_OBJECTS, kind)
      const other = await readsOver(reversed, kind)
      expect(shared.later).toBeGreaterThan(0)
      expect(other.later).toBe(other.first)
      expect(other.later).toBeLessThanOrEqual(2 * shared.later)
    }
  )
})
