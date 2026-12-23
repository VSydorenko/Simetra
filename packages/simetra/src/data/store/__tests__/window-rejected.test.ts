import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import { derivedInputChanged } from "../sync/target-state"
import { type CoreLimits, type ViewHandle, type ViewSpec } from "../types"
import {
  ORG,
  S,
  TASK,
  isPage,
  isValued,
  key,
  org,
  settle,
  setup,
  taskValues,
  watch,
} from "./core-support"
import { T, grant, readRow, snapshotOf, taskR } from "./rights-support"

/*
 * Кінець і край списку рахує лише застосована цілою відповідь: рядок, якого
 * сховище не прийняло, не доводить ні `atEnd`, ні курсора
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»).
 */

const WINDOW: ViewSpec = { kind: "window", object: TASK }

const BOTH = () => snapshotOf([readRow(S), readRow(T)])
function open(limits: Partial<CoreLimits> = {}, snapshot = BOTH()) {
  const h = setup({
    rightsSnapshot: true,
    objects: [taskR, { ...org, rights: taskR.rights! }],
    limits: { windowPage: 2, ...limits },
  })
  grant(h.fake, snapshot)
  return h
}
type H = ReturnType<typeof open>
type Read = H["fake"]["pending"][number]

const add = (h: H, n: number, scope = S) =>
  h.fake.insert(TASK, taskValues(n, { org: scope }))
const keysShown = (v: ViewHandle) =>
  v
    .getSnapshot()
    .rows.filter(isValued)
    .map((r) => r.key)
const keys = (...of: number[]) => of.map((n) => key(n))

/** Читання сторінки за краєм: умова курсора — єдина в цих виглядів. */
const isMore = (read: Pick<Read, "query">) =>
  read.query !== undefined &&
  isPage(read) &&
  "where" in read.query &&
  read.query.where !== undefined
const pagesOf = (h: H) => h.fake.log.filter(isMore).length
const windowState = (h: H) =>
  h.inspect
    .sync()
    .find((x) => x.target.kind === "view" && x.target.spec.kind === "window")!

