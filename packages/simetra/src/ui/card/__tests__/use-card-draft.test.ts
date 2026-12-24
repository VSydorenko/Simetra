// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { writerOf, type DataWriter } from "simetra/data"
import {
  DataRuntimeProvider,
  useRow,
  useRows,
  type UseRowResult,
} from "simetra/data/react"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { failedWrite } from "../../../data/__tests__/support"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  createDataRuntime,
  type DataRuntime,
} from "../../../data/runtime/runtime"
import {
  OBJECTS,
  TASK,
  isCard,
  key,
  seed,
  settle,
} from "../../../data/store/__tests__/core-support"
import {
  T,
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  TEST_SCOPE,
  createTestRuntime,
  testCatalog,
  testRuntimeOf,
} from "../../../data/store/testing/test-runtime"
import { useCardDraft } from "../use-card-draft"

// Проводка хука до сховища, якої тести картки не бачать: дії в одній події
// без кадру між ними й скидання на `purged` без перемонтування.

const K = key(1)
const EPOCH = "e".repeat(64)
const OTHER = "f".repeat(64)
let runtime: DataRuntime | undefined
afterEach(() => {
  cleanup()
  runtime?.dispose()
})

async function opened(
  /** Runs over the live runtime before the card is mounted. */
  before?: (runtime: DataRuntime, fake: FakeSource) => Promise<void>,
  init: Partial<Parameters<typeof createTestRuntime>[0]> & {
    epoch?: string | null
    objects?: typeof OBJECTS
  } = {}
) {
  const { epoch = EPOCH, objects = OBJECTS, ...rest } = init
  const fake = createFakeSource({ objects, epoch })
  seed(fake, 1, 1)
  const made = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
    ...rest,
  })
  runtime = made.runtime
  await before?.(made.runtime, fake)
  const holder = createRuntimeHolder(made.runtime)
  /** Mounts one more card of the same row over the same runtime. */
  const mount = () =>
    renderHook(
      (patch: Partial<UseRowResult>) => {
        const card = useRow({ object: TASK, id: K })
        return useCardDraft({
          object: TASK,
          id: K,
          card: { ...card, ...patch },
        })
      },
      {
        initialProps: {},
        wrapper: (props: { children: ReactNode }) =>
          createElement(DataRuntimeProvider, { holder }, props.children),
      }
    )
  const { result, rerender } = mount()
  await act(async () => void (await settle()))
  const sent = () =>
    made.wire.calls.flatMap(({ request }) =>
      request.type === "run" ? [request.operation] : []
    )
  /** The pair of every `run`; no `versionEpoch` — the request has none. */
  const pairs = () =>
    made.wire.calls.flatMap(({ request }) => {
      if (request.type !== "run") return []
      const { expectedVersion } = request.operation as {
        expectedVersion?: number
      }
      return [
        "versionEpoch" in request
          ? { expectedVersion, versionEpoch: request.versionEpoch }
          : { expectedVersion },
      ]
    })
  return { draft: result, rerender, mount, sent, pairs, wire: made.wire, fake }
}

