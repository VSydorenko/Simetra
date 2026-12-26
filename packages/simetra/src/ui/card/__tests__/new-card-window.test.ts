// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement, useEffect } from "react"
import { describe, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import { failedWrite } from "../../../data/__tests__/support"
import {
  S,
  TASK,
  isCard,
  task,
} from "../../../data/store/__tests__/core-support"
import { T } from "../../../data/store/__tests__/rights-support"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import {
  CLOSE_WAYS,
  askedQuestion,
  confirmDiscard,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { takeFocus } from "../focus-handover"
import { useNavigation, type NavigationAdapter } from "../../navigation"
import { NewCardWindow, type NewCardWindowProps } from "../new-card-window"
import {
  click,
  flush,
  opened,
  save,
  type,
  type Opened,
} from "./new-card.support"

// Новий запис у вікні над справжнім ядром. Власник тут вікна не прибирає:
// вікно саме відповідає за те, що ключ іде раз і лише вчасно.

async function inWindow(
  props: Partial<NewCardWindowProps> = {},
  options: Parameters<typeof opened>[0] = {}
) {
  const onCreated = vi.fn<(key: string) => void>()
  const onClose = vi.fn()
  const o = await opened({
    ...options,
    // Нові функції й нові значення щокадру — як у поля, що перемальовується.
    host: ({ object }) =>
      createElement(NewCardWindow, {
        object,
        ...props,
        ...(props.initial === undefined
          ? {}
          : { initial: { ...props.initial } }),
        onCreated: (key) => onCreated(key),
        onClose: () => onClose(),
      }),
  })
  await settleFocus()
  return { ...o, onCreated, onClose }
}
const lastId = (o: Opened) => o.runs().at(-1)!.id

describe("ключ створеного", () => {
  it.each([false, true])(
    "іде раз, коли рядок прочитано, і адреси не міняє (StrictMode: %s)",
    async (strict) => {
      const o = await inWindow({}, { strict })
      type(o, "title", "first")
      // Рядок записано, а читання ще в дорозі.
      o.fake.hold = isCard
      await save(o)
      expect(o.runs()).toHaveLength(1)
      expect(o.stage()).toBe("checking")
      expect(o.onCreated).not.toHaveBeenCalled()
      o.fake.hold = undefined
      while (o.fake.pending.length > 0) act(() => o.fake.take(isCard).answer())
      await flush()
      expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])

      o.rerender()
      // Власник вікна не прибрав: друге збереження другого ключа не дає.
      type(o, "title", "second")
      await save(o)
      expect(o.fake.row(TASK, lastId(o))!.values).toMatchObject({
        title: "second",
      })
      expect(o.onCreated).toHaveBeenCalledTimes(1)
      expect(o.openCard).not.toHaveBeenCalled()
      expect(o.onClose).not.toHaveBeenCalled()
    }
  )

  it("доля невідома: ключа немає, доки рядок не прочитано; вихід питає", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.loseAnswer()
    o.fake.hold = isCard
    await save(o)
    expect(o.stage()).toBe("checking")
    expect(o.onCreated).not.toHaveBeenCalled()
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
    expect(o.onClose).not.toHaveBeenCalled()
    act(pressEscape)
    for (let i = 0; i < 5 && o.button("action.reread") === undefined; i++) {
      if (o.fake.pending.length > 0)
        act(() => o.fake.take(isCard).fail("command.unavailable"))
      await flush()
    }
    expect(o.onCreated).not.toHaveBeenCalled()
    o.fake.hold = undefined
    click(o, "action.reread")
    await flush()
    expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
  })

  it("створене прочитати не можна — ключ іде лише із закриттям", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    const { run } = o
    vi.spyOn(o.fake.server, "run").mockImplementationOnce(async (request) => {
      const answer = await run(request)
      o.fake.remove(TASK, lastId(o))
      return answer
    })
    await save(o)
    expect(o.stage()).toBe("final")
    expect(o.onCreated).not.toHaveBeenCalled()
    act(pressEscape)
    expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
    expect(o.onClose).not.toHaveBeenCalled()
  })

  it("Esc під час збереження чекає його: ключ іде раз, а вікно закриває власник", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.wire.hold = true
    click(o, "action.save")
    await flush()
    act(pressEscape)
    expect(askedQuestion()).toBeNull()
    expect(o.onClose).not.toHaveBeenCalled()
    o.wire.hold = false
    act(() => o.wire.release())
    await flush()
    expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
    expect(o.onClose).not.toHaveBeenCalled()
  })

  it("Esc під час збереження, а сервер відмовив: питання, і закриває лише згода", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.wire.hold = true
    click(o, "action.save")
    await flush()
    act(pressEscape)
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    o.wire.hold = false
    act(() => o.wire.release())
    await flush()
    expect(askedQuestion()).not.toBeNull()
    expect(o.input("title")!.value).toBe("first")
    expect(o.onClose).not.toHaveBeenCalled()
    act(confirmDiscard)
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.onCreated).not.toHaveBeenCalled()
  })

  it("Esc під час збереження: рядок записано — ключ іде, читання не чекає", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.wire.hold = true
    o.fake.hold = isCard
    click(o, "action.save")
    await flush()
    act(pressEscape)
    expect(o.onCreated).not.toHaveBeenCalled()
    o.wire.hold = false
    act(() => o.wire.release())
    await flush()
    expect(o.stage()).toBe("checking")
    expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
    expect(o.onClose).not.toHaveBeenCalled()
  })

  it("вікна вже немає — пізня відповідь ключа не дає", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.wire.hold = true
    click(o, "action.save")
    cleanup()
    o.wire.hold = false
    act(() => o.wire.release())
    await flush()
    expect(o.runs()).toHaveLength(1)
    expect(o.onCreated).not.toHaveBeenCalled()
  })

  it("набране між прочитаним рядком і переходом лишає форму відкритою", async () => {
    let typeNow: (() => void) | undefined
    const o = await inWindow(
      {},
      {
        // Ефект картки йде раніше за ефект, що віддає ключ: тут і встигає
        // остання літера.
        useExitGuard: () =>
          useEffect(() => {
            typeNow?.()
          }),
      }
    )
    type(o, "title", "first")
    typeNow = () => {
      if (o.stage() !== undefined) return
      typeNow = undefined
      fireEvent.change(o.input("title")!, { target: { value: "later" } })
    }
    await save(o)
    expect(typeNow).toBeUndefined()
    expect(o.input("title")!.value).toBe("later")
    expect(o.onCreated).not.toHaveBeenCalled()
    await save(o)
    expect(o.onCreated).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["Catalog.Organization", S],
    [TASK, T],
  ])(
    "картку %s за посиланням із форми відкриває навігація, а не ключ створеного",
    async (object, id) => {
      let inside: NavigationAdapter | undefined
      const o = await inWindow(
        {},
        {
          // Хук викликає сама картка, тож адаптер тут — той, що дістає вона.
          useExitGuard: () => {
            inside = useNavigation()
          },
        }
      )
      act(() => inside!.openCard(object, id))
      expect(o.openCard.mock.calls).toEqual([[object, id, undefined]])
      expect(o.onCreated).not.toHaveBeenCalled()
      type(o, "title", "first")
      await save(o)
      expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
    }
  )

  it("про фокус вікно не лишає нічого: картка, відкрита згодом, його не забирає", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    act(() => o.input("title")!.focus())
    await save(o)
    const id = lastId(o)
    expect(o.onCreated).toHaveBeenCalledTimes(1)
    cleanup()
    const card = document.createElement("div")
    card.tabIndex = -1
    document.body.append(card)
    expect(document.activeElement).toBe(document.body)
    takeFocus(TASK, id, card)
    expect(document.activeElement).toBe(document.body)
    card.remove()
  })
})

