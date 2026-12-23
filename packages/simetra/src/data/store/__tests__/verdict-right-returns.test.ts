import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RightsSnapshot } from "simetra/model"
import type { ViewHandle, ViewSpec } from "../types"
import {
  ORG,
  TASK,
  isCard,
  isKeys,
  isPage,
  isSection,
  isValued,
  readsOf,
  settle,
  taskValues,
} from "./core-support"
import {
  BOTH,
  KEYS,
  LINES,
  PAUSE,
  SECTION,
  passes,
  readsIn,
  release,
  second,
  titleOf,
} from "./read-path-support"
import { T, readRow, scopes, snapshotOf } from "./rights-support"
import { K1, K2, S } from "./store-support"
import { openRow, type OpenRow } from "./verdict-world"

/*
 * Повернення права на пару, чийого рядка сховище не тримає (спека вердикту §8,
 * А.8 «`denied`»): сервер віддав рядок раніше за знімок, що його дозволяє,
 * відповідь відкинуто без запису й хвоста, і повернути рядок може лише вимога
 * складу самого вигляду. Запити задач лічить фейковий сервер.
 */

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const U = "00000000-0000-4000-8000-0000000000c3"
const FULL: ViewSpec = { kind: "full", object: TASK }
const WINDOW: ViewSpec = { kind: "window", object: TASK }
const CARD: ViewSpec = { kind: "card", object: TASK, key: K1 }

/** The view of a row the server already gives, while the client denies T. */
async function denied(spec: ViewSpec, first: RightsSnapshot = scopes(S)) {
  const w = await openRow(first, spec, {}, (fake) => {
    fake.insert(TASK, taskValues(1, { ref: K1, org: T, title: "in T" }))
    fake.setLines(TASK, K1, "lines", LINES)
  })
  release(w)
  // Стан, про який кейс: відповідь була, а сліду від неї немає.
  expect(w.reads()).toBeGreaterThan(0)
  expect([w.rows.get(K1), w.view.getSnapshot().status]).toEqual([
    ...[undefined, "ready"],
  ])
  return w
}

const FORMS = { isCard, isKeys, isPage, isSection }
/** The task reads the server gets while `run` goes, by their form. */
async function formsIn(w: OpenRow, run: () => unknown) {
  const before = w.reads()
  await run()
  await settle()
  return readsOf(w.fake, TASK)
    .slice(before)
    .map((read) =>
      Object.entries(FORMS)
        .filter(([, is]) => is(read))
        .map(([name]) => name)
        .join()
    )
}
const bannerOf = (view: ViewHandle) => view.getSnapshot().hasNewRows
const linesOf = (view: ViewHandle) =>
  view.getSnapshot().section?.lines.length ?? 0