describe("useCardDraft — сховище чернетки", () => {
  it("правка, а за нею save в тій самій події шле нову правку", async () => {
    const o = await opened()
    act(() => o.draft.current.setValue("title", "first"))
    await act(async () => {
      o.draft.current.setValue("title", "second")
      o.draft.current.setValue("notes", "added")
      o.draft.current.save()
      await settle()
    })
    expect(o.sent()).toMatchObject([
      { values: { title: "second", notes: "added" } },
    ])
    // Послано все, тож успіх лишає чисту чернетку.
    expect(o.draft.current).toMatchObject({ state: "idle", edited: new Set() })
  })

  // Стандартні редактори такого не дають; власний редактор хоста може.
  it("значення без повної копії: save кидає викликачеві, правки лишаються й виправлена йде", async () => {
    const o = await opened()
    act(() => {
      o.draft.current.setValue("notes", "kept")
      o.draft.current.setValue("title", new Date(0))
    })
    act(() =>
      expect(() => o.draft.current.save()).toThrow(
        expect.objectContaining({ code: "data.value-not-copyable" })
      )
    )
    expect(o.sent()).toEqual([])
    expect(o.draft.current).toMatchObject({
      state: "idle",
      canSave: true,
      edited: new Set(["notes", "title"]),
    })
    act(() => o.draft.current.setValue("title", "fixed"))
    await act(async () => {
      o.draft.current.save()
      await settle()
    })
    expect(o.sent()).toMatchObject([
      { values: { title: "fixed", notes: "kept" } },
    ])
    expect(o.draft.current).toMatchObject({ state: "idle", edited: new Set() })
  })

  it("purged скидає чернетку й без перемонтування: рядок, що повернувся, правок не має", async () => {
    const o = await opened()
    act(() => o.draft.current.setValue("title", "mine"))
    expect(o.draft.current.values).toMatchObject({ title: "mine" })
    o.rerender({ status: "purged" })
    expect(o.draft.current.state).toBe("purged")
    o.rerender({})
    expect(o.draft.current).toMatchObject({ state: "idle", edited: new Set() })
    expect(o.draft.current.values).toMatchObject({ title: "t1" })
  })

  it("пізній успіх спроби до скидання не чіпає нової чернетки", async () => {
    const o = await opened()
    o.wire.hold = true
    act(() => o.draft.current.setValue("title", "old"))
    await act(async () => {
      o.draft.current.save()
      await settle()
    })
    expect(o.sent()).toHaveLength(1)
    o.rerender({ status: "purged" })
    o.rerender({})
    act(() => o.draft.current.setValue("title", "new"))
    const { base } = o.draft.current
    await act(async () => {
      o.wire.release()
      await settle()
    })
    // Відповідь справді дійшла: рядок уже нової версії, а база стара.
    expect(o.draft.current.shown?.version).toBeGreaterThan(base!.version)
    expect(o.draft.current).toMatchObject({ edited: new Set(["title"]), base })
    expect(o.draft.current.values).toMatchObject({ title: "new" })
  })

  it("відмова й пізніша правка: «Повторити» немає, «Зберегти» шле поточні значення", async () => {
    const o = await opened()
    const acted = (run: () => void) =>
      act(async () => {
        run()
        await settle()
      })
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    act(() => o.draft.current.setValue("title", "first"))
    await acted(() => o.draft.current.save())
    act(() => o.draft.current.setValue("title", "later"))
    expect(o.draft.current).toMatchObject({ state: "failed", canRetry: false })
    // Ядро повтор дає: не пропонує його саме чернетка.
    expect(o.draft.current.actions.retry).toBeTypeOf("function")
    await acted(() => o.draft.current.retry())
    expect(o.sent()).toHaveLength(1)
    await acted(() => o.draft.current.save())
    expect(o.sent()).toMatchObject([
      { values: { title: "first" } },
      { values: { title: "later" } },
    ])
    expect(o.draft.current).toMatchObject({ state: "idle", edited: new Set() })
    expect(o.fake.row(TASK, K)!.values.title).toBe("later")
  })

  const acted = (run: () => void) =>
    act(async () => {
      run()
      await settle()
    })

  it("правка з відмовою кодека, а за нею save в тій самій події — запису немає", async () => {
    const o = await opened()
    act(() => o.draft.current.setValue("title", "good"))
    // Останній кадр дозволяв зберегти.
    expect(o.draft.current.canSave).toBe(true)
    await acted(() => {
      o.draft.current.setValue("title", "bad", {
        code: "command.invalid",
        path: "title",
        pathKind: "attribute",
      })
      o.draft.current.save()
    })
    expect(o.sent()).toEqual([])
    expect(o.draft.current).toMatchObject({
      state: "idle",
      edited: new Set(["title"]),
    })
  })

  it("чиста чернетка: правка й save в одній події — запис іде", async () => {
    const o = await opened()
    expect(o.draft.current.canSave).toBe(false)
    const version = o.draft.current.shown!.version
    await acted(() => {
      o.draft.current.setValue("title", "mine")
      o.draft.current.save()
    })
    expect(o.sent()).toMatchObject([
      { values: { title: "mine" }, expectedVersion: version },
    ])
  })

  it("save, save і cancel в одній події — один запис, правка лишається", async () => {
    const o = await opened()
    o.wire.hold = true
    act(() => o.draft.current.setValue("title", "mine"))
    await acted(() => {
      o.draft.current.save()
      o.draft.current.save()
      o.draft.current.cancel()
    })
    expect(o.draft.current).toMatchObject({
      state: "saving",
      values: { title: "mine" },
    })
    await acted(() => o.wire.release())
    expect(o.sent()).toHaveLength(1)
    expect(o.draft.current).toMatchObject({ state: "idle", edited: new Set() })
  })

  it("cancel у saving і в unknown правок не чіпає; dismiss знімає лише показ", async () => {
    const o = await opened()
    o.wire.hold = true
    act(() => o.draft.current.setValue("title", "mine"))
    await acted(() => o.draft.current.save())
    act(() => o.draft.current.cancel())
    expect(o.draft.current).toMatchObject({
      state: "saving",
      canCancel: false,
      values: { title: "mine" },
    })
    await acted(() => o.wire.release())
    act(() => o.draft.current.setValue("title", "again"))
    o.wire.replies.push(new Error("network"))
    await acted(() => o.draft.current.save())
    expect(o.draft.current.state).toBe("unknown")
    act(() => o.draft.current.cancel())
    expect(o.draft.current).toMatchObject({
      state: "unknown",
      canCancel: false,
      edited: new Set(["title"]),
      values: { title: "again" },
    })
    act(() => o.draft.current.dismiss())
    expect(o.draft.current).toMatchObject({
      state: "idle",
      canCancel: true,
      values: { title: "again" },
    })
  })

  describe("запис завис: межа часу 75 с (#1347)", () => {
    beforeEach(() => void vi.useFakeTimers())
    // Рантайм закривається до справжніх таймерів: його таймери — фейкові.
    afterEach(() => {
      cleanup()
      runtime?.dispose()
      vi.useRealTimers()
    })
    const go = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
        await settle()
      })
    const hung = async () => {
      const o = await opened()
      act(() => void o.draft.current.setValue("title", "mine"))
      o.wire.hold = true
      await acted(() => o.draft.current.save())
      await go(74_000)
      expect(o.draft.current).toMatchObject({ state: "saving", canSave: false })
      await go(2_000)
      return o
    }

    it("картка каже «невідомо», введене на місці; після «Скасувати показ» зберігає знову", async () => {
      const o = await hung()
      expect(o.draft.current).toMatchObject({
        state: "unknown",
        canSave: false,
        canRetry: false,
        values: { title: "mine" },
      })
      // Вихід уже питає про незбережене, а не чекає на запис.
      expect(o.draft.current.atRisk()).toBe("unsaved")
      act(() => o.draft.current.dismiss())
      expect(o.draft.current).toMatchObject({
        state: "idle",
        canSave: true,
        values: { title: "mine" },
      })
      o.wire.hold = false
      await acted(() => o.draft.current.save())
      await go(1_000)
      expect(o.fake.row(TASK, K)!.values.title).toBe("mine")
      expect(o.draft.current).toMatchObject({
        state: "idle",
        edited: new Set(),
      })
      expect(o.sent()).toHaveLength(2)
    })

    it("перший запис закомітився пізно: нова правка лишається в картці як конфлікт", async () => {
      const o = await hung()
      await acted(() => o.wire.release())
      expect(o.fake.row(TASK, K)!.values.title).toBe("mine")
      expect(o.draft.current.state).toBe("unknown")
      act(() => o.draft.current.dismiss())
      act(() => void o.draft.current.setValue("title", "second"))
      await acted(() => o.draft.current.save())
      await go(1_000)
      expect(o.fake.row(TASK, K)!.values.title).toBe("mine")
      expect(o.draft.current).toMatchObject({
        state: "conflict",
        values: { title: "second" },
      })
    })
  })

  it("рантайм закрито — save нічого не шле", async () => {
    const o = await opened()
    act(() => o.draft.current.setValue("title", "mine"))
    expect(o.draft.current.canSave).toBe(true)
    await acted(() => {
      runtime!.dispose()
      o.draft.current.save()
    })
    expect(o.draft.current.canSave).toBe(false)
    await acted(() => o.draft.current.save())
    expect(o.sent()).toEqual([])
  })

  // Рядок уже нової версії, а ліниве поле ще старе: база такої правки
  // затерла б збережене без `conflict` (#1156).
  describe("правка поля, показаного старішим за рядок", () => {
    /** `write` brings a new row version without the lazy field; the read of the card waits for `read()`. */
    async function stale(write: (o: Hook) => Promise<void>) {
      const o = await opened()
      expect(o.draft.current.shown?.values).toMatchObject({ notes: "body 1" })
      o.fake.hold = isCard
      await write(o)
      expect(o.draft.current.shown).toMatchObject({
        version: o.fake.row(TASK, K)!.version,
        staleFields: ["notes"],
        values: { notes: "body 1" },
      })
      const read = () => act(() => serverEvents(runtime!).release())
      return { ...o, read }
    }
    type Hook = Awaited<ReturnType<typeof opened>>
    const foreign = (values: Record<string, unknown> = { notes: "saved" }) =>
      act(() => serverEvents(runtime!).foreignChange(TASK, K, values))
    const notes = (o: Hook) => o.fake.row(TASK, K)!.values.notes

    it.each<[string, (o: Hook) => Promise<void>]>([
      ["чужа зміна", () => foreign()],
      [
        "власний запис поза чернеткою, а за ним чужа зміна іншого поля",
        async (o) => {
          await acted(
            () =>
              void writerOf(runtime!).update(
                TASK,
                K,
                { notes: "saved" },
                { expectedVersion: o.draft.current.shown!.version }
              )
          )
          await foreign({ title: "theirs" })
        },
      ],
    ])("%s: правку не прийнято, збережене ціле", async (_, write) => {
      const o = await stale(write)
      expect(notes(o)).toBe("saved")
      const before = o.sent().length
      act(() =>
        expect(o.draft.current.setValue("notes", "mine")).toBe("stale-field")
      )
      expect(o.draft.current.edited).toEqual(new Set())
      await o.read()
      await acted(() => o.draft.current.save())
      expect(o.sent()).toHaveLength(before)
      expect(notes(o)).toBe("saved")
      // Дочитане поле правиться як звичайне.
      act(() => expect(o.draft.current.setValue("notes", "mine")).toBe("ok"))
      await acted(() => o.draft.current.save())
      expect(notes(o)).toBe("mine")
    })

    it("поле вже в чернетці: правка приймається, збереження дає conflict", async () => {
      const o = await stale(async (o) => {
        act(() => void o.draft.current.setValue("notes", "first"))
        await foreign()
      })
      act(() => expect(o.draft.current.setValue("notes", "mine")).toBe("ok"))
      await o.read()
      await acted(() => o.draft.current.save())
      expect(o.draft.current.state).toBe("conflict")
      expect(notes(o)).toBe("saved")
    })
  })

  it("#1157: ліниве поле ще не прочитане — правку не прийнято, збережене ціле", async () => {
    const o = await opened(async (runtime, fake) => {
      renderHook(() => useRows({ object: TASK }), {
        wrapper: (props: { children: ReactNode }) =>
          createElement(
            DataRuntimeProvider,
            { holder: createRuntimeHolder(runtime) },
            props.children
          ),
      })
      await act(async () => void (await settle()))
      fake.hold = isCard
    })
    expect(o.draft.current.shown?.values).toMatchObject({ title: "t1" })
    expect(o.draft.current.shown?.values).not.toHaveProperty("notes")
    act(() =>
      expect(o.draft.current.setValue("notes", "mine")).toBe("stale-field")
    )
    await acted(() => o.draft.current.save())
    expect(o.sent()).toEqual([])
    await acted(() => {
      o.fake.hold = undefined
      o.fake.take(isCard).answer()
    })
    act(() => expect(o.draft.current.setValue("notes", "mine")).toBe("ok"))
    await acted(() => o.draft.current.save())
    expect(o.fake.row(TASK, K)!.values).toMatchObject({ notes: "mine" })
  })

  // Сховання прав зняло перечитування за ключем, яке лінивого поля не несе:
  // старе значення не вертається, і поле поводиться як ще не прочитане.
  it("ліниве поле скинуто після сховання — правку не прийнято, доки картка не дочитає", async () => {
    const rights = catalogRights()
    const o = await opened(undefined, {
      objects: OBJECTS.map((entry) => ({ ...entry, rights })),
    })
    const { rightsNarrowed, release } = serverEvents(runtime!)
    act(() => o.draft.current.setValue("title", "mine"))
    expect(o.draft.current.shown?.values).toMatchObject({ notes: "body 1" })
    o.fake.edit(TASK, K, { notes: "saved" })
    await act(() => rightsNarrowed({ hold: "except-keys" }))
    expect(o.draft.current.shown?.values).toMatchObject({ title: "t1" })
    expect(o.draft.current.shown?.values).not.toHaveProperty("notes")
    act(() =>
      expect(o.draft.current.setValue("notes", "blind")).toBe("stale-field")
    )
    expect(o.draft.current.edited).toEqual(new Set(["title"]))
    await act(() => release())
    expect(o.draft.current.shown?.values).toMatchObject({ notes: "saved" })
    act(() => expect(o.draft.current.setValue("notes", "ours")).toBe("ok"))
  })

  // Чернетка чиста й показує мутацію рядка (картку перемонтовано): її повтор —
  // не спроба цієї чернетки, тож ні бази, ні стану нової правки не дає.
  describe("«Повторити» мутації рядка, якої чернетка не слала", () => {
    /** Відмова мутації рядка, чужа зміна `title`, повтор у дорозі й правка. */
    async function retried(
      options: (shown: {
        version: number
        values: Readonly<Record<string, unknown>>
      }) => Parameters<DataWriter["update"]>[3]
    ) {
      const o = await opened()
      const before = o.draft.current.shown!
      expect(before.values).toMatchObject({ title: "t1" })
      o.wire.replies.push(
        failedWrite({ code: "command.busy", fate: "not_applied" })
      )
      await acted(() => {
        writerOf(runtime!).update(TASK, K, { notes: "row" }, options(before))
      })
      expect(o.draft.current).toMatchObject({
        state: "failed",
        canRetry: true,
        edited: new Set(),
      })
      o.fake.edit(TASK, K, { title: "theirs" })
      o.wire.hold = true
      await acted(() => o.draft.current.retry())
      expect(o.sent()).toHaveLength(2)
      expect(o.draft.current.state).toBe("saving")
      act(() => o.draft.current.setValue("title", "mine"))
      o.wire.hold = false
      await acted(() => o.wire.release())
      return o
    }
    const title = (o: Awaited<ReturnType<typeof opened>>) =>
      o.fake.row(TASK, K)!.values.title

    it("повтор успішний — база правки не рухається, save дає conflict, чужий title цілий", async () => {
      const o = await retried(({ version, values }) => ({
        expectedVersion: version,
        baseValues: { notes: values.notes },
      }))
      expect(o.fake.row(TASK, K)!.values).toMatchObject({ notes: "row" })
      expect(o.draft.current).toMatchObject({ state: "idle", canSave: true })
      await acted(() => o.draft.current.save())
      expect(o.draft.current.state).toBe("conflict")
      expect(title(o)).toBe("theirs")
    })

    it("повтор дістав conflict — правка лишається idle, зберігається й скасовується", async () => {
      const o = await retried(({ version }) => ({
        expectedVersion: version,
      }))
      // Повтор справді дістав відмову: її тримає рядок, а не чернетка.
      expect(o.draft.current.shown).toMatchObject({
        mutation: { state: "conflict" },
      })
      expect(o.draft.current).toMatchObject({
        state: "idle",
        edited: new Set(["title"]),
        canSave: true,
        canCancel: true,
      })
      // Зберегти можна до кінця: чужу зміну видно як conflict самої правки.
      await acted(() => o.draft.current.save())
      expect(o.draft.current).toMatchObject({
        state: "conflict",
        canOverwrite: true,
      })
      expect(title(o)).toBe("theirs")
      await acted(() => o.draft.current.overwrite())
      expect(title(o)).toBe("mine")
    })
  })

  // #1066: людина тисне «Скасувати» кадру, стан якого вже минув.
  it("«Скасувати» старого кадру, коли відмову вже повторено зі списку: введене лишається, повтор іде", async () => {
    const o = await opened()
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    act(() => o.draft.current.setValue("title", "mine"))
    await acted(() => o.draft.current.save())
    const old = o.draft.current
    expect(old).toMatchObject({ state: "failed", canCancel: true })
    o.wire.hold = true
    await acted(() => {
      // Повтор іншого місця екрана; кадру картки між ними немає.
      old.actions.retry!()
      old.cancel()
    })
    expect(o.draft.current).toMatchObject({
      values: { title: "mine" },
      edited: new Set(["title"]),
    })
    await acted(() => o.wire.release())
    expect(o.fake.row(TASK, K)!.values.title).toBe("mine")
  })

  // #1354: дія `cancel` чинна й над схованим рядком, тож другого натиску не треба.
  it("рядок став hidden між кадром і «Скасувати»: перший натиск знімає відмову й правки", async () => {
    const rights = catalogRights()
    const o = await opened(undefined, {
      objects: OBJECTS.map((entry) => ({ ...entry, rights })),
    })
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    act(() => o.draft.current.setValue("title", "mine"))
    await acted(() => o.draft.current.save())
    const old = o.draft.current
    expect(old).toMatchObject({ state: "failed", canCancel: true })
    await act(async () => {
      // Звуження прав ховає рядок; натиск — ще за старим кадром картки.
      await serverEvents(runtime!).rightsNarrowed({ hold: true })
      old.cancel()
    })
    expect(o.draft.current).toMatchObject({
      state: "hidden",
      edited: new Set(),
      canCancel: false,
    })
  })

  // Версію чернетки судить сервер: власний запис іншої картки чи списку для
  // неї така сама чужа зміна (`client-write.md` «Черга ключа запису й доказ бази»).
  describe("запис того самого рядка поруч", () => {
    /** Two open cards of the row, each with its own unsaved title. */
    async function twoCards() {
      const o = await opened()
      const second = o.mount().result
      await acted(() => {})
      o.wire.hold = true
      act(() => second.current.setValue("title", "from B"))
      const drain = async () => {
        for (let i = 0; i < 4; i++) await acted(() => o.wire.release())
      }
      /** B keeps its text over the value of the other write. */
      const refused = (title: string) => {
        expect(o.fake.row(TASK, K)!.values.title).toBe(title)
        expect(second.current).toMatchObject({
          state: "conflict",
          values: { title: "from B" },
          edited: new Set(["title"]),
          shown: { values: { title } },
          canOverwrite: true,
        })
      }
      return { ...o, first: o.draft, second, drain, refused }
    }

    it.each(["у тій самій події", "наступним кадром"])(
      "дві картки, друга зберігає %s, поки перша летить: друга — conflict, введене лишилось, «Перезаписати» проходить",
      async (when) => {
        const o = await twoCards()
        const { version } = o.second.current.shown!
        act(() => o.first.current.setValue("title", "from A"))
        if (when === "у тій самій події")
          await acted(() => {
            o.first.current.save()
            o.second.current.save()
          })
        else {
          await acted(() => o.first.current.save())
          await acted(() => o.second.current.save())
        }
        await o.drain()
        // Її правку збережено; стан рядка — відмова другої з журналу.
        expect(o.first.current.edited).toEqual(new Set())
        o.refused("from A")
        expect(o.pairs()).toMatchObject([
          { expectedVersion: version },
          { expectedVersion: version },
        ])
        await acted(() => o.second.current.overwrite())
        await o.drain()
        expect(o.second.current.state).toBe("idle")
        expect(o.fake.row(TASK, K)!.values.title).toBe("from B")
      }
    )

    it("автозбереження списку летить, картка зберігає: картка — conflict, значення списку ціле", async () => {
      const o = await twoCards()
      const { version, values } = o.second.current.shown!
      await acted(
        () =>
          void writerOf(runtime!).update(
            TASK,
            K,
            { title: "from list" },
            {
              expectedVersion: version,
              baseValues: { title: values.title },
            }
          )
      )
      await acted(() => o.second.current.save())
      await o.drain()
      o.refused("from list")
    })

    it("одна картка зберігає двічі, друге після осідання першого: без conflict, від версії першого", async () => {
      const o = await opened()
      const { version } = o.draft.current.shown!
      for (const title of ["one", "two"]) {
        act(() => o.draft.current.setValue("title", title))
        await acted(() => o.draft.current.save())
        expect(o.draft.current).toMatchObject({ state: "idle" })
      }
      expect(o.pairs()).toMatchObject([
        { expectedVersion: version },
        { expectedVersion: version + 1 },
      ])
      expect(o.fake.row(TASK, K)!.values.title).toBe("two")
    })
  })

  // Номер порівнянний лише в межах епохи версій (#1176).
  describe("база — номер і епоха", () => {
    it("рядок без епохи: на дріт іде лише номер", async () => {
      const o = await opened(undefined, { epoch: null })
      const { version } = o.draft.current.shown!
      act(() => o.draft.current.setValue("title", "mine"))
      await acted(() => o.draft.current.save())
      expect(o.pairs()).toStrictEqual([{ expectedVersion: version }])
    })

    // Справжнє перемикання: база відновлена з копії, рядок має той самий
    // номер, а картка його вже перечитала. Відмову дає сервер за епохою.
    it.each([
      { name: "з чужим значенням", restored: { title: "theirs" } },
      { name: "з рівними значеннями", restored: {} },
    ])(
      "рядок перечитано в іншій епосі з тим самим номером, $name: «Зберегти» — conflict, на сервері нічого не стерто, «Перезаписати» бере його пару",
      async ({ restored }) => {
        const o = await opened(undefined, {
          limits: { revalidateIntervalMs: 1 },
        })
        const before = o.draft.current.shown!
        act(() => o.draft.current.setValue("title", "mine"))
        expect(o.fake.restore(OTHER, TASK, K, restored)).toBe(before.version)
        seed(o.fake, 3, 3)
        await acted(
          () =>
            void runtime!.preload({ kind: "card", object: TASK, key: key(3) })
        )
        // Строк перечитування після перемикання — справжній таймер.
        await vi.waitFor(async () => {
          await acted(() => {})
          expect(o.draft.current.shown?.versionEpoch).toBe(OTHER)
        }, 10_000)
        const { title } = { ...before.values, ...restored }
        expect(o.draft.current.shown).toMatchObject({
          version: before.version,
          versionEpoch: OTHER,
          values: { title },
        })
        expect(o.draft.current).toMatchObject({
          base: { version: before.version, versionEpoch: EPOCH },
          storeAhead: true,
        })
        await acted(() => o.draft.current.save())
        expect(o.draft.current).toMatchObject({
          state: "conflict",
          serverRead: true,
          canOverwrite: true,
        })
        expect(o.fake.row(TASK, K)).toMatchObject({
          version: before.version,
          values: { title },
        })
        await acted(() => o.draft.current.overwrite())
        expect(o.pairs()).toStrictEqual([
          { expectedVersion: before.version, versionEpoch: EPOCH },
          { expectedVersion: before.version, versionEpoch: OTHER },
        ])
        expect(o.draft.current).toMatchObject({
          state: "idle",
          canCancel: false,
        })
        expect(o.fake.row(TASK, K)!.values).toMatchObject({ title: "mine" })
      }
    )

    it("власний успіх: епоха з результату, а не з рядка, вже чужого з іншої епохи", async () => {
      const o = await opened()
      o.wire.hold = true
      act(() => o.draft.current.setValue("title", "first"))
      const own = o.fake.row(TASK, K)!.version + 1
      // Рядок перечитано в іншій епосі ще до збереження, з номером, який
      // лишить власний запис: і кадр, і `now()` картки показують чужу пару.
      const row = {
        ...o.draft.current.shown!,
        version: own,
        versionEpoch: OTHER,
      }
      o.rerender({
        row,
        version: own,
        versionEpoch: OTHER,
        now: () => ({ row, purged: false }),
      })
      await acted(() => o.draft.current.save())
      act(() => o.draft.current.setValue("title", "later"))
      await acted(() => o.wire.release())
      expect(o.fake.row(TASK, K)!.version).toBe(own)
      expect(o.draft.current).toMatchObject({
        edited: new Set(["title"]),
        base: { version: own, versionEpoch: EPOCH },
        storeAhead: true,
      })
    })
  })
})

