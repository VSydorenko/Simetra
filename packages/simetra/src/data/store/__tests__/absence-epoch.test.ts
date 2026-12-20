import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { DefectFlag } from "../defects"
import type { FakeRead } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type ViewHandle,
  type ViewSpec,
} from "../types"
import {
  ORG,
  TASK,
  isCard,
  isKeys,
  isPage,
  isSection,
  isValued,
  key,
  seed,
  settle,
  setup,
  takeSection,
  taskValues,
  watch,
} from "./core-support"

/*
 * #897 (ядро даних «Відсутній рядок», «Токени й надгробки»): доказ
 * відсутності ключа без запису лишає надгробок ключа зі свіжою епохою, тож
 * читання, що стартувало до застосування доказу й несе рядок, його не садить.
 * Відсутність — видалення чи невидимість під RLS: ядро їх не розрізняє.
 * Живучість: відкинуте читання лишає вигляду вимогу «склад не підтверджено»,
 * і один повтор після доказу садить рядок.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Harness = ReturnType<typeof setup>

const CARD: ViewSpec = { kind: "card", object: TASK, key: key(1) }
const KEYS: ViewSpec = { kind: "keys", object: TASK, keys: [key(1)] }
const SECTION: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: key(1),
  section: "lines",
}
const orgKey = (n: number) => key(10_000 + n)
const CARD_WITH_ORG: ViewSpec = { ...CARD, include: ["org"] }
const ORG_KEYS: ViewSpec = { kind: "keys", object: ORG, keys: [orgKey(1)] }

const shows = (handle: ViewHandle) =>
  handle.getSnapshot().rows.some((row) => isValued(row))
const entryOf = (h: Harness, object: string, k: Key) =>
  coreInternals(h.core)
    .objects.get(object as typeof TASK)!
    .rows.get(k)
const requirementsOf = (h: Harness, kind: ViewSpec["kind"]) =>
  h.inspect
    .sync()
    .find((s) => s.target.kind === "view" && s.target.spec.kind === kind)
    ?.requirements.map((r) => r.kind)
const pendingOf = (h: Harness, test: (read: FakeRead) => boolean) =>
  h.fake.pending.filter(test).length

/** Монтує вигляд і віддає його перше читання, затримане фейком. */
async function mount(
  h: Harness,
  spec: ViewSpec,
  test: (read: FakeRead) => boolean
) {
  const handle = h.core.view(spec)
  watch(handle)
  await settle()
  return { handle, read: h.fake.take(test) }
}

const answer = async (read: FakeRead, at?: number) => {
  read.answer(at)
  await settle()
}

const CARD_FORM = [CARD, isCard] as const
const KEYS_FORM = [KEYS, isKeys] as const

describe("І-897-1: an absence proof without an entry rejects an older read by key", () => {
  it.each([
    ["card", undefined, CARD_FORM, KEYS_FORM, false],
    ["card", "absence-unrecorded", CARD_FORM, KEYS_FORM, true],
    ["list", undefined, KEYS_FORM, CARD_FORM, false],
    ["list", "absence-unrecorded", KEYS_FORM, CARD_FORM, true],
  ] as const)(
    "the older %s read started before the proof (defect %s)",
    async (
      _,
      defect,
      [olderSpec, olderRead],
      [proofSpec, proofRead],
      leaks
    ) => {
      const h = setup({ mode: "manual" })
      if (defect !== undefined) h.inspect.defects.add(defect as DefectFlag)
      seed(h.fake, 1, 1)
      const older = await mount(h, olderSpec, olderRead)
      h.fake.remove(TASK, key(1))
      const proof = await mount(h, proofSpec, proofRead)
      await answer(proof.read)
      // Рядок старшого читання — з його старту, коли рядок ще був.
      await answer(older.read, older.read.issuedAt)
      expect(shows(older.handle)).toBe(leaks)
      expect(entryOf(h, TASK, key(1)) !== undefined).toBe(leaks)
    }
  )

  // Епоха старту доказу не годиться: читання, що стартувало після нього, але
  // до застосування, могло прочитати старішу репліку.
  it("the older read started after the proof started, before it was applied", async () => {
    const h = setup({ mode: "manual" })
    seed(h.fake, 1, 1)
    const list = await mount(h, KEYS, isKeys)
    const card = await mount(h, CARD, isCard)
    h.fake.remove(TASK, key(1))
    await answer(list.read)
    await answer(card.read, card.read.issuedAt)
    expect(shows(card.handle)).toBe(false)
    expect(shows(list.handle)).toBe(false)
    expect(entryOf(h, TASK, key(1))).toBeUndefined()
  })
})