describe("закриття", () => {
  it.each(CLOSE_WAYS)(
    "%s: рядок записано, а читання в дорозі — ключ іде раз",
    async (_, close) => {
      const o = await inWindow()
      type(o, "title", "first")
      o.fake.hold = isCard
      await save(o)
      expect(o.stage()).toBe("checking")
      act(close)
      expect(askedQuestion()).toBeNull()
      expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
      o.fake.hold = undefined
      while (o.fake.pending.length > 0) act(() => o.fake.take(isCard).answer())
      await flush()
      act(pressEscape)
      expect(o.onCreated).toHaveBeenCalledTimes(1)
      expect(o.onClose).not.toHaveBeenCalled()
    }
  )

  it("набране, доки запис їхав: згода втрачає правку, а не створений запис", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.wire.hold = true
    click(o, "action.save")
    await flush()
    type(o, "title", "later")
    o.wire.hold = false
    act(() => o.wire.release())
    await flush()
    expect(o.onCreated).not.toHaveBeenCalled()
    act(pressEscape)
    expect(askedQuestion()).not.toBeNull()
    expect(o.onCreated).not.toHaveBeenCalled()
    act(confirmDiscard)
    expect(o.onCreated.mock.calls).toEqual([[lastId(o)]])
    expect(o.onClose).not.toHaveBeenCalled()
  })

  it("доля невідома: згода закриває без ключа", async () => {
    const o = await inWindow()
    type(o, "title", "first")
    o.loseAnswer()
    o.fake.hold = isCard
    await save(o)
    expect(o.stage()).toBe("checking")
    act(pressEscape)
    act(confirmDiscard)
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.onCreated).not.toHaveBeenCalled()
  })

  it.each(CLOSE_WAYS)(
    "%s: незаймана форма з початковими значеннями йде без питання",
    async (_, close) => {
      const o = await inWindow({ initial: { title: "Bolt" } })
      expect(o.input("title")!.value).toBe("Bolt")
      act(close)
      expect(askedQuestion()).toBeNull()
      expect(o.onClose).toHaveBeenCalledTimes(1)
    }
  )

  it.each(CLOSE_WAYS)(
    "%s: введене питає; «Не зберігати» закриває",
    async (_, close) => {
      const o = await inWindow({ initial: { title: "Bolt" } })
      type(o, "title", "Bolt M8")
      act(close)
      expect(askedQuestion()).not.toBeNull()
      expect(o.onClose).not.toHaveBeenCalled()
      expect(o.input("title")!.value).toBe("Bolt M8")
      act(confirmDiscard)
      expect(o.onClose).toHaveBeenCalledTimes(1)
      expect(o.runs()).toHaveLength(0)
    }
  )
})