// Розрив сигналів — не відомість про нові дані: рядок править і зберігає
// людина, а чужу зміну ловить версія бази на сервері (`realtime.md` «Свіжість
// після розриву»). Права за обриву доносить такт інтервалу.
describe("картка без служби сигналів", () => {
  beforeEach(() => void vi.useFakeTimers())
  // Таймери рантайму фейкові: закрити його треба до повернення справжніх.
  afterEach(() => {
    cleanup()
    runtime?.dispose()
    vi.useRealTimers()
  })

  /** Longer than the default revalidation interval: one tick surely ran. */
  const INTERVAL = 70_000
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
      await settle()
    })
  const acted = (run: () => void) =>
    act(async () => {
      run()
      await settle()
    })

  async function card(init: Parameters<typeof opened>[1] = {}) {
    const o = await opened(undefined, init)
    const { signals } = testRuntimeOf(runtime!)
    // Стан рядка — з публічного `useRow` того самого рантайму: хост іншого
    // шляху до ядра не має, а позначку розриву судять тести сховища.
    const holder = createRuntimeHolder(runtime!)
    const { result: row } = renderHook(() => useRow({ object: TASK, id: K }), {
      wrapper: (props: { children: ReactNode }) =>
        createElement(DataRuntimeProvider, { holder }, props.children),
    })
    await act(async () => void (await settle()))
    /** Every channel joins, and the wave after the join has passed. */
    const join = async () => {
      await acted(() => {
        for (const channel of signals.subscribed().keys())
          signals.join(channel, false)
      })
      await tick(5000)
    }
    const drop = async () => {
      // Без підписаних каналів розриву не було б чого доводити.
      expect(signals.subscribed().size).toBeGreaterThan(0)
      await acted(() => signals.fail({ kind: "transport" }))
    }
    /** The row is neither outdated nor closed for editing. */
    const editable = () =>
      expect(row.current).toMatchObject({
        status: "ready",
        writable: "ok",
        row: { stale: false },
      })
    const type = (title: string) =>
      act(() => expect(o.draft.current.setValue("title", title)).toBe("ok"))
    const save = () => acted(() => o.draft.current.save())
    /** The saved text is on the server after one write with the base of the edit. */
    const saved = (title: string, version: number) => {
      expect(o.pairs()).toStrictEqual([
        { expectedVersion: version, versionEpoch: EPOCH },
      ])
      expect(o.fake.row(TASK, K)!.values.title).toBe(title)
      expect(o.draft.current).toMatchObject({
        state: "idle",
        edited: new Set(),
      })
    }
    return { ...o, signals, row, join, drop, type, save, saved, editable }
  }

  /** The channel worked, then broke: the row stays editable and not outdated. */
  async function broken(
    init?: Parameters<typeof card>[0],
    beforeDrop?: (o: Awaited<ReturnType<typeof card>>) => void
  ) {
    const o = await card(init)
    await o.join()
    beforeDrop?.(o)
    await o.drop()
    o.editable()
    return o
  }

  it("не налаштовано: правка приймається і зберігається", async () => {
    const catalog = testCatalog(OBJECTS)
    const o = await card({
      create: (options) =>
        createDataRuntime({ ...options, catalog, signals: undefined }),
    })
    expect(o.signals.subscribed().size).toBe(0)
    const asked = o.fake.log.length
    await tick(INTERVAL)
    expect(o.fake.log.length).toBeGreaterThan(asked)
    const { version } = o.draft.current.shown!
    o.type("mine")
    expect(o.draft.current.canSave).toBe(true)
    await o.save()
    o.saved("mine", version)
  })

  it("недоступна від початку: правка приймається і зберігається", async () => {
    const o = await card()
    await o.drop()
    const asked = o.fake.log.length
    await tick(INTERVAL)
    expect(o.fake.log.length).toBeGreaterThan(asked)
    o.editable()
    const { version } = o.draft.current.shown!
    o.type("mine")
    expect(o.draft.current.canSave).toBe(true)
    await o.save()
    o.saved("mine", version)
  })

  it("обрив посеред правки: введене лишається, правка триває і зберігається", async () => {
    const o = await broken(undefined, (o) => o.type("mine"))
    const { version } = o.draft.current.shown!
    expect(o.draft.current).toMatchObject({
      state: "idle",
      canSave: true,
      values: { title: "mine" },
    })
    o.type("mine, further")
    await o.save()
    o.saved("mine, further", version)
  })

  it("служба повернулась: набране за обриву лишається і зберігається", async () => {
    const o = await broken()
    const { version } = o.draft.current.shown!
    o.type("mine")
    await o.join()
    o.editable()
    expect(o.draft.current).toMatchObject({
      state: "idle",
      canSave: true,
      storeAhead: false,
      values: { title: "mine" },
      edited: new Set(["title"]),
    })
    await o.save()
    o.saved("mine", version)
  })

  it.each([
    { name: "рядок перечитав інтервал", reread: true },
    { name: "рядка ніхто не перечитував", reread: false },
  ])(
    "чужа зміна за обриву, $name: «Зберегти» — conflict від версії початку правки, чуже значення ціле",
    async ({ reread }) => {
      const o = await broken()
      const { version } = o.draft.current.shown!
      o.type("mine")
      o.fake.edit(TASK, K, { title: "theirs" })
      if (reread) await tick(INTERVAL)
      o.editable()
      expect(o.draft.current).toMatchObject({
        shown: {
          version: reread ? version + 1 : version,
          values: { title: reread ? "theirs" : "t1" },
        },
        base: { version, versionEpoch: EPOCH },
        storeAhead: reread,
        canSave: true,
      })
      await o.save()
      expect(o.pairs()).toStrictEqual([
        { expectedVersion: version, versionEpoch: EPOCH },
      ])
      expect(o.draft.current).toMatchObject({
        state: "conflict",
        values: { title: "mine" },
        edited: new Set(["title"]),
      })
      expect(o.fake.row(TASK, K)!.values.title).toBe("theirs")
    }
  )

  describe("права, змінені за обриву", () => {
    const rights = catalogRights()
    const objects = OBJECTS.map((entry) => ({ ...entry, rights }))

    /** An edited card in a gap. */
    const edited = () => broken({ objects }, (o) => o.type("mine"))

    it("пару втрачено: такт інтервалу дає purged, значень і чернетки немає", async () => {
      const o = await edited()
      grant(o.fake, snapshotOf([readRow(T)]))
      o.fake.setVisibleScopes([T])
      expect(o.draft.current.values).toMatchObject({ title: "mine" })
      await tick(INTERVAL)
      // Причина відрізняє втрату прав від рядка, якого сервер не повернув.
      expect(o.row.current).toMatchObject({
        status: "purged",
        reason: "access-changed",
        row: undefined,
      })
      expect(o.draft.current).toMatchObject({
        state: "purged",
        shown: undefined,
        values: {},
        edited: new Set(),
        canSave: false,
      })
      expect(o.sent()).toEqual([])
    })

    it("права звужено, перечитування затримано: writable і правка нового поля — hidden", async () => {
      const o = await edited()
      // Знімок прав їде одним пакетом із читанням інтервалу; висить лише
      // перечитування, яке викликало саме звуження.
      const asked = o.fake.rightsLog.length
      o.fake.hold = (read) =>
        read.object === TASK &&
        o.fake.rightsLog
          .slice(asked)
          .some(({ request }) => request < read.log.request)
      grant(
        o.fake,
        snapshotOf([readRow(TEST_SCOPE, { extent: "own" }), readRow(T)])
      )
      await tick(INTERVAL)
      expect(o.fake.pending.length).toBeGreaterThan(0)
      expect(o.row.current.writable).toBe("hidden")
      act(() =>
        expect(o.draft.current.setValue("notes", "blind")).toBe("hidden")
      )
      expect(o.draft.current).toMatchObject({
        state: "hidden",
        edited: new Set(["title"]),
        values: {},
        canSave: false,
      })
    })
  })
})