describe("І-897-2: the proof is the same when absence is invisibility under RLS", () => {
  it.each([
    [undefined, false],
    ["absence-unrecorded", true],
  ] as const)(
    "the values of a row hidden from the subject are nowhere after the proof (defect %s)",
    async (defect: DefectFlag | undefined, leaks) => {
      const h = setup({ mode: "manual" })
      if (defect !== undefined) h.inspect.defects.add(defect)
      seed(h.fake, 1, 1)
      const card = await mount(h, CARD, isCard)
      // Сервер ховає рядок від суб'єкта між стартами двох читань.
      h.fake.setVisibleScopes([])
      const list = await mount(h, KEYS, isKeys)
      await answer(list.read)
      await answer(card.read, card.read.issuedAt)
      expect(shows(card.handle)).toBe(leaks)
      if (leaks) return
      // Повтор картки читає вже невидимий рядок: значень так і немає.
      h.fake.deliverAll()
      await settle()
      expect(shows(card.handle)).toBe(false)
      expect(shows(list.handle)).toBe(false)
      expect(entryOf(h, TASK, key(1))).toBeUndefined()
    }
  )
})

describe("І-897-3: an older section read does not return the lines of an owner proven absent", () => {
  it.each([
    [undefined, false],
    ["absence-unrecorded", true],
  ] as const)(
    "the header and the lines of the read older than the proof are not written (defect %s)",
    async (defect: DefectFlag | undefined, leaks) => {
      const h = setup({ mode: "manual" })
      if (defect !== undefined) h.inspect.defects.add(defect)
      seed(h.fake, 1, 1)
      h.fake.setLines(TASK, key(1), "lines", [
        { ref: key(901), qty: 1, lineNumber: 1 },
      ])
      const section = h.core.view(SECTION)
      watch(section)
      await settle()
      const lines = h.fake.take(isSection)
      const header = h.fake.take(isCard)
      h.fake.remove(TASK, key(1))
      const list = await mount(h, KEYS, isKeys)
      await answer(list.read)
      lines.answer(lines.issuedAt)
      header.answer(header.issuedAt)
      await settle()
      expect((section.getSnapshot().section?.lines ?? []).length > 0).toBe(
        leaks
      )
      expect(entryOf(h, TASK, key(1)) !== undefined).toBe(leaks)
    }
  )
})

/*
 * Живучість: доказ відсутності — відповідь старої репліки (рядок на сервері
 * є); читання, що стартувало до його застосування, відкинуто, а повтор після
 * доказу садить рядок. Рівно один повтор, а не цикл.
 */