describe("початкові значення", () => {
  it("зберегти можна одразу; новий кадр введеного не скидає, «Скасувати» вертає початкове", async () => {
    const o = await inWindow({ initial: { title: "Bolt", status: "Open" } })
    expect(o.enabled("action.save")).toBe(true)
    type(o, "title", "Nut")
    o.rerender()
    expect(o.input("title")!.value).toBe("Nut")
    click(o, "action.cancel")
    act(confirmDiscard)
    expect(o.input("title")!.value).toBe("Bolt")
    await save(o)
    expect(o.runs().map(({ values }) => values)).toEqual([
      { org_id: S, title: "Bolt", status: "open" },
    ])
    expect(o.onCreated).toHaveBeenCalledTimes(1)
  })

  const LONG = "x".repeat(101)
  it.each<[string, Record<string, unknown>]>([
    ["назва, якої поле не вміщає", { title: LONG }],
    ["значення не з переліку", { status: "Gone" }],
    ["поле, якого створення не пише", { sealed: "yes" }],
    ["поле, більше за межу запису", { notes: "x".repeat(40) }],
    ["ім'я, якого каталог не знає", { nothing: 1, constructor: 1 }],
    ["ключ і версія", { ref: T, version: 7 }],
    ["чужий скоуп", { org: T }],
  ])("%s: ні в полі, ні в записі", async (_, initial) => {
    const o = await inWindow(
      { initial },
      {
        entry: {
          attributes: [
            ...task.attributes.map((a) =>
              a.name === "notes" ? { ...a, maxBytes: 20 } : a
            ),
            catalogEntryAttribute({
              ...{ name: "sealed", column: "sealed", required: false },
              ...{ insert: false, update: true },
            }),
          ],
        },
      }
    )
    expect(o.input("title")!.value).toBe("")
    expect(o.input("notes")!.value).toBe("")
    expect(o.shownScope()).toBe(S)
    await save(o)
    expect(o.runs().map(({ values }) => values)).toEqual([{ org_id: S }])
  })

  it("скоуп викликача — над вибраним, а без вибраного форма теж відкривається", async () => {
    const o = await inWindow({ scope: T }, { scope: { org: S } })
    expect(o.shownScope()).toBe(T)
    cleanup()
    const bare = await inWindow({ scope: S }, { scope: {} })
    expect(bare.shownScope()).toBe(S)
    await save(bare)
    expect(bare.runs().map(({ values }) => values)).toEqual([{ org_id: S }])
    cleanup()
    const none = await inWindow({}, { scope: {} })
    expect(none.stage()).toBe("closed")
    expect(none.c.textContent).toContain(en["state.chooseScope"])
  })
})