describe("the right to a pair comes back over a row the store does not hold", () => {
  // Склад списку без дії людини сталий (ADR-0080): банер, а рядок — `refresh()`.
  it.each([
    ["full", FULL, "isPage"],
    ["window", WINDOW, "isPage"],
    ["keys", KEYS, "isKeys"],
  ] as const)(
    "%s: one read, the banner, the row by `refresh()`",
    async (_, spec, form) => {
      const w = await denied(spec)
      expect(await formsIn(w, () => w.rights(BOTH))).toEqual([form])
      expect([bannerOf(w.view), titleOf(w.view.getSnapshot())]).toEqual([
        ...[true, undefined],
      ])
      expect(await readsIn(w, passes(PAUSE))).toBe(0)
      w.view.refresh()
      await settle()
      expect([bannerOf(w.view), titleOf(w.view.getSnapshot())]).toEqual([
        ...[false, "in T"],
      ])
      w.close()
    }
  )

  // Картка — одне місце, а не список: рядок показує саме читання, а другий
  // запит — її ліниві поля.
  it("card: one read and its lazy fields, the row without an action", async () => {
    const w = await denied(CARD)
    expect(await formsIn(w, () => w.rights(BOTH))).toEqual(["isKeys", "isCard"])
    expect(titleOf(w.view.getSnapshot())).toBe("in T")
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  // Читання ТЧ несе в тому самому завантаженні і шапку власника.
  it("section: one load, the lines without an action", async () => {
    const w = await denied(SECTION)
    expect(linesOf(w.view)).toBe(0)
    expect(await formsIn(w, () => w.rights(BOTH))).toEqual([
      ...["isSection", "isCard"],
    ])
    expect(linesOf(w.view)).toBe(1)
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  it("an `include` target: one read of the list that refers to it", async () => {
    // Задачі S дозволено весь час; заборонена пара — лише ціль.
    const tasks = snapshotOf([readRow(S)], [S])
    const spec: ViewSpec = { ...FULL, include: ["org"] }
    const w = await openRow(tasks, spec, {}, (fake) => {
      fake.insert(ORG, { ref: S })
      fake.insert(TASK, taskValues(1, { ref: K1, title: "in S" }))
    })
    release(w)
    const target = () => {
      const row = w.view.getSnapshot().rows[0]
      return isValued(row) ? row.refs?.org : undefined
    }
    expect([titleOf(w.view.getSnapshot()), target()]).toEqual([
      ...["in S", null],
    ])
    expect(await formsIn(w, () => w.rights(scopes(S)))).toEqual(["isPage"])
    expect(target()).toMatchObject({ key: S })
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  it("two pairs opened by one snapshot, three views: one read each", async () => {
    const w = await denied(FULL)
    w.fake.insert(TASK, taskValues(2, { ref: K2, org: U, title: "in U" }))
    const others = [await second(w, WINDOW), await second(w)]
    const forms = await formsIn(w, () => w.rights(scopes(S, T, U)))
    expect(forms.sort()).toEqual(["isKeys", "isPage", "isPage"])
    expect([w.view, ...others].map(bannerOf)).toEqual([true, true, true])
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  // Пара звужує й об'єкт, тож показані рядки ховає і перечитує той самий прохід.
  it("a view the narrowing already re-reads is not read twice", async () => {
    const count = async (extra: boolean) => {
      const w = await openRow(scopes(S))
      if (extra)
        w.fake.insert(TASK, taskValues(2, { ref: K2, org: T, title: "in T" }))
      release(w)
      await w.reread()
      const forms = await formsIn(w, async () => {
        await w.rights(BOTH)
        await passes(PAUSE)()
      })
      const seen = [bannerOf(w.view), titleOf(w.view.getSnapshot())]
      w.close()
      return [forms.sort(), seen]
    }
    const own = ["isKeys", "isPage"]
    expect(await count(false)).toEqual([own, [false, "10"]])
    expect(await count(true)).toEqual([own, [true, "10"]])
  })
})

describe("no read without a pair that comes back", () => {
  it.each([
    ["the same rights", scopes(S), scopes(S)],
    ["a loss of a pair", scopes(S, U), scopes(S)],
    [
      "`any` to `own`",
      scopes(S),
      snapshotOf([readRow(S, { extent: "own" })], [S]),
    ],
  ])("%s", async (_, first, next) => {
    for (const spec of [FULL, WINDOW, KEYS, CARD]) {
      const w = await denied(spec, first)
      const got = await readsIn(w, async () => {
        await w.rights(next)
        await passes(PAUSE)()
      })
      expect([spec.kind, got, bannerOf(w.view)]).toEqual([spec.kind, 0, false])
      w.close()
    }
  })
})

describe("two snapshots in a row, each opens a pair", () => {
  /** The list re-read is under way; it saw no row of T yet. */
  async function reading() {
    const w = await openRow(scopes(S), FULL, {}, () => {})
    w.hold()
    await w.reread()
    const older = w.pending()
    expect(older).toHaveLength(1)
    const before = w.fake.clock
    w.fake.insert(TASK, taskValues(1, { ref: K1, org: T, title: "in T" }))
    return {
      w,
      answer: () => w.fake.take((r) => r === older[0]).answer(before),
    }
  }

  it("a read older than the snapshot does not meet the demand", async () => {
    const { w, answer } = await reading()
    await w.rights(BOTH)
    expect(w.pending()).toHaveLength(1)
    answer()
    await settle()
    expect(bannerOf(w.view)).toBe(false)
    const got = await readsIn(w, async () => {
      await w.drain()
      await passes(PAUSE)()
    })
    // Саме перечитування пішло ще до цього відліку: лишилось його осісти.
    expect([got, bannerOf(w.view)]).toEqual([0, true])
    w.close()
  })

  it("both while an older read is under way: one read after it", async () => {
    const { w, answer } = await reading()
    const got = await readsIn(w, async () => {
      await w.rights(BOTH)
      await w.rights(scopes(S, T, U))
      answer()
      await settle()
      await w.drain()
      await passes(PAUSE)()
    })
    expect([got, bannerOf(w.view)]).toEqual([1, true])
    w.close()
  })

  it("the second while the read of the first is under way: one read each", async () => {
    const w = await denied(FULL)
    w.hold()
    expect(await readsIn(w, () => w.rights(BOTH))).toBe(1)
    const got = await readsIn(w, async () => {
      await w.rights(scopes(S, T, U))
      await w.drain()
      await passes(PAUSE)()
    })
    expect([got, bannerOf(w.view)]).toEqual([1, true])
    w.close()
  })
})