/** Вигляд, що встиг завантажитись, і його знімки. */
async function shown(h: H, spec: ViewSpec) {
  const view = h.core.view(spec)
  const { seen } = watch(view)
  await settle()
  expect(view.getSnapshot().status).toBe("ready")
  return { view, seen }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe("a window page with a row rejected by a newer absence does not enter the window", () => {
  /**
   * Сторінка в польоті, рядок `n` якої сховище відкине: інший вигляд дістав
   * новіше «рядка немає», а на сервері рядок знову видно.
   */
  async function rejectedPage(
    h: H,
    view: ViewHandle,
    n: number,
    more: "loadAfter" | "loadBefore" = "loadAfter"
  ) {
    h.fake.hold = () => true
    view[more]()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const page = h.fake.take(0)
    watch(h.core.view({ kind: "keys", object: TASK, keys: [key(n)] }))
    await settle()
    h.fake.setVisibleScopes([])
    while (h.fake.pending.length > 0) h.fake.take(0).answer()
    await settle()
    h.fake.setVisibleScopes(undefined)
    return page
  }

  it("the last page, its repeat held and then failed: no atEnd, no request until loadAfter, then one with the row in its place", async () => {
    const h = open()
    for (const n of [1, 2, 3]) add(h, n)
    const { view, seen } = await shown(h, WINDOW)
    expect(view.getSnapshot().atEnd).toBe(false)
    const page = await rejectedPage(h, view, 3)
    const sent = pagesOf(h)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    // Одна відкинута відповідь — один повтор, з того самого місця.
    expect(pagesOf(h)).toBe(sent + 1)
    expect(view.getSnapshot().atEnd).toBe(false)
    const repeat = h.fake.take(isMore)
    expect(repeat.query).toEqual(page.query)
    repeat.fail("command.unavailable")
    await settle()
    expect(view.getSnapshot().atEnd).toBe(false)
    expect(windowState(h).flights).not.toContainEqual({ kind: "page" })
    expect(pagesOf(h)).toBe(sent + 1)
    for (const snap of seen) expect(snap.atEnd).toBe(false)
    h.fake.hold = undefined
    view.loadAfter()
    await settle()
    expect(pagesOf(h)).toBe(sent + 2)
    expect(keysShown(view)).toEqual(keys(1, 2, 3))
    expect(view.getSnapshot().atEnd).toBe(true)
  })

  it("a page in the middle, its repeat failed: the next loadAfter reads the same place, no row is skipped", async () => {
    const h = open()
    for (const n of [1, 2, 3, 4, 5]) add(h, n)
    const { view } = await shown(h, WINDOW)
    const page = await rejectedPage(h, view, 4)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    // Сторінка входить цілою: прийнятий рядок 3 чекає повтору.
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(keys(1, 2))
    // Прийнятий рядок без власника сховище не тримає.
    const rows = coreInternals(h.core).objects.get(TASK)!.rows
    expect(rows.get(key(3))).toBeUndefined()
    expect(rows.get(key(2))).toBeDefined()
    h.fake.take(isMore).fail("command.unavailable")
    await settle()
    h.fake.hold = undefined
    view.loadAfter()
    await settle()
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(keys(1, 2, 3, 4))
    view.loadAfter()
    await settle()
    expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(
      keys(1, 2, 3, 4, 5)
    )
    expect(view.getSnapshot().atEnd).toBe(true)
  })

  // Відкинуто рядок біля вікна: увійди решта сторінки сама, повтор поставив би
  // його з іншого боку від неї.
  it.each(["loadAfter", "loadBefore"] as const)(
    "%s: after the repeat every row stands once, in server order",
    async (more) => {
      const h = open()
      for (const n of [1, 2, 3, 4, 5, 6]) add(h, n)
      const { view } = await shown(h, WINDOW)
      view.loadAfter()
      await settle()
      if (more === "loadBefore") {
        // Вікно посеред порядку: перша сторінка пішла з purge.
        h.core.commit(
          (w) => w.purge(TASK, { keys: keys(1, 2) }),
          h.core.token()
        )
        const s = [...coreInternals(h.core).registry.subsets()].find(
          (sub) => sub.form.spec.kind === "window"
        )!
        s.window = { ...s.window!, atStart: false }
        s.targetState = derivedInputChanged(s.targetState, "affected")
        expect(keysShown(view)).toEqual(keys(3, 4))
      }
      const page = await rejectedPage(
        h,
        view,
        more === "loadBefore" ? 2 : 5,
        more
      )
      h.fake.hold = undefined
      page.answer(page.issuedAt)
      await settle()
      expect(view.getSnapshot().rows.map((r) => r.key)).toEqual(
        more === "loadBefore" ? keys(1, 2, 3, 4) : keys(1, 2, 3, 4, 5, 6)
      )
    }
  )

  // Ціль `include` відкидає сторінку так само: якби рядки ввійшли без неї,
  // повтор дописав би за край рядок, що тим часом з'явився всередині сторінки.
  it("an include target of the page rejected by a newer absence: the page waits for the repeat, a row added meanwhile stands in server order", async () => {
    const h = open()
    for (const [ref, name] of [
      [S, "A"],
      [T, "B"],
    ])
      h.fake.insert(ORG, { ref, name })
    for (const n of [1, 2]) add(h, n)
    for (const n of [4, 6]) add(h, n, T)
    const { view } = await shown(h, { ...WINDOW, include: ["org"] })
    h.fake.hold = () => true
    view.loadAfter()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const page = h.fake.take(0)
    watch(h.core.view({ kind: "keys", object: ORG, keys: [T] }))
    await settle()
    h.fake.setVisibleScopes([])
    while (h.fake.pending.length > 0) h.fake.take(0).answer()
    await settle()
    h.fake.setVisibleScopes(undefined)
    const sent = pagesOf(h)
    h.fake.hold = isMore
    page.answer(page.issuedAt)
    await settle()
    expect(pagesOf(h)).toBe(sent + 1)
    expect(keysShown(view)).toEqual(keys(1, 2))
    add(h, 3)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4))
    view.loadAfter()
    await settle()
    expect(keysShown(view)).toEqual(keys(1, 2, 3, 4, 6))
  })
})