describe("І-897-4: a read rejected by the proof is repeated once and shows the row", () => {
  it("a card", async () => {
    const h = setup({ mode: "manual" })
    const before = h.fake.clock
    seed(h.fake, 1, 1)
    const card = await mount(h, CARD, isCard)
    const list = await mount(h, KEYS, isKeys)
    // Стара репліка: рядка ще немає.
    await answer(list.read, before)
    await answer(card.read)
    expect(shows(card.handle)).toBe(false)
    expect(requirementsOf(h, "card")).toEqual(["composition-unconfirmed"])
    expect(pendingOf(h, isCard)).toBe(1)
    await answer(h.fake.take(isCard))
    expect(shows(card.handle)).toBe(true)
    expect(requirementsOf(h, "card")).toEqual([])
    expect(pendingOf(h, isCard)).toBe(0)
  })

  it("a keys list", async () => {
    const h = setup({ mode: "manual" })
    const before = h.fake.clock
    seed(h.fake, 1, 1)
    const list = await mount(h, KEYS, isKeys)
    const card = await mount(h, CARD, isCard)
    await answer(card.read, before)
    await answer(list.read)
    expect(shows(list.handle)).toBe(false)
    expect(requirementsOf(h, "keys")).toEqual(["composition-unconfirmed"])
    expect(pendingOf(h, isKeys)).toBe(1)
    await answer(h.fake.take(isKeys))
    expect(shows(list.handle)).toBe(true)
    expect(requirementsOf(h, "keys")).toEqual([])
    expect(pendingOf(h, isKeys)).toBe(0)
  })

  it("an include target of a card", async () => {
    const h = setup({ mode: "manual" })
    const before = h.fake.clock
    h.fake.insert(ORG, { ref: orgKey(1) })
    h.fake.insert(TASK, taskValues(1, { org: orgKey(1) }))
    const card = await mount(h, CARD_WITH_ORG, isCard)
    const orgs = await mount(h, ORG_KEYS, isKeys)
    await answer(orgs.read, before)
    await answer(card.read)
    const refOf = () => {
      const row = card.handle.getSnapshot().rows[0]
      return isValued(row) ? row.refs?.org : undefined
    }
    expect(refOf()?.state).not.toBe("synced")
    expect(entryOf(h, ORG, orgKey(1))).toBeUndefined()
    expect(requirementsOf(h, "card")).toEqual(["composition-unconfirmed"])
    expect(pendingOf(h, isCard)).toBe(1)
    await answer(h.fake.take(isCard))
    expect(refOf()).toMatchObject({ key: orgKey(1), state: "synced" })
    expect(requirementsOf(h, "card")).toEqual([])
    expect(pendingOf(h, isCard)).toBe(0)
  })
})

/*
 * ТЧ, чию шапку тим самим читанням доведено відсутньою (стара репліка):
 * надгробок власника новіший за старт читання, тож його рядки ТЧ відкинуто,
 * а вимоги немає — повтор відкидався б знову. Вигляд порожній до такту
 * `revalidateIntervalMs` (відоме обмеження), без позачергового циклу читань.
 */
describe("a section whose own read proved its owner absent", () => {
  it("stays empty without extra reads until the revalidate tick, which shows the lines of the server", async () => {
    const h = setup({ mode: "manual" })
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", [
      { ref: key(901), qty: 1, lineNumber: 1 },
    ])
    const section = h.core.view(SECTION)
    watch(section)
    await settle()
    // Шапка — зі старої репліки, де власника ще немає; рядки — свіжі.
    takeSection(h.fake, isSection).answer(0)
    await settle()
    expect(section.getSnapshot().section?.lines ?? []).toEqual([])
    const requests = h.fake.requests.length
    await vi.advanceTimersByTimeAsync(
      DEFAULT_CORE_LIMITS.revalidateIntervalMs - 1
    )
    expect(h.fake.requests.length).toBe(requests)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.fake.requests.length).toBe(requests + 1)
    h.fake.deliverAll()
    await settle()
    expect(section.getSnapshot().section).toMatchObject({
      ownerState: "synced",
      lines: [{ key: key(901) }],
    })
    expect(h.fake.pending).toHaveLength(0)
  })
})

/*
 * Доказ іншого читання (стара репліка `keys`) новіший за старт читання ТЧ:
 * шапку й рядки того читання відкинуто, і вигляд ТЧ, як інші читачі, дістає
 * вимогу — один повтор після доказу показує рядки сервера.
 */
describe("a section whose header another read's proof rejected", () => {
  it("is repeated once and shows the lines and the owner state of the server", async () => {
    const h = setup({ mode: "manual" })
    const before = h.fake.clock
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", [
      { ref: key(901), qty: 1, lineNumber: 1 },
    ])
    const section = h.core.view(SECTION)
    watch(section)
    await settle()
    const older = takeSection(h.fake, isSection)
    const list = await mount(h, KEYS, isKeys)
    await answer(list.read, before)
    older.answer()
    await settle()
    expect(section.getSnapshot().section?.lines ?? []).toEqual([])
    expect(requirementsOf(h, "section")).toEqual(["composition-unconfirmed"])
    expect(pendingOf(h, isSection)).toBe(1)
    const requests = h.fake.requests.length
    h.fake.deliverAll()
    await settle()
    expect(section.getSnapshot().section).toMatchObject({
      ownerState: "synced",
      lines: [{ key: key(901) }],
    })
    expect(requirementsOf(h, "section")).toEqual([])
    expect(h.fake.pending).toHaveLength(0)
    expect(h.fake.requests.length).toBe(requests)
  })
})

describe("a card whose row the proof rejected", () => {
  it("writes and holds none of its include targets", async () => {
    const h = setup({ mode: "manual" })
    const before = h.fake.clock
    h.fake.insert(ORG, { ref: orgKey(1) })
    h.fake.insert(TASK, taskValues(1, { org: orgKey(1) }))
    const card = await mount(h, CARD_WITH_ORG, isCard)
    const list = await mount(h, KEYS, isKeys)
    await answer(list.read, before)
    await answer(card.read)
    expect(entryOf(h, TASK, key(1))).toBeUndefined()
    expect(entryOf(h, ORG, orgKey(1))).toBeUndefined()
    expect(h.inspect.owners(ORG, orgKey(1))).toBe(0)
  })
})

/*
 * Системне перечитування картки (`revalidate`), чий рядок відкинув свіжий
 * доказ відсутності іншого читання: цілей `include` не бере (той самий
 * предикат «рядок посаджено», що й завантаження) і вимоги не ставить —
 * вигляд самозцілюється на такті `revalidateIntervalMs` (відоме обмеження).
 */
describe("a system re-read of a card whose row another read's proof rejected", () => {
  it("writes and holds none of its include targets, and the card shows the row after the revalidate tick", async () => {
    const h = setup({ mode: "manual" })
    const card = await mount(h, CARD_WITH_ORG, isCard)
    await answer(card.read)
    expect(shows(card.handle)).toBe(false)
    const before = h.fake.clock
    h.fake.insert(ORG, { ref: orgKey(1) })
    h.fake.insert(TASK, taskValues(1, { org: orgKey(1) }))
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const reread = h.fake.take((r) => r.object === TASK && isKeys(r))
    const list = await mount(h, KEYS, isKeys)
    // Стара репліка: рядка ще немає — свіжий надгробок ключа.
    await answer(list.read, before)
    await answer(reread)
    // Цілі `include` перечитування дочитує окремим запитом до запису.
    expect(pendingOf(h, (r) => r.object === ORG)).toBe(1)
    await answer(h.fake.take((r) => r.object === ORG))
    expect(shows(card.handle)).toBe(false)
    expect(entryOf(h, TASK, key(1))).toBeUndefined()
    expect(entryOf(h, ORG, orgKey(1))).toBeUndefined()
    expect(h.inspect.owners(ORG, orgKey(1))).toBe(0)
    await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.revalidateIntervalMs)
    for (let i = 0; i < 5 && h.fake.pending.length > 0; i++) {
      h.fake.deliverAll()
      await settle()
    }
    const row = card.handle.getSnapshot().rows[0]
    expect(isValued(row)).toBe(true)
    expect(isValued(row) ? row.refs?.org : undefined).toMatchObject({
      key: orgKey(1),
      state: "synced",
    })
  })
})

/*
 * Список (`full`, вікно) з `include`, чий рядок відкинув доказ відсутності
 * картки зі старої репліки (надгробок ключа без запису): цілей відкинутого
 * рядка список не пише й не тримає — той самий предикат `seated`.
 */
const LISTS_WITH_ORG: readonly (readonly [string, ViewSpec])[] = [
  ["full", { kind: "full", object: TASK, include: ["org"] }],
  ["window", { kind: "window", object: TASK, orderBy: [], include: ["org"] }],
]

describe("a list whose row another read's proof rejected", () => {
  it.each(LISTS_WITH_ORG)(
    "a %s view writes and holds none of the include targets of the row",
    async (_, spec: ViewSpec) => {
      const h = setup({ mode: "manual" })
      const before = h.fake.clock
      h.fake.insert(ORG, { ref: orgKey(1) })
      h.fake.insert(TASK, taskValues(1, { org: orgKey(1) }))
      const list = await mount(h, spec, isPage)
      const card = await mount(h, CARD, isCard)
      // Стара репліка: рядка ще немає — свіжий надгробок ключа.
      await answer(card.read, before)
      await answer(list.read)
      expect(entryOf(h, TASK, key(1))).toBeUndefined()
      expect(list.handle.getSnapshot().rows).toEqual([])
      expect(entryOf(h, ORG, orgKey(1))).toBeUndefined()
      expect(h.inspect.owners(ORG, orgKey(1))).toBe(0)
    }
  )
})
